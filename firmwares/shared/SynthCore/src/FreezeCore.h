#pragma once

// Freeze — buffer capture & seamless loop core.
//
// Used by:
//   - firmwares/hagiwo-mod2/mod2-freeze/mod2-freeze.ino
//   - rack-plugins/src/mod2-freeze.cpp
//
// The simplest "deep" effect: a circular buffer records the incoming audio
// while the freeze is off; FREEZE stops the write head and plays a windowed
// loop out of the frozen buffer, so a held chord / drone survives even after the input goes
// silent. POT1 sets the loop length (5 ms .. the buffer less the seam
// crossfade — short lengths turn a tone into a pitched buzz-drone), POT2
// scans the loop window through the captured buffer (position 0 = the
// freshest slice, right behind the freeze point; position 1 = the oldest). A shift layer (BUTTON+POT) sets the frozen
// vs. live mix and the loop-seam crossfade length. Three playback modes cycle on
// a short button press: Forward / Ping-pong / Half-speed (a free octave-down pad
// via a 0.5x read rate). A re-capture trigger grabs fresh audio without leaving
// freeze.
//
// The loop seam is the whole quality battle: an equal-power crossfade blends the
// loop tail into a guard region just past the loop end, so the wrap never
// clicks. With steady noise the level across the seam stays within 0.7 dB. A
// sine that happens to meet itself in phase rises by up to 3 dB at the seam's
// middle; one that meets itself in antiphase cancels there for a moment. Any
// crossfade of a loop does one or the other. Ping-pong needs no seam: it turns
// around, and its largest one-sample step is the input's own. Engaging /
// releasing freeze crossfades live<->frozen with a one-pole fade of 10 ms time
// constant (99% after 46 ms). A re-capture swaps the old loop for the new one
// with a 10 ms linear crossfade.
//
// Forward and Ping-pong read whole buffer samples, so the loop is an exact copy
// of the captured audio (a fractional read point would interpolate and dull
// the highs: a half-sample offset is -2.4 dB at 10 kHz at 44.1 kHz). The loop
// length is therefore a whole number of samples. Half-speed reads halfway
// points with linear interpolation, which dulls the highs the same way on
// every other sample.
//
// The capture memory is a caller-provided int16 arena over a private circular
// buffer (no heap, per the SynthCore rules): the firmware hands it a ~400 KB
// static SRAM arena (freezeArenaSamples() ~ 5.5 s at 36.6 kHz — the RP2350 RAM
// budget), the Rack port a std::vector sized for the engine rate. int16 storage
// halves the RAM vs. float and matches the PWM path's resolution. A frozen loop
// only reads the buffer, so it neither decays nor drifts: after 10 minutes it
// is sample-for-sample the loop it was.
//
// Pure C++: depends only on sc_math.h / sc_dsp.h (<math.h>/<stdint.h>). No
// Arduino.h, rack.hpp or Pico SDK; float only, no heap, no STL — compiles on
// AVR, RP2350 and the desktop. Sample-rate independent: process(in, dt) converts
// every time to samples of the caller's rate, and the buffer holds 5.5 s at any
// rate, so loop times and pitch match on every host.
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. Derived from firmwares/hagiwo-mod2/mod2-freeze/mod2-freeze.ino, an
// original maddie synths firmware by Madelyn Yeary, released under CC0 1.0.

#include <math.h>
#include <stdint.h>

#include "sc_dsp.h"
#include "sc_math.h"

