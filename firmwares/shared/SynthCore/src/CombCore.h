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
// The LED (ledLevel()) shows the ring: fb times the loop low-pass output,
// the part that recirculates. It is the same term in every mode. Feedback
// and Both run the same loop, so their LED is the same; in Feedforward the
// term is the delayed copy times its gain, so the LED shows how deep the
// notches are. With the feedback knob at the center the term is 0, so the
// LED is dark however loud the input is. In Both a center knob still
// passes a delayed copy of the input (the mix turns it into notches), but
// that copy does not recirculate, and the LED stays dark. The first version
// followed the whole wet signal, which is the input at zero feedback: a
// steady input held the LED at full brightness at every knob setting.
// The term is smoothed by two 8 Hz one-poles, so the LED fades as the ring
// decays. At full feedback after a full-scale 220 Hz saw stops, it falls
// below 0.1 after 2.8 s (36,621 Hz) to 2.9 s (48 kHz) and reaches 0 after
// 3.6 to 3.8 s, when the ring drops under the LED floor; at a knob of 0.9,
// 0 after 0.16 s. With the comb tuned to 20 Hz and a 20 Hz saw in, the LED
// moves by at most 0.09 at the note's rate (one 6 Hz one-pole: 0.18). With
// a 10 Hz saw in, it moves by up to 0.17 in Feedback and Both and 0.25 in
// Feedforward, where it follows the input's own 10 Hz shape. While IN2 is
// high the LED is 0 at once.
//
// The delay memory is a caller-provided int16 arena over sc::DelayLine — static
// SRAM in firmware, a std::vector sized per engine rate in Rack. Size it for the
// lowest tuned frequency (combArenaSamples()). The fractional (interpolated)
// read keeps the tuning in-tune between integer sample steps, and the delay
// length is one-pole smoothed so sweeping the tune knob glides without clicks.
// The damping low-pass delays the loop too, so the line is shortened by the
// low-pass's phase delay at the fundamental (dampDelay()); without that, full
// damping rang 17 cents flat at 20 Hz and 152 cents flat at 200 Hz
// (36,621 Hz). Now the loop's pole is within 1.8 cents of the note wherever
// the note rings for more than 200 ms, at 36,621 Hz to 96 kHz.
//
// The hardware's sound is the reference: the damping low-pass has the first
// firmware's coefficient at 36,621 Hz and the same response in hertz at
// other rates (hwOnePoleCoef()). So, as on the hardware, the first 60 % of
// the damping travel leaves the ring as it is. With a float line, the decay
// of the fundamental then agrees from 36,621 Hz to 96 kHz at 80 % damping
// and above: within 0.4 % at 55 Hz, 3.4 % at 220 Hz and 8 % at 880 Hz.
// Two things still move with the rate. The line's linear interpolation
// damps the high harmonics less at a higher rate:
// with no damping, the 880 Hz harmonic of a 220 Hz ring decays in 6.3 s
// (T60, float line) at 36,621 Hz and 11.9 s at 96 kHz. And a click of one
// sample is quieter at a higher rate, so the int16 truncation ends its ring
// sooner: at full feedback, a 55 Hz ring reaches -40 dB after 9.4 s at
// 36,621 Hz and 7.9 s at 96 kHz.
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

// The MOD2 audio rate, 150 MHz / 4096 = 36,621.09375 Hz. The hardware's sound
// is the reference: the loop low-pass must sound at every rate as it does on
// the hardware (hwOnePoleCoef()). It must equal mod2::AUDIO_FS. A core cannot
// include Mod2Common, so mod2-comb.ino and mod2-karplus.ino check it with a
// static_assert. KarplusCore uses it too.
constexpr float kCombHwFs = 150000000.0f / 4096.0f;

// The cached damping coefficient is made again only when the smoothed damping
// has moved more than this since the last time, or has reached its target.
// One ADC count of pot noise keeps the smoother moving, and without a step
// logf() and expf() ran on every sample. A stale coefficient moves the
// tuning by at most 0.09 cents (measured: 20 Hz to 2 kHz, every damping,
// 36,621 Hz to 96 kHz); the worst case is a high note at full damping.
constexpr float kCombDampStep = 2.5e-5f;

// LED gain. ledLevel() is the square root of (the smoothed |ring| less
// kCombLedFloor) times this, so that a quiet ring still shows and a loud
// one is not pinned at once. Measured with a 220 Hz saw into a comb tuned
// to 220 Hz, 30 % damping, at 36,621 Hz and 48 kHz (feedback knob at 0.6,
// 0.7, 0.8, 0.9, 1.0):
//   Feedback, full-scale saw:  0.33 0.52 0.68 0.84 1.00
//   Feedback, half-scale saw:  0.24 0.40 0.57 0.74 0.93
//   Feedback, saw at 0.05:     0    0.10 0.18 0.32 0.67
//   Feedforward, full scale:   0.33 0.48 0.59 0.68 0.76
// 0 at the center in every mode.
constexpr float kCombLedGain = 1.2f;

