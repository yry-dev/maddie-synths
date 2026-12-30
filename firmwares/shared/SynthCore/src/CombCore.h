#pragma once

// Comb — tuned feedforward / feedback comb filter core.
//
// Used by:
//   - firmwares/hagiwo-mod2/mod2-comb/mod2-comb.ino
//   - rack-plugins/src/mod2-comb.cpp
//
// A single, precise, performable comb filter — the simplest way to make any
// source "ring" (metallic tines, plucked-string colour, hollow square tones).
// (The multi-comb *cluster* lives in ResonatorCore's COMB mode; this is the
// one, tuned, playable comb.) Three modes:
//   FEEDBACK    — y = in + g·y[n-N]: resonant peaks at every harmonic of the
//                 tuned frequency; positive g = full harmonic series, negative
//                 g = odd-only (hollow, square-ish), an octave lower. |g| stops
//                 at 0.998 and the in-loop limiter has a gain of at most 1, so
//                 the loop never self-oscillates: at the extremes a low note
//                 rings for many seconds, and loud input stays soft-limited.
//   FEEDFORWARD — y = in + g·x[n-N]: non-resonant comb (flanger-like notches),
//                 always stable regardless of g.
//   BOTH        — a Schroeder all-pass (feedforward + feedback nested on one
//                 delay): flat magnitude except for a narrow notch at the
//                 tuned note and its harmonics (the loop is not lossless),
//                 dispersive "shimmer" ring.
// A one-pole low-pass in the feedback path (damping) rolls off the ring's high
// end so high feedback settles into a rounded, sine-ish tone instead of a buzz.
// Pitch is expected pre-quantized when the caller wants it — see combFreqHz().
//
// The delay memory is a caller-provided int16 arena over sc::DelayLine — static
// SRAM in firmware, a std::vector sized per engine rate in Rack. Size it for the
// lowest tuned frequency (combArenaSamples()). The fractional (interpolated)
// read keeps the tuning in-tune between integer sample steps, and the delay
// length is one-pole smoothed so sweeping the tune knob glides without clicks.
// The damping low-pass delays the loop too, so the line is shortened by the
// low-pass's phase delay at the fundamental (dampDelay()); without that, full
// damping rang 17 cents flat at 20 Hz and 140 cents flat at 200 Hz.
//
// Pure C++: depends only on sc_math.h / sc_dsp.h (<math.h>/<stdint.h>). No
// Arduino.h, rack.hpp or Pico SDK; float only, no heap, no STL — compiles on
// AVR, RP2350 and the desktop.
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. Derived from firmwares/hagiwo-mod2/mod2-comb/mod2-comb.ino, an
// original maddie synths firmware by Madelyn Yeary, released under CC0 1.0.

#include "sc_dsp.h"
#include "sc_math.h"

namespace sc {

// Comb topology (BUTTON short-press cycles these on hardware).
enum CombMode : uint8_t {
  COMB_FEEDBACK = 0,     // resonant comb (rings, never self-oscillates)
  COMB_FEEDFORWARD = 1,  // non-resonant comb (notches, always stable)
  COMB_BOTH = 2,         // nested all-pass (dispersive shimmer)
  COMB_MODE_COUNT = 3
};

// Tuning range: 20 Hz .. 2 kHz, exponential taper (~6.6 octaves).
constexpr float kCombMinFreq = 20.0f;
constexpr float kCombMaxFreq = 2000.0f;

// Near unity, so the feedback extremes ring for seconds. Below 1, so the
// loop never self-oscillates; the in-loop soft-limiter (softSat) keeps a
// loud ring bounded rather than clipping.
constexpr float kCombMaxFeedback = 0.998f;

// POT1 -> tuned frequency (Hz). `quantize` snaps to the nearest equal-tempered
// semitone (the default on hardware); free-tune otherwise. Shared so firmware
// and Rack tune identically.
inline float combFreqHz(float pot01, bool quantize) {
  float f = kCombMinFreq * powf(kCombMaxFreq / kCombMinFreq, clampf(pot01, 0.0f, 1.0f));
  if (quantize) {
    const float semis = floorf(log2f(f / kCombMinFreq) * 12.0f + 0.5f);
    f = kCombMinFreq * powf(2.0f, semis * (1.0f / 12.0f));
  }
  return f;
}

// POT2 -> bipolar feedback: CCW (pot=0) = negative comb (odd harmonics,
// hollow), centre = none, CW (pot=1) = positive comb (full harmonic series).
inline float combFeedback(float pot01) {
  return (clampf(pot01, 0.0f, 1.0f) - 0.5f) * 2.0f * kCombMaxFeedback;
}

// Arena length for `fsHz`: one full period at the lowest tuned frequency, plus
// interpolation margin. int16 storage -> ~3.7 KB at 36.6 kHz (within the 4 KB
// budget), a little more at 48 kHz in Rack.
inline uint32_t combArenaSamples(float fsHz) {
  return (uint32_t)(fsHz / kCombMinFreq) + 16;
}

struct CombCore {
  // Parameters (write directly; see the mappers above).
  float freqHz = 220.0f;             // tuned frequency
  float feedback = 0.0f;             // -kMaxFb..+kMaxFb (bipolar; see mapper)
  float damping = 0.3f;              // 0 bright .. 1 dark (LP in the loop)
  float wet = 0.5f;                  // 0 dry .. 1 fully wet
  uint8_t mode = COMB_FEEDBACK;      // CombMode
  bool fbKill = false;               // IN2 gate: mute feedback while true