namespace sc {

// Playback direction / rate (BUTTON short-press cycles these on hardware).
enum FreezePlayMode : uint8_t {
  FREEZE_FORWARD = 0,    // loop forward at pitch
  FREEZE_PINGPONG = 1,   // bounce forward<->backward (click-free turnarounds)
  FREEZE_HALFSPEED = 2,  // forward at 0.5x — octave-down pad
  FREEZE_MODE_COUNT = 3
};

// Full capture length. 5.5 s at the MOD2 audio rate (36,621 Hz) is 201,431
// int16 samples, 403 KB of the RP2350's 520 KB SRAM (see mod2-fx/README.md).
// The longest loop is this less the seam crossfade and one sample.
constexpr float kFreezeBufferSec = 5.5f;

// Shortest loop window; below this the loop is a pitched buzz rather than audio.
constexpr float kFreezeMinLoopSec = 0.005f;

// Longest loop-seam crossfade ("smeared wash"); the minimum is kept at 5 ms so
// even a "tight" loop still crossfades and never clicks.
constexpr float kFreezeMaxXfadeSec = 0.250f;

// Arena size (samples) for a given sample rate. +guard so the seam crossfade's
// look-ahead read always lands inside the recorded ring.
inline uint32_t freezeArenaSamples(float fsHz) {
  return (uint32_t)(kFreezeBufferSec * fsHz) + 16;
}

// POT1 -> loop length in seconds: exponential taper 5 ms (pot=0) .. maxSec.
inline float freezeLoopLenSec(float pot01, float maxSec) {
  return kFreezeMinLoopSec *
         powf(maxSec / kFreezeMinLoopSec, clampf(pot01, 0.0f, 1.0f));
}

// BUTTON+POT2 -> seam crossfade length in seconds: 5 ms .. 250 ms.
inline float freezeXfadeSec(float pot01) {
  return kFreezeMinLoopSec +
         clampf(pot01, 0.0f, 1.0f) * (kFreezeMaxXfadeSec - kFreezeMinLoopSec);
}

// Flush sub-denormal filter state to zero (portable, no <cfloat> / intrinsics).
inline float freezeFlush(float x) {
  return (x < 1e-18f && x > -1e-18f) ? 0.0f : x;
}

// One-pole step that lands on its target. Without the snap a state that decays
// toward 0 (a position or a mix at 0) ends as a subnormal number after a few
// seconds, and subnormal arithmetic is slow on some CPUs.
inline void freezeSmooth(float& s, float target, float coef) {
  s += (target - s) * coef;
  if (fabsf(target - s) < 1e-6f) s = target;
}

// The same for a gain, which also lands when a step makes no progress. Near 1
// a one-pole stops a few float steps short (1.4e-5 short for the freeze fade at
// 48 kHz), and a fully frozen output then kept 1.4e-5 of the live input.
inline void freezeSmoothGain(float& s, float target, float coef) {
  const float prev = s;
  s += (target - s) * coef;
  if (s == prev || fabsf(target - s) < 1e-6f) s = target;
}

// sin(x) for x in [0, pi/2]: a 7th-order Taylor polynomial, error below 1.6e-4.
// The seam crossfade calls it on every sample, where sinf and cosf would cost
// a few hundred cycles of the RP2350's audio interrupt.
inline float freezeSinQ(float x) {
  const float x2 = x * x;
  return x * (1.0f - x2 * (1.0f / 6.0f - x2 * (1.0f / 120.0f - x2 * (1.0f / 5040.0f))));
}

struct FreezeCore {
  // Parameters (write directly; see the mappers above).
  float loopLen = 0.5f;             // target loop length (seconds)
  float position = 0.0f;            // 0..1 window position in the buffer
  float xfadeLen = 0.030f;          // seam crossfade length (seconds)
  float wet = 1.0f;                 // frozen vs. live blend (0 dry .. 1 frozen)
  uint8_t mode = FREEZE_FORWARD;    // FreezePlayMode
  bool freeze = false;              // gate/latch: stop the write head & loop

  static constexpr float kEnterSec = 0.010f;  // live<->frozen crossfade time

  // Capture memory (caller-owned; freezeArenaSamples() long).
  int16_t* buf = nullptr;
  uint32_t cap = 0;
  uint32_t writeIdx = 0;   // next slot to write while recording

  // State.
  bool frozen = false;         // internal latch mirroring `freeze` edges
  float anchor = 0.0f;         // buffer index of the newest frozen sample
  float phase = 0.0f;          // read position within the loop (samples)
  int8_t dir = 1;              // ping-pong direction
  float freezeMix = 0.0f;      // 0 live .. 1 frozen (kEnterSec ramp)
  uint32_t recaptureLeft = 0;  // samples of fresh audio still to grab
  bool recaptureReq = false;   // set by recapture(), consumed in process()
  float swapAnchor = 0.0f;     // anchor of the loop a re-capture replaced
  float swapMix = 0.0f;        // 1 old loop .. 0 new loop (kEnterSec ramp)

  // Smoothed parameters (one-pole, no zipper).
  float loopLenS = 0.5f;
  float positionS = 0.0f;
  float xfadeS = 0.030f;
  float wetS = 1.0f;
  bool primed = false;

  // Live-input level for the LED.
  float inEnv = 0.0f;

  // `b`/`n`: caller-owned arena (freezeArenaSamples() long).
  void init(int16_t* b, uint32_t n) {
    buf = b;
    cap = n;
    reset();
  }

  void reset() {
    if (buf)
      for (uint32_t i = 0; i < cap; i++) buf[i] = 0;
    writeIdx = 0;
    frozen = false;
    anchor = 0.0f;
    phase = 0.0f;
    dir = 1;
    freezeMix = 0.0f;
    recaptureLeft = 0;
    recaptureReq = false;
    swapAnchor = 0.0f;
    swapMix = 0.0f;
    inEnv = 0.0f;
    primed = false;
  }

