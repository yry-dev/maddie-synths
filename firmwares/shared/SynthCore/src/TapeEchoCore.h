#pragma once

// Tape Echo — worn-tape delay core.
//
// Used by:
//   - firmwares/hagiwo-mod2/mod2-tape-echo/mod2-tape-echo.ino
//   - rack-plugins/src/mod2-tape-echo.cpp
//
// Same sc::DelayLine engine as DelayFxCore, but the read head is a tape
// transport: the write head advances 1 sample/sample while the read head
// advances at a servo-controlled `rate`, so time changes are heard as
// tape-speed pitch bends (the key feel — repeats glide, never crossfade).
// On top of that:
//   - Wow (slow sine on the read position) + flutter (faster jitter + filtered
//     noise), both scaled by the "tape age" macro.
//   - Echo: occasional dropouts (short random gain dips above half age).
//   - Feedback path: soft saturation -> one-pole low-pass whose cutoff drops
//     with age -> DC blocker.
//   - Splice gate: read rate ramps exponentially to 0 (tape stop — pitch
//     dives, output fades) and lurches back up to re-catch the write head on
//     release.
// The read/write gap accumulates in double: 1-rate deltas can be ~1e-3 sample
// against a gap of ~1e5 samples, which float32 quantizes audibly (README's
// 64-bit-phase note). RP2350 has a hardware double coprocessor, so this stays
// cheap on the firmware too.
//
// Rate independence: the hardware runs at kTapeHwFs, and the hardware's sound
// is the reference. At every rate the feedback low-pass has the cutoff that
// onePoleCoef() gives it at kTapeHwFs (see process()), and the flutter noise
// has the level it has there. The other times (servo, splice,
// LFO rates, dropouts) are set in seconds and were already rate-true.
//
// Pure C++: depends only on sc_math.h / sc_dsp.h (<math.h>/<stdint.h>). No
// Arduino.h, rack.hpp or Pico SDK; no heap, no STL — compiles on AVR, RP2350
// and the desktop.
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. Derived from
// firmwares/hagiwo-mod2/mod2-tape-echo/mod2-tape-echo.ino, an original maddie
// synths firmware by Madelyn Yeary, released under CC0 1.0.

#include "sc_dsp.h"
#include "sc_math.h"

namespace sc {

// POT1 -> delay time in seconds: exponential taper 30 ms (pot=0) .. maxSec.
inline float tapeEchoTimeSec(float pot01, float maxSec) {
  return 0.030f * powf(maxSec / 0.030f, clampf(pot01, 0.0f, 1.0f));
}

// Shift-layer pot -> feedback: the small-signal loop gain, 0 .. 1.1, as in
// mod2-delay. Repeats decay below about 91 % of the pot and sustain above it.
inline float tapeEchoFeedback(float pot01) {
  return 1.1f * clampf(pot01, 0.0f, 1.0f);
}

// The highest loop gain the core accepts (mod2-fx goes to 1.2).
static constexpr float kTapeEchoMaxLoopGain = 1.2f;

// Small-signal gain of the loop's saturator at `age`. The saturator is
// tanh(h * d * x) / tanh(h) with h = 1.5 + 2 age and d = 1 + 1.5 age, so its
// slope at 0 is h * d / tanh(h): 1.66 at age 0 and 8.77 at age 1. The core
// divides the feedback by it, so that the feedback is the loop gain at every
// age. Before, the feedback multiplied it, and a quiet repeat grew without end
// from a feedback of 0.61 at age 0, or 0.11 at age 1.
inline float tapeEchoSatGain(float age) {
  const float h = 1.5f + 2.0f * age;
  return h * (1.0f + 1.5f * age) / tanhf(h);
}

// MOD2 audio rate (150 MHz / 4096). The cores cannot include Mod2Common, so
// the rate the hardware's sound is defined at lives here.
static constexpr float kTapeHwFs = 150000000.0f / 4096.0f;  // 36621.09 Hz

struct TapeEchoCore {
  // Parameters (write directly; see the mappers above).
  float timeSec = 0.4f;   // target delay time (tape speed servos toward it)
  float age = 0.3f;       // 0 new tape .. 1 dying: wow/flutter+HF loss+sat+dropouts
  float feedback = 0.5f;  // small-signal loop gain, 0 .. kTapeEchoMaxLoopGain
  float wet = 0.5f;       // 0 dry .. 1 fully wet
  bool splice = false;    // gate: tape-stop lurch while high

  // Servo/transport tuning.
  static constexpr float kServoSec = 0.22f;   // gap settle time constant
  static constexpr float kRateMin = 0.0f;
  static constexpr float kRateMax = 2.5f;
  static constexpr float kSpliceSec = 0.06f;  // tape-stop ramp time constant
  // Smoothing of the age and the wet/dry mix. A jump of the age moved the
  // read head by up to 3 ms in one sample (a 1.9 V click); a jump of the mix
  // stepped the output from the dry to the wet signal.
  static constexpr float kCtrlSmoothHz = 25.0f;
  // Feedback DC blocker corner: the 11.66 Hz of sc::DcBlocker at kTapeHwFs.
  // Without it the loop held a DC offset of up to 3.3 V after a burst, once
  // the loop gain passed 1 (see tapeEchoFeedback). On each pass it takes
  // 0.35 dB and 16 degrees at 40 Hz: the bass of the repeats thins a little.
  static constexpr float kLoopHpHz = 11.66f;
  // The feedback low-pass coefficient is computed again only when the
  // smoothed age has moved this far (0.4 % of the cutoff), so that pot noise
  // does not cost a powf() per sample.
  static constexpr float kAgeCoefStep = 0.002f;

