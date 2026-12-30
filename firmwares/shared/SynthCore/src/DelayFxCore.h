#pragma once

// Delay FX — clean/dirty mono digital delay core.
//
// Used by:
//   - firmwares/hagiwo-mod2/mod2-delay/mod2-delay.ino
//   - rack-plugins/src/mod2-delay.cpp
//
// Bread-and-butter delay over sc::DelayLine (caller-provided int16 buffer).
// Fractional read with linear interpolation. Time changes crossfade between
// two read heads (35 ms raised-cosine) so sweeping the knob never pitch-zips.
// The crossfade sums the two heads with gains that add to 1, so uncorrelated
// material dips by about 3 dB in the middle of a fade.
// Feedback reaches 110% and the write is always soft-saturated, so it
// self-oscillates musically instead of clipping the int16 buffer: from about
// 91% of the knob up, a repeat grows to a steady level (peaks of 0.53 of full
// scale in CLEAN, 0.39 in DIRTY, at full feedback). The soft saturation also
// shapes the input on its way into the line: a full-scale input echoes at
// 0.78 (-2.2 dB). Below 100% feedback the repeats decay until they reach the
// last int16 step (-90 dBFS), then stop at exactly 0. Two modes:
//   CLEAN — no filter in the feedback path. (The fractional read still
//           low-passes a repeat a little on each pass when the delay is not
//           a whole number of samples.)
//   DIRTY — feedback through a soft saturator (gain 1 for a small signal) and
//           a one-pole low-pass at about 3.3 kHz, darkening each repeat
//           (bucket-brigade flavour).
// A hold gate (IN2 on hardware) keeps the input out of the line and repeats
// the line's contents unchanged for as long as it is high (see holdCopy());
// the dry input still reaches the output through the mix. On release the held
// audio spills over and decays at the knob's feedback setting.
//
// Pure C++: depends only on sc_math.h / sc_dsp.h (<math.h>/<stdint.h>). No
// Arduino.h, rack.hpp or Pico SDK; float only, no heap, no STL — compiles on
// AVR, RP2350 and the desktop.
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. Derived from firmwares/hagiwo-mod2/mod2-delay/mod2-delay.ino, an
// original maddie synths firmware by Madelyn Yeary, released under CC0 1.0.

#include "sc_dsp.h"
#include "sc_math.h"

namespace sc {

// Feedback-path colour (BUTTON short-press toggles these on hardware).
enum DelayFxMode : uint8_t {
  DELAYFX_CLEAN = 0,  // transparent repeats
  DELAYFX_DIRTY = 1,  // saturated + darkened repeats
  DELAYFX_MODE_COUNT = 2
};

// POT1 -> delay time in seconds: exponential taper 10 ms (pot=0) .. maxSec.
inline float delayFxTimeSec(float pot01, float maxSec) {
  return 0.010f * powf(maxSec / 0.010f, clampNanHi(pot01, 0.0f, 1.0f));
}

constexpr float kDelayFxMaxFeedback = 1.1f;

// POT2 -> feedback amount: 0 .. 110% (soft-limited into self-oscillation).
inline float delayFxFeedback(float pot01) {
  return kDelayFxMaxFeedback * clampNanHi(pot01, 0.0f, 1.0f);
}

// Clock-synced ratios: with a clock on IN1, POT1 picks a musical division /
// multiple of the measured period instead of an absolute time.
constexpr float kDelayFxClockRatios[8] = {
    0.25f, 1.0f / 3.0f, 0.5f, 2.0f / 3.0f, 0.75f, 1.0f, 1.5f, 2.0f};

inline float delayFxClockRatio(float pot01) {
  // clampNanHi: a NaN must not reach the table index.
  int idx = (int)(clampNanHi(pot01, 0.0f, 1.0f) * 7.999f);
  return kDelayFxClockRatios[idx];
}

// The MOD2 hardware's audio rate (mod2::AUDIO_FS; this header cannot include
// Mod2Common). The DIRTY low-pass is set so that it sounds at every rate as it
// does on the hardware at this rate.
constexpr float kDelayFxHwRate = 36621.0f;

// The DIRTY low-pass as the old firmware set it: onePoleCoef(2500 Hz) at the
// hardware rate.
constexpr float kDelayFxDirtyHz = 2500.0f;

struct DelayFxCore {
  // Parameters (write directly; see the mappers above).
  float timeSec = 0.5f;              // target delay time
  float feedback = 0.4f;             // 0 .. kDelayFxMaxFeedback
  float wet = 0.5f;                  // 0 dry .. 1 fully wet
  uint8_t mode = DELAYFX_CLEAN;      // DelayFxMode
  bool hold = false;                 // gate: infinite repeat, input kept out

  static constexpr float kXfadeSec = 0.035f;   // read-head crossfade length
  static constexpr float kRetuneRatio = 0.005f;  // time change that retriggers