// LED floor, subtracted from the smoothed |ring| before the square root.
// The feedback knob has no dead zone, and one ADC count off the center is
// a feedback of 0.002; the square root would lift that ring to a glow
// (0.03 for a full-scale saw at 0.001 off the center, 0.065 at 0.004).
// With the floor, the LED is exactly 0 within 0.004 of the center (about
// four ADC counts) for a full-scale saw or full-scale noise, in every mode,
// at 36,621 Hz and 48 kHz: the largest smoothed |ring| there is 0.0054. At
// 0.006 off it is 0 or 0.013, and at 0.02 off it reads 0.10 to 0.15. The
// floor also blanks rings that are both quiet and short: with a 0.05 input,
// the feedback knob from 0.3 to 0.6 in Feedback and Both and from 0.4 to
// 0.6 in Feedforward gives a dark LED.
constexpr float kCombLedFloor = 0.008f;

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
  float energyIn = 0.0f;             // smoothed |ring| for the LED, stage 1
  float energy = 0.0f;               // smoothed |ring| for the LED, stage 2
  float dampCoef = 0.99f;            // loop low-pass coefficient (cached)
  float dampCoefFor = -1.0f;         // dampSmooth that dampCoef was made for
                                     // (-1: make it on the next sample)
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
    energyIn = 0.0f;
    energy = 0.0f;
    dampCoefFor = -1.0f;
    primed = false;
  }

  // 0..1 brightness for the panel LED: the ring, not the input (see
  // the top of this file). The square root runs here, not in process().
  // The sketch's ISR reads it once per sample: sqrtf is no transcendental,
  // and the RP2350's FPU has a square-root instruction.
  float ledLevel() const {
    const float e = energy - kCombLedFloor;
    return e > 0.0f ? clampf(sqrtf(e * kCombLedGain), 0.0f, 1.0f) : 0.0f;
  }

  // Flush denormals in the recirculating state (cheap, keeps the loop fast
  // during long silences at high feedback).
  static inline float fdenorm(float x) {
    return (x < 1e-15f && x > -1e-15f) ? 0.0f : x;
  }

  // Coefficient of the one-pole low-pass y += a (x - y) with cutoff `fc`, as
  // the hardware's filter sounds. The firmware first used onePoleCoef(fc, dt):
  // 2 pi fc dt, clamped at 0.99. At 36,621 Hz that is not a pole at fc: the
  // filter's real cutoff is -ln(1 - a) / (2 pi dt), higher than fc, and the
  // clamp holds every fc above 5,770 Hz at the same value. The hardware's
  // sound is the reference, so this takes the old coefficient at the hardware
  // rate, converts it to the cutoff in hertz that it gives there, and makes
  // that cutoff at the rate of `dt`: 1 - (1 - aHw)^(fsHw dt). At 36,621 Hz
  // the result is the old coefficient. At another rate the filter has the
  // hardware's cutoff in hertz. One logf() and one expf(): cache the result.
  static float hwOnePoleCoef(float fc, float dt) {
    const float aHw = onePoleCoef(fc, 1.0f / kCombHwFs);
    return 1.0f - expf(logf(1.0f - aHw) * (kCombHwFs * dt));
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
    // hwOnePoleCoef() keeps the hardware's sound: the old 0.99 clamp holds
    // the coefficient still over the first 60 % of the damping travel at
    // 36,621 Hz, and so it does at every rate. The cutoff in hertz is the
    // hardware's at any rate. The coefficient is made again only on a step
    // of kCombDampStep, when the smoother reaches its target, or on a new
    // rate, so pot noise does not run logf() and expf() on every sample.
    if (fabsf(dampSmooth - dampCoefFor) > kCombDampStep ||
        (dampSmooth == damping && dampCoefFor != damping) || dt != dampCoefDt) {
      const float cutoff = mapClampf(dampSmooth, 0.0f, 1.0f, 14000.0f, 300.0f);
      dampCoef = hwOnePoleCoef(cutoff, dt);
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

    // The LED follows the ring: fb * loopLp, the part that recirculates,
    // in every mode, and exactly 0 at zero feedback.
    const float mag = fabsf(fb * loopLp);
    const float ledCoef = onePoleCoef(8.0f, dt);
    energyIn += (mag - energyIn) * ledCoef;
    energy += (energyIn - energy) * ledCoef;
    // In silence the LED level would decay into the subnormal range and stay
    // there. Near its input each stage snaps to it; the error is below 1e-6.
    if (fabsf(mag - energyIn) < 1e-6f) energyIn = mag;
    if (fabsf(energyIn - energy) < 1e-6f) energy = energyIn;
    // The gate chokes the ring at once, so the LED goes dark at once too.
    if (fbKill) energyIn = energy = 0.0f;

    return in + (wetSig - in) * wetSmooth;
  }
};

}  // namespace sc