  // State.
  DelayLine line;
  double gap = 12000.0;      // read/write head distance in samples
  float spliceEnv = 1.0f;    // 1 running .. 0 stopped
  float wowPhase = 0.0f;
  float flutterPhase = 0.0f;
  float flutterNoise = 0.0f;  // low-passed noise component
  uint32_t rng = 0x7a9e0421u;
  float fbLp = 0.0f;          // feedback low-pass state
  float dropGain = 1.0f;      // dropout gain (slewed)
  float dropTimer = 0.0f;     // seconds of dropout remaining
  float led = 0.0f;           // 0..1 "tape health" flicker for the panel LED
  bool primed = false;        // first process() snaps the gap and smoothers
  float ageS = 0.0f;          // smoothed age
  float wetS = 0.0f;          // smoothed wet/dry mix
  float hpX1 = 0.0f, hpY1 = 0.0f;  // feedback DC blocker state

  // Caches, computed again when dt or the smoothed age moves.
  float cachedDt = -1.0f;
  float hpR = 0.0f;           // DC blocker pole
  float noiseScale = 1.0f;    // keeps the flutter noise level at every rate
  float ctrlCoef = 0.0f;      // control smoother coefficient
  float coefAge = -1.0f;      // age the two cached values below belong to
  float lpCoef = 0.99f;       // feedback low-pass coefficient
  float satNorm = 1.0f;       // 1 / tanhf(saturator hardness)
  float fbNorm = 1.0f;        // 1 / tapeEchoSatGain(age)

  // `buf`/`n`: caller-owned arena. Size it beyond the max delay time — the
  // gap grows 1 sample/sample during a tape stop, and the extra room is what
  // makes the release lurch audible before the gap clamps.
  void init(int16_t* buf, uint32_t n) {
    line.init(buf, n);
    reset();
  }

  void reset() {
    line.clear();
    primed = false;  // gap snaps to the target on the next process()
    spliceEnv = 1.0f;
    wowPhase = flutterPhase = 0.0f;
    flutterNoise = 0.0f;
    rng = 0x7a9e0421u;
    fbLp = 0.0f;
    dropGain = 1.0f;
    dropTimer = 0.0f;
    led = 0.0f;
    hpX1 = hpY1 = 0.0f;
    coefAge = -1.0f;  // primed is false, so the smoothers snap on next process()
  }