  // Grab fresh audio into the buffer without leaving freeze (IN2 on hardware).
  // ISR-safe: just latches a request the next process() consumes.
  //
  // The buffer holds still while frozen, so its audio is a chain of the live
  // stretches between freezes. Two cases leave a loop that splices old audio
  // to new, with a jump on every pass:
  // - Freezing again soon after a release, with a window (loop + seam) longer
  //   than the live stretch since then. Measured: a 0.71 s window 0.3 s after
  //   a release, on a 220 Hz sine of peak 0.5, steps by up to 0.51, 27 times
  //   the sine's own step.
  // - A re-capture at a Position above 0. It renews the loop length plus the
  //   seam right behind the freeze point, but the window sits further back by
  //   the position. Measured at 36,621 Hz: a 1.5 s loop at position 0.3 gets
  //   0.32 s of fresh audio and steps by up to 0.50 on every pass (the old
  //   core: 0.29 s, 0.35). Only at Position 0 does a re-capture renew the
  //   whole loop.
  void recapture() { recaptureReq = true; }

  // 0..1 brightness for the panel LED — solid when frozen, follows the input
  // level while live.
  float ledLevel() const {
    return clampf(freezeMix + (1.0f - freezeMix) * inEnv, 0.0f, 1.0f);
  }

  // Read the frozen buffer at fractional index `idx` (wrapped into the ring),
  // linear interpolation, int16 -> float.
  inline float readBuf(float idx) const {
    const float c = (float)cap;
    idx -= c * floorf(idx / c);  // wrap into [0, cap)
    uint32_t i0 = (uint32_t)idx;
    if (i0 >= cap) i0 = 0;
    uint32_t i1 = i0 + 1;
    if (i1 >= cap) i1 = 0;
    const float fr = idx - floorf(idx);
    const float s0 = (float)buf[i0] * (1.0f / 32768.0f);
    const float s1 = (float)buf[i1] * (1.0f / 32768.0f);
    return s0 + (s1 - s0) * fr;
  }

  // One sample of the loop that starts at buffer index `start`, at the
  // present phase. L and X are the loop and seam lengths in samples.
  inline float readLoop(float start, float L, float X) const {
    // Ping-pong turns around instead of wrapping, so it needs no seam.
    if (mode == FREEZE_PINGPONG || phase >= X) return readBuf(start + phase);
    // Forward / half-speed: equal-power crossfade over the first X samples
    // after each wrap. The fading-out tail (start + L + phase) continues
    // seamlessly from where the previous cycle ended (start + L), so the loop
    // boundary never clicks.
    const float g = (phase / X) * (kPi * 0.5f);
    return freezeSinQ(g) * readBuf(start + phase) +
           freezeSinQ(kPi * 0.5f - g) * readBuf(start + L + phase);
  }