  // State.
  DelayLine line;
  float delaySmooth = 0.0f;          // smoothed delay length (samples)
  float fbSmooth = 0.0f;             // smoothed feedback amount
  float dampSmooth = 0.3f;           // smoothed damping amount
  float wetSmooth = 0.5f;            // smoothed wet/dry
  float loopLp = 0.0f;               // one-pole LP state in the feedback path
  float energy = 0.0f;               // smoothed |wet| for the LED
  float dampCoef = 0.99f;            // loop low-pass coefficient (cached)
  float dampCoefFor = -1.0f;         // dampSmooth that dampCoef was made for
  float dampCoefDt = 0.0f;           // dt that dampCoef was made for
  bool primed = false;               // first-sample smoother snap

  // `buf`/`n`: caller-owned arena (combArenaSamples() long).
  void init(int16_t* buf, uint32_t n) {
    line.init(buf, n);
    reset();
  }

  void reset() {
    line.clear();
    delaySmooth = 0.0f;
    fbSmooth = 0.0f;
    dampSmooth = damping;
    wetSmooth = wet;
    loopLp = 0.0f;
    energy = 0.0f;
    dampCoefFor = -1.0f;
    primed = false;
  }

  // 0..1 brightness for the panel LED — follows the comb's resonant energy.
  float ledLevel() const { return clampf(energy * 3.0f, 0.0f, 1.0f); }

  // Flush denormals in the recirculating state (cheap, keeps the loop fast
  // during long silences at high feedback).
  static inline float fdenorm(float x) {
    return (x < 1e-15f && x > -1e-15f) ? 0.0f : x;
  }

  // Phase delay, in samples, of the loop low-pass y += a (x - y) at `w`
  // radians per sample. The loop rings where the line plus this delay is one
  // period, so the line is this much shorter than fs / f. No trig call: the
  // sine and cosine are Taylor series (w stays below about 0.6 here, where
  // they are exact to float precision), and the arctangent is the
  // Abramowitz & Stegun 4.4.49 polynomial (error below 1e-5 rad).
  static float dampDelay(float a, float w) {
    const float w2 = w * w;
    const float sinW =
        w * (1.0f - w2 * (1.0f / 6.0f) *
                        (1.0f - w2 * (1.0f / 20.0f) * (1.0f - w2 * (1.0f / 42.0f))));
    const float oneMinusCos =
        w2 * 0.5f *
        (1.0f - w2 * (1.0f / 12.0f) * (1.0f - w2 * (1.0f / 30.0f) * (1.0f - w2 * (1.0f / 56.0f))));
    const float b = 1.0f - a;
    const float y = b * sinW;               // >= 0
    const float x = a + b * oneMinusCos;    // > 0, so the angle is 0 .. pi/2
    const bool swap = y > x;
    const float t = swap ? x / y : y / x;   // 0 .. 1
    const float t2 = t * t;
    float ang = t * (0.9998660f +
                     t2 * (-0.3302995f +
                           t2 * (0.1801410f + t2 * (-0.0851330f + t2 * 0.0208351f))));
    if (swap) ang = 0.5f * kPi - ang;
    return ang / w;
  }