  // Advance one sample of `dt` seconds and return the wet/dry output.
  float process(float in, float dt) {
    in = audioIn(in);  // one NaN/inf/huge sample must not reach the tape
    if (dt != cachedDt) {
      cachedDt = dt;
      hpR = expf(-kTwoPi * kLoopHpHz * dt);
      // A one-pole's output noise level goes as sqrt(coefficient), so white
      // noise into a 30 Hz one-pole gets weaker as the rate rises. This
      // scale keeps the hardware's level.
      noiseScale = sqrtf(1.0f / (dt * kTapeHwFs));
      ctrlCoef = onePoleCoef(kCtrlSmoothHz, dt);
      coefAge = -1.0f;
    }
    // clampNanHi: a NaN control must not reach the read index or a state.
    const float ageIn = clampNanHi(age, 0.0f, 1.0f);
    const float wetIn = clampNanHi(wet, 0.0f, 1.0f);
    const float fbAmt = clampNanHi(feedback, 0.0f, kTapeEchoMaxLoopGain);
    const float maxGap = (float)(line.len - 2);
    const float targetGap = clampNanHi(timeSec / dt, 1.0f, maxGap);
    if (!primed) {
      gap = (double)targetGap;
      ageS = ageIn;
      wetS = wetIn;
      primed = true;
    }
    ageS += (ageIn - ageS) * ctrlCoef;
    if (fabsf(ageIn - ageS) < 1e-6f) ageS = ageIn;
    wetS += (wetIn - wetS) * ctrlCoef;
    if (fabsf(wetIn - wetS) < 1e-6f) wetS = wetIn;

    if (fabsf(ageS - coefAge) > kAgeCoefStep) {
      coefAge = ageS;
      // Feedback low-pass, hardware rule: the coefficient that onePoleCoef()
      // gives at kTapeHwFs (clamped at 0.99 below age 0.17, where the filter
      // is almost open), turned into the cutoff that coefficient really has,
      // then into the coefficient for this rate. The hardware keeps its
      // value to within 2e-4 of output; at 96 kHz the loop at age 0 lost
      // 3 dB at 12 kHz per pass before this rule and now loses 0.4 dB.
      const float fc = 8000.0f * powf(1200.0f / 8000.0f, coefAge);
      const float aHw = onePoleCoef(fc, 1.0f / kTapeHwFs);
      lpCoef = 1.0f - powf(1.0f - aHw, kTapeHwFs * dt);
      satNorm = 1.0f / tanhf(1.5f + 2.0f * coefAge);
      fbNorm = 1.0f / tapeEchoSatGain(coefAge);
    }
    const float a2 = ageS * ageS;  // most degradations come in quadratically

    // --- transport: servo the read rate so the gap settles on the target.
    // rate = spliceEnv * (1 + err/settle) -> exponential glide with a pitch
    // bend proportional to how far the time knob just moved.
    const float spliceTarget = splice ? 0.0f : 1.0f;
    spliceEnv += (spliceTarget - spliceEnv) * (dt / kSpliceSec);
    // Snap near the target: a held gate would leave a subnormal number.
    if (fabsf(spliceTarget - spliceEnv) < 1e-6f) spliceEnv = spliceTarget;
    const float err = (float)(gap - (double)targetGap);
    // The servo alone stays >= 0.3x (a long jump pitch-dives, never stalls);
    // only the splice envelope can take the transport all the way to 0.
    float rate = spliceEnv * clampf(1.0f + err * (dt / kServoSec), 0.3f, kRateMax);
    rate = clampf(rate, kRateMin, kRateMax);
    gap += (double)(1.0f - rate);
    if (gap > (double)maxGap) gap = (double)maxGap;  // stop ran out of tape
    if (gap < 1.0) gap = 1.0;

    // --- wow & flutter: position modulation on the read head, depth ~ age².
    wowPhase += 0.9f * dt;
    if (wowPhase >= 1.0f) wowPhase -= 1.0f;
    flutterPhase += 8.0f * dt;
    if (flutterPhase >= 1.0f) flutterPhase -= 1.0f;
    flutterNoise += (noise1f(rng) * noiseScale - flutterNoise) * onePoleCoef(30.0f, dt);
    const float flutter = sinf(kTwoPi * flutterPhase) * 0.6f + flutterNoise;
    // Wow up to +/-3 ms, flutter up to +/-0.4 ms of read-position offset. At
    // age 1 the 0.9 Hz wow bends the pitch by +/-29.5 cents and the 8 Hz
    // flutter by +/-20.9 cents; the peaks reach about +/-88 cents with the
    // noise. At age 0.5 they are a quarter of that (measured, 1 kHz tone).
    const float modSec = a2 * (0.0030f * sinf(kTwoPi * wowPhase) + 0.0004f * flutter);
    const float echoRaw = line.read((float)gap + modSec / dt);

    // --- dropouts: at high age, brief random gain dips in the echo signal.
    if (dropTimer > 0.0f) {
      dropTimer -= dt;
    } else if (a2 > 0.25f) {
      // Expected rate ramps from 0 at age 0.5 to 1.43 dips/s at age 1
      // (0.64/s at age 0.75): each dip is 25 ms at -12 dB.
      const float p = (a2 - 0.25f) * 2.0f * dt;
      if ((float)(xorshift32(rng) >> 8) * (1.0f / 16777216.0f) < p)
        dropTimer = 0.025f;
    }
    dropGain += ((dropTimer > 0.0f ? 0.25f : 1.0f) - dropGain) * onePoleCoef(120.0f, dt);
    const float echo = echoRaw * dropGain;

    // --- feedback path: saturation drive and HF loss both worsen with age.
    // softClipTanh(x * drive, hardness), with its 1/tanhf(hardness) cached.
    const float hard = 1.5f + 2.0f * ageS;
    float fb = tanhf(hard * echo * (1.0f + 1.5f * ageS)) * satNorm;
    fbLp += (fb - fbLp) * lpCoef;
    if (fabsf(fbLp) < 1e-20f) fbLp = 0.0f;  // no subnormal after silence
    // DC blocker: a loop gain above 1 at DC latched the tape to an offset.
    const float hp = fbLp - hpX1 + hpR * hpY1;
    hpX1 = fbLp;
    hpY1 = fabsf(hp) < 1e-20f ? 0.0f : hp;
    fb = hp;

    // softSat also limits what goes on the tape, so even the first repeat is
    // a little compressed (a 5 V peak comes back at 3.9 V). fbNorm cancels
    // the saturator's small-signal gain: fbAmt is the loop gain.
    line.write(softSat(in + fb * (fbAmt * fbNorm)));

    // --- LED: tape health — steady when new, flickering when worn.
    led = clampf(0.85f - 0.5f * a2 + 0.45f * a2 * flutter, 0.0f, 1.0f) *
          (0.3f + 0.7f * dropGain) * spliceEnv;

    // Tape-stop also fades the wet signal: a read head at rate ~0 would
    // otherwise hold a DC value. Normal servo glides (rate < 1) stay at
    // full level — only the splice envelope fades.
    const float wetSig = echo * spliceEnv;
    return in + (wetSig - in) * wetS;
  }
};

}  // namespace sc