  // Advance one sample of `dt` seconds and return the wet/dry output.
  float process(float in, float dt) {
    // One NaN, infinite or huge sample would sit in inEnv for good and be
    // written to the buffer as an undefined int16.
    in = audioIn(in);
    if (!buf || cap < 8) return in;

    // --- parameter smoothing (one-pole ~20 Hz) -------------------------
    if (!primed) {
      loopLenS = loopLen;
      positionS = position;
      xfadeS = xfadeLen;
      wetS = wet;
      primed = true;
    }
    // clampNanHi: a NaN control would stay in its smoother for good and reach
    // the read index. The geometry below clamps the lengths to the buffer.
    const float pc = onePoleCoef(20.0f, dt);
    freezeSmooth(loopLenS, clampNanHi(loopLen, 0.0f, 1.0e4f), pc);
    freezeSmooth(positionS, clampNanHi(position, 0.0f, 1.0f), pc);
    freezeSmooth(xfadeS, clampNanHi(xfadeLen, 0.0f, kFreezeMaxXfadeSec), pc);
    freezeSmoothGain(wetS, clampNanHi(wet, 0.0f, 1.0f), pc);

    // --- input level (LED) ---------------------------------------------
    inEnv += (fabsf(in) - inEnv) * onePoleCoef(15.0f, dt);
    inEnv = freezeFlush(inEnv);

    // --- freeze edge tracking ------------------------------------------
    // Rising edge: snapshot the write head as the loop anchor (the newest
    // sample is anchor - 1) and stop the write head. Falling edge: resume
    // recording. The anchor stays put while live, so the loop that fades out
    // after a release keeps its pitch (a trailing anchor read it at double
    // speed, an octave up).
    if (freeze && !frozen) {
      frozen = true;
      anchor = (float)writeIdx;
      phase = 0.0f;
      dir = 1;
    } else if (!freeze && frozen && recaptureLeft == 0) {
      frozen = false;
    }

    // --- recapture: grab a fresh loop's worth without leaving freeze ----
    if (recaptureReq) {
      recaptureReq = false;
      if (frozen) {
        // Refresh the whole loop window, seam included (bounded to the
        // buffer). A grab of the loop length alone left the seam's X oldest
        // samples stale, and the loop jumped from old to new audio in its
        // middle on every pass.
        uint32_t grab =
            (uint32_t)(clampf((loopLenS + xfadeS) / dt, 0.0f, (float)cap)) + 2;
        if (grab > cap - 4) grab = cap - 4;
        recaptureLeft = grab;
      }
    }

    // --- record head ----------------------------------------------------
    const bool writing = !frozen || recaptureLeft > 0;
    if (writing) {
      buf[writeIdx] = (int16_t)(clampf(in, -1.0f, 1.0f) * 32767.0f);
      if (++writeIdx >= cap) writeIdx = 0;
      if (recaptureLeft > 0 && --recaptureLeft == 0) {
        // Re-anchor onto the fresh audio, and crossfade from the old loop so
        // the swap does not click (a hard swap stepped by up to 0.99 of full
        // scale).
        swapAnchor = anchor;
        swapMix = 1.0f;
        anchor = (float)writeIdx;
      }
    }

    // --- freeze enter/exit crossfade (~10 ms) ---------------------------
    freezeSmoothGain(freezeMix, frozen ? 1.0f : 0.0f, clampf(dt / kEnterSec, 0.0f, 1.0f));

    // --- loop geometry (all in whole buffer samples) -------------------
    // Whole samples, so Forward and Ping-pong read exact copies of the input.
    const float minLen = clampf(kFreezeMinLoopSec / dt, 2.0f, (float)(cap - 4));
    float L = floorf(clampf(loopLenS / dt, minLen, (float)(cap - 4)) + 0.5f);
    // Seam crossfade must fit inside the loop; leave headroom.
    const float X = floorf(clampf(xfadeS / dt, 1.0f, L * 0.5f) + 0.5f);
    // The window (loop + seam) must fit in the ring. At full length it did
    // not: its head wrapped onto the newest audio, and the loop stepped by up
    // to 1.4 on the -1..1 scale once per pass.
    if (L + X > (float)(cap - 2)) L = (float)(cap - 2) - X;
    // Window slides through whatever is left after the loop + seam guard, so the
    // look-ahead tail read (start + L + X) always stays inside the recorded ring
    // and never wraps onto stale audio. At position 0 the tail ends one
    // sample before the newest (anchor - 1), so a half-speed read between two
    // samples never reaches the slot at anchor, which holds the oldest.
    float span = (float)(cap - 2) - (L + X);
    if (span < 0.0f) span = 0.0f;
    const float start = anchor - 1.0f - (L + X) - floorf(positionS * span + 0.5f);

    // --- loop read ------------------------------------------------------
    float loopOut = readLoop(start, L, X);
    if (swapMix > 0.0f) {
      loopOut += (readLoop(start + (swapAnchor - anchor), L, X) - loopOut) * swapMix;
      swapMix -= dt / kEnterSec;
      if (swapMix < 0.0f) swapMix = 0.0f;
    }

    // --- advance the read position -------------------------------------
    // Half-speed steps by 0.5, so after an odd number of its samples the
    // phase sits halfway between two samples. Forward and Ping-pong drop that
    // half (one read moves back half a sample, no larger a step than the
    // audio's own); without this they read interpolated, dull audio again
    // until the next freeze.
    if (mode != FREEZE_HALFSPEED) phase = floorf(phase);
    if (mode == FREEZE_PINGPONG) {
      phase += (float)dir;
      if (phase >= L) { phase = L - (phase - L); dir = -1; }
      if (phase <= 0.0f) { phase = -phase; dir = 1; }
      phase = clampf(phase, 0.0f, L);
    } else {
      phase += (mode == FREEZE_HALFSPEED) ? 0.5f : 1.0f;
      if (phase >= L) phase -= L;
      if (phase >= L) phase = fmodf(phase, L);  // only after L shrank fast
    }

    // --- frozen vs. live blend -----------------------------------------
    const float effWet = clampf(wetS, 0.0f, 1.0f) * freezeMix;
    return in + (loopOut - in) * effWet;
  }
};

}  // namespace sc