  // State.
  DelayLine line;
  float headA = 4410.0f;  // active read delay (samples)
  float headB = 4410.0f;  // incoming read delay while crossfading
  float xfade = 1.0f;     // 0 -> 1 crossfade position (1 = settled on A)
  float fbLp = 0.0f;      // DIRTY one-pole low-pass state
  float dirtyCoef = 0.0f; // DIRTY low-pass coefficient (cached)
  float dirtyCoefDt = 0.0f;  // dt that dirtyCoef was made for
  bool primed = false;    // first process() snaps the heads to the target

  // `buf`/`n`: caller-owned arena; usable delay is n-2 samples.
  void init(int16_t* buf, uint32_t n) {
    line.init(buf, n);
    reset();
  }

  void reset() {
    line.clear();
    xfade = 1.0f;
    fbLp = 0.0f;
    primed = false;  // heads snap on the next process(), once dt is known
  }

  // Hold: copy the int16 sample `d` slots back into the write slot, without a
  // trip through float. The line repeats every `d` samples with no change.
  // A float rewrite loses one step toward zero on every pass (the read scales
  // by 1/32768, the write by 32767 and truncates), and a fractional read
  // low-passes each pass: in 60 s of hold a -50 dBFS repeat fell by 38 dB, and
  // a 2 kHz repeat by 13 dB, at 36,621 Hz.
  void holdCopy(uint32_t d) {
    uint32_t src = line.writeIdx + line.len - d;
    if (src >= line.len) src -= line.len;
    line.buf[line.writeIdx] = line.buf[src];
    if (++line.writeIdx >= line.len) line.writeIdx = 0;
  }

  // Advance one sample of `dt` seconds and return the wet/dry output.
  float process(float in, float dt) {
    // A NaN or an infinity has no int16 value for the line, and an infinity
    // or a huge sample would write a full-scale click that recirculates.
    in = audioIn(in);

    const float maxDelay = (float)(line.len - 2);
    // clampNanHi: a NaN time must not reach the read index.
    const float target = clampNanHi(timeSec / dt, 1.0f, maxDelay);
    if (!primed) {
      headA = headB = target;
      primed = true;
    }

    // Retune = raised-cosine crossfade from the settled head to a new one at
    // the target delay. Only start a new fade once the last one finishes, so
    // a moving knob chases the target in clickless ~35 ms hops.
    if (xfade >= 1.0f && fabsf(target - headA) > headA * kRetuneRatio) {
      headB = target;
      xfade = 0.0f;
    }
    float echo;
    if (xfade < 1.0f) {
      xfade += dt / kXfadeSec;
      if (xfade >= 1.0f) {
        headA = headB;
        xfade = 1.0f;
        echo = line.read(headA);
      } else {
        const float mix = raisedCosine(xfade);
        echo = lerpf(line.read(headA), line.read(headB), mix);
      }
    } else {
      echo = line.read(headA);
    }

    // Feedback path: DIRTY saturates and darkens each repeat pass. The
    // saturator has a gain of 1 for a small signal, so the feedback knob
    // sets the loop gain in both modes. The old saturator, tanh(3x)/tanh(2),
    // had a gain of 3.1: DIRTY self-oscillated from 29 % of the knob, and
    // its repeats grew where CLEAN's decayed.
    float fb = echo;
    if (mode == DELAYFX_DIRTY) {
      fb = tanhf(fb);
      // The old firmware used onePoleCoef(2500 Hz, dt), which moves with the
      // rate. This coefficient is the same at the hardware rate (0.4289) and
      // puts the pole at the same frequency (3265 Hz) at any other rate.
      // logf/expf run only when dt changes.
      if (dt != dirtyCoefDt) {
        const float aHw = onePoleCoef(kDelayFxDirtyHz, 1.0f / kDelayFxHwRate);
        const float fcEff = -logf(1.0f - aHw) * kDelayFxHwRate / kTwoPi;
        dirtyCoef = 1.0f - expf(-kTwoPi * fcEff * dt);
        dirtyCoefDt = dt;
      }
      fbLp += (fb - fbLp) * dirtyCoef;
      // When the tail ends, the line reads exactly 0 and the low-pass would
      // decay into the subnormal range. Near its input it snaps to it; the
      // error is below 1e-6, far below one int16 step (3e-5).
      if (fabsf(fb - fbLp) < 1e-6f) fbLp = fb;
      fb = fbLp;
    }

    if (hold) {
      // Hold gate: the input stays out of the line and the line repeats at
      // the settled delay, losslessly (see holdCopy()). During a crossfade
      // the faded echo is written, so the loop length changes without a
      // click. (DelayLine::write still clamps, so the buffer stays safe.)
      if (xfade >= 1.0f)
        holdCopy((uint32_t)clampf(headA + 0.5f, 1.0f, maxDelay));
      else
        line.write(echo);
    } else {
      // The write is soft-saturated: >100% feedback self-oscillates into a
      // warm limit instead of wrapping the int16 buffer.
      line.write(softSat(in + fb * clampNanHi(feedback, 0.0f, kDelayFxMaxFeedback)));
    }

    return in + (echo - in) * clampNanHi(wet, 0.0f, 1.0f);
  }
};

}  // namespace sc