  // Advance one sample of `dt` seconds and return the wet/dry output.
  float process(float in, float dt) {
    // A NaN or an infinity has no int16 value for the line, and with feedback
    // it would circulate for good.
    in = audioIn(in);

    if (!primed) {  // snap the smoothers so startup doesn't chirp/zip
      fbSmooth = feedback;
      dampSmooth = damping;
      wetSmooth = wet;
    }

    // One-pole smooth every user param (no zipper). Near its target each
    // smoother snaps to it: a smoother whose target is 0 (feedback at the
    // center, mix or damping at 0) would otherwise decay into the subnormal
    // range and stay there. The error is below 1e-6.
    fbSmooth += (feedback - fbSmooth) * onePoleCoef(30.0f, dt);
    if (fabsf(feedback - fbSmooth) < 1e-6f) fbSmooth = feedback;
    dampSmooth += (damping - dampSmooth) * onePoleCoef(30.0f, dt);
    if (fabsf(damping - dampSmooth) < 1e-6f) dampSmooth = damping;
    wetSmooth += (wet - wetSmooth) * onePoleCoef(30.0f, dt);
    if (fabsf(wet - wetSmooth) < 1e-6f) wetSmooth = wet;

    // Damping = a one-pole low-pass in the loop; more damping -> lower cutoff.
    // onePoleCoef() is 2 pi fc dt clamped at 0.99, which reaches the clamp
    // below 5.8 kHz at 36,621 Hz: the first 60 % of the damping travel did
    // nothing on the hardware, and the cutoff moved with the sample rate.
    // 1 - exp(-2 pi fc dt) puts the pole where the cutoff says at any rate.
    // expf() runs only while the damping moves (the snap above stops it).
    if (dampSmooth != dampCoefFor || dt != dampCoefDt) {
      const float cutoff = mapClampf(dampSmooth, 0.0f, 1.0f, 14000.0f, 300.0f);
      dampCoef = 1.0f - expf(-kTwoPi * cutoff * dt);
      dampCoefFor = dampSmooth;
      dampCoefDt = dt;
    }

    // Target delay length for the tuned frequency (samples), less the phase
    // delay of the low-pass at the fundamental. Negative feedback rings an
    // octave lower, so its fundamental is half the tuned frequency.
    // clampNanHi: a NaN frequency must not reach the read index.
    // Only the Feedback ring drops an octave with negative feedback. In
    // Feedforward and Both the notch stays at the tuned note.
    const float fund =
        (mode == COMB_FEEDBACK && feedback < 0.0f) ? 0.5f * freqHz : freqHz;
    const float dTarget =
        clampNanHi((1.0f / dt) / freqHz - dampDelay(dampCoef, kTwoPi * fund * dt),
                   2.0f, (float)(line.len - 2));

    // The delay time glides (click-free tune sweeps).
    if (!primed) {
      delaySmooth = dTarget;
      primed = true;
    }
    delaySmooth += (dTarget - delaySmooth) * onePoleCoef(20.0f, dt);

    const float fb = fbKill ? 0.0f : fbSmooth;

    float wetSig;
    switch (mode) {
      case COMB_FEEDFORWARD: {
        // Non-resonant: delay a copy of the dry input and mix it back. Read
        // before write, as the other modes do: read(1) is the last sample
        // written, so a read after the write was one sample short.
        const float delayed = line.read(delaySmooth);
        line.write(in);
        loopLp += (delayed - loopLp) * dampCoef;
        loopLp = fdenorm(loopLp);
        wetSig = softSat(in + fb * loopLp);
        break;
      }
      case COMB_BOTH: {
        // Schroeder all-pass: nested feedforward + feedback on one delay.
        const float delayed = line.read(delaySmooth);  // w[n-N]
        loopLp += (delayed - loopLp) * dampCoef;
        loopLp = fdenorm(loopLp);
        const float w = softSat(in + fb * loopLp);      // w[n]
        line.write(w);
        wetSig = -fb * w + loopLp;                      // y[n]
        break;
      }
      case COMB_FEEDBACK:
      default: {
        // Resonant: recirculate the (damped) output back into the delay.
        const float delayed = line.read(delaySmooth);   // y[n-N]
        loopLp += (delayed - loopLp) * dampCoef;
        loopLp = fdenorm(loopLp);
        wetSig = softSat(in + fb * loopLp);             // y[n], soft-limited
        line.write(wetSig);
        break;
      }
    }

    const float mag = fabsf(wetSig);
    energy += (mag - energy) * onePoleCoef(6.0f, dt);
    // In silence the LED level would decay into the subnormal range and stay
    // there. Near its input it snaps to it; the error is below 1e-6.
    if (fabsf(mag - energy) < 1e-6f) energy = mag;

    return in + (wetSig - in) * wetSmooth;
  }
};

}  // namespace sc
