#pragma once

// Reverse Delay — chunked reverse-echo core (ambient swells / pre-echo trails).
//
// Used by:
//   - firmwares/hagiwo-mod2/mod2-reverse-delay/mod2-reverse-delay.ino
//   - rack-plugins/src/mod2-reverse-delay.cpp
//
// The write head runs forward into a caller-owned int16 circular buffer
// (sc::DelayLine); playback replays fixed-length "chunks" of that history
// *backwards*, so each repeat swells and pre-echoes. Reverse playback is done
// with a small pool of overlapping grains (normalised overlap-add): a fresh
// grain is launched every half-chunk, so there are always ~2 grains covering
// the output. Each grain fades in/out with a raised-cosine window (the fade-in
// length is the POT2-shift "swell" control), and the summed grains are divided
// by the summed windows — a weighted average that is click-free across chunk
// boundaries, gap-free during time changes (a grain captures its length at
// birth, so a moving knob only affects *new* grains), and always bounded by the
// loudest grain sample (so the output can never blow up). It does not keep
// the level steady. Two grains of noise do not add in phase: where they
// cross, steady noise dips by 3.2 dB, and over a whole hop it plays 1.3 dB
// (swell 1) to 2.6 dB (swell 0) below the input. A steady tone combs with
// the chunk time: the two grains in a crossfade read the input one chunk
// apart, so a tone whose frequency times the chunk is a whole number plus a
// half cancels where they cross. A 440 Hz sine in Reverse at 36,621 Hz
// (swell 0.35) plays 0.4 dB below the input with a 0.5 s chunk, but 5.8 dB
// below with a 0.50114 s chunk, and 24 dB below in the 2 ms where the
// grains cross.
//
// A grain reading reversed at speed s reads the delay line at
//   delay = age + phase          (age = samples lived, phase = s*age)
// which sweeps a recorded chunk from newest to oldest; a forward grain reads
//   delay = age + len - phase     (a plain constant-delay tap at s = 1)
// so "forward" grains are ordinary delay repeats — that is exactly the
// Alternating mode (rev, fwd, rev…) and the IN2 direction-flip pocket.
// A reversed grain launched at t0 plays the input sample from t0 - x at
// t0 + x: the newest sound comes back at once, the oldest one chunk later.
//
// Modes (BUTTON short-press on hardware):
//   REVERSE    — every grain reversed.
//   ALTERNATING— grains alternate reversed / forward each launch, and the
//                first Alternating grain after a reset is reversed. Grains
//                overlap by half, so each forward grain crossfades into a
//                reversed one. The order toggles only in Alternating: a
//                switch into Alternating from another mode starts where the
//                last Alternating grain left off.
//   OCTAVE     — reversed at 2x read speed = "shimmer-lite", up an octave
//                (exactly 1200 cents at every rate). A reversed read moves
//                away from the write head, so it never catches it.
//
// Feedback re-injects the (low-passed, soft-limited) reversed output into the
// write path; a repeat that has been reversed twice plays forward again, so
// even repeats come back forward-ish. Feedback is clamped to 0.95 and the
// write is soft-saturated, and DelayLine::write clamps to +/-1, so the
// buffer — and therefore the output — stays finite at any feedback setting.
// The soft saturation also shapes the dry input on its way into the buffer:
// a full-scale sample comes back at 0.78 (-2.2 dB).
// Measured at 36,621 Hz and feedback 0.95, after a 0.2 s burst of noise at
// half scale: in Reverse the tail falls 1.5 dB/s with a 0.5 s chunk and
// 2.6 dB/s with a 0.2 s chunk (a line fit from 2 to 8 s). In Octave with a
// 0.5 s chunk it falls 6.8 dB/s from 1 to 5.5 s, then about 1.8 dB/s (each
// pass moves it up an octave, into the loop low-pass). Octave mode has no
// anti-alias filter: at 36,621 Hz the raised partials fold back below
// Nyquist. At 96 kHz the same Octave tail falls at about the same rate from
// 1 to 5.5 s (6.7 dB/s) but plays 4.6 to 7.4 dB lower. The int16 buffer
// stops a tail near -90 dBFS: with a 0.2 s chunk, a full-scale click is
// silent after 16.4 s at the hardware rate (a half-scale click after
// 14.8 s).
//
// Pure C++: depends only on sc_math.h / sc_dsp.h (<math.h>/<stdint.h>). No
// Arduino.h, rack.hpp or Pico SDK; float only, no heap, no STL — compiles on
// AVR, RP2350 and the desktop.
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. Derived from
// firmwares/hagiwo-mod2/mod2-reverse-delay/mod2-reverse-delay.ino, an original
// maddie synths firmware by Madelyn Yeary, released under CC0 1.0.

#include "sc_dsp.h"
#include "sc_math.h"

namespace sc {

// Playback character (BUTTON short-press cycles these on hardware).
enum ReverseDelayMode : uint8_t {
  REVDLY_REVERSE = 0,      // all repeats reversed
  REVDLY_ALTERNATING = 1,  // reversed / forward / reversed…
  REVDLY_OCTAVE = 2,       // reversed at 2x = octave-up shimmer
  REVDLY_MODE_COUNT = 3
};

// Chunk-time span. POT1 sweeps 100 ms .. kReverseMaxChunkSec exponentially.
constexpr float kReverseMinChunkSec = 0.100f;
constexpr float kReverseMaxChunkSec = 2.000f;

// POT1 -> reverse chunk length in seconds (exponential taper).
inline float reverseChunkSec(float pot01) {
  return kReverseMinChunkSec *
         powf(kReverseMaxChunkSec / kReverseMinChunkSec, clampf(pot01, 0.0f, 1.0f));
}

// POT2 -> feedback amount: 0 .. 0.95 (clamped below unity; the write is
// soft-saturated so it thickens without ever running away).
constexpr float kReverseMaxFeedback = 0.95f;
inline float reverseFeedback(float pot01) {
  return kReverseMaxFeedback * clampf(pot01, 0.0f, 1.0f);
}

// The MOD2 hardware's audio rate (mod2::AUDIO_FS; a core cannot include
// Mod2Common). The feedback low-pass was tuned by ear at this rate.
constexpr float kReverseHardwareFs = 36621.0f;

// The feedback low-pass was onePoleCoef(4000 Hz, dt): 2 pi 4000 dt, a
// coefficient of 0.686 at the hardware rate, which is a true cutoff of
// 6,757 Hz. That cutoff moved with the rate (4 kHz at 96 kHz), so a tail
// was darker and shorter in Rack and on the web than on the hardware. The
// core keeps the hardware's coefficient at 36,621 Hz, and so its 6,757 Hz
// cutoff at every rate.
constexpr float kReverseFbLpNominalHz = 4000.0f;

// Clock-synced ratios: with a clock on IN1, POT1 picks a musical division /
// multiple of the measured period instead of an absolute chunk time.
constexpr float kReverseClockRatios[8] = {
    0.25f, 1.0f / 3.0f, 0.5f, 2.0f / 3.0f, 0.75f, 1.0f, 1.5f, 2.0f};

inline float reverseClockRatio(float pot01) {
  int idx = (int)(clampf(pot01, 0.0f, 1.0f) * 7.999f);
  return kReverseClockRatios[idx];
}

// Grain amplitude window over its life `u` in 0..1. `swell` (0..1) stretches the
// raised-cosine fade-in from a short de-click ramp (hard, percussive) to almost
// the whole grain (a long ambient swell); the tail always keeps a short
// raised-cosine release so a grain never ends on a step.
inline float reverseGrainWindow(float u, float swell) {
  u = clampf(u, 0.0f, 1.0f);
  const float rel = 0.12f;  // fixed release fraction (de-click tail)
  const float atk = 0.10f + (0.85f - 0.10f) * clampf(swell, 0.0f, 1.0f);
  if (u < atk) return 0.5f * (1.0f - cosf(kPi * (u / atk)));
  if (u > 1.0f - rel) return 0.5f * (1.0f - cosf(kPi * ((1.0f - u) / rel)));
  return 1.0f;
}

struct ReverseDelayCore {
  // Parameters (write directly; see the mappers above).
  float chunkSec = 0.5f;             // target reverse-chunk length
  float feedback = 0.4f;             // 0 .. 0.95
  float wet = 0.5f;                  // 0 dry .. 1 fully wet
  float swell = 0.35f;               // grain fade-in amount (POT2 shift)
  uint8_t mode = REVDLY_REVERSE;     // ReverseDelayMode
  bool flip = false;                 // IN2: momentary forward ("normal") pockets

  static constexpr int kMaxGrains = 4;

  struct Grain {
    bool active = false;
    float age = 0.0f;      // samples lived (advances by 1)
    float phase = 0.0f;    // read position within the chunk (advances by speed)
    float len = 4410.0f;   // chunk length in samples (captured at launch)
    float speed = 1.0f;    // 1 = normal, 2 = octave-up
    bool reversed = true;  // false = forward (plain delay) grain
  };

  // State.
  DelayLine line;
  Grain grains[kMaxGrains];
  float chunkSecS = 0.5f;   // smoothed chunk length (no zipper on time)
  float feedbackS = 0.4f;   // smoothed feedback
  float wetS = 0.5f;        // smoothed mix
  float swellS = 0.35f;     // smoothed swell
  float hopTimer = 0.0f;    // samples until the next grain launch
  float fbLp = 0.0f;        // low-passed feedback signal
  float fbLpCoef = 0.0f;    // feedback low-pass coefficient (cached)
  float fbLpCoefDt = 0.0f;  // dt that fbLpCoef was made for
  float ledSweep = 0.0f;    // progress of the newest grain (LED ramp)
  bool altToggle = true;    // alternating mode: next grain reversed?
  bool primed = false;      // first process() snaps the smoothing

  // `buf`/`n`: caller-owned arena; reversed playback reaches ~2x the chunk
  // length behind the write head, so usable chunk time is ~n/2 samples.
  void init(int16_t* buf, uint32_t n) {
    line.init(buf, n);
    reset();
  }

  void reset() {
    line.clear();
    for (int i = 0; i < kMaxGrains; i++) grains[i] = Grain();
    hopTimer = 0.0f;
    fbLp = 0.0f;
    ledSweep = 0.0f;
    // The first Alternating grain is reversed. In Alternating the core used
    // to start a forward and a reversed grain together on the first sample;
    // with one grain there, this keeps every later grain as it was. That
    // holds only when the mode is Alternating at the first launch: after a
    // reset in another mode, the old core's first Alternating grain was
    // forward, and now it is reversed.
    altToggle = true;
    primed = false;  // smoothing snaps + a grain launches on the next process()
  }

  // One-pole smoothing toward `target`. Within 2e-4 of its target a
  // smoother snaps to it. Without the snap it never gets there: toward 0
  // (feedback or mix at 0) it stopped at a subnormal value near 2e-43, and
  // toward a target near 1 its float step rounds to 0 first, so it stalled
  // short by up to 1.7e-5 at 36,621 Hz and 9.1e-5 at 192 kHz. For the chunk
  // time that was 0.6 samples at the hardware rate and 17 samples at
  // 192 kHz, so a clocked chunk missed the clock period. The snap moves a
  // mix by at most 2e-4 (-74 dB), and the chunk time by at most 0.2 ms,
  // which changes only the grains that start after it.
  static inline void smoothTo(float& s, float target, float pc) {
    s += (target - s) * pc;
    if (fabsf(target - s) < 2e-4f) s = target;
  }

  // Brightness for the panel LED: the progress of the newest grain. A new
  // grain starts every half grain, so the LED ramps from 0 to 0.5 and then
  // falls, twice per chunk.
  float ledLevel() const { return ledSweep; }

  // Longest chunk (samples) that keeps reversed reads inside the buffer.
  float maxChunkSamples() const {
    return line.len > 8 ? (float)line.len * 0.5f - 2.0f : 1.0f;
  }

  void launchGrain(float dt) {
    float len = clampf(chunkSecS / dt, 4.0f, maxChunkSamples());
    bool reversed;
    float speed;
    if (flip) {
      reversed = false;  // IN2 forward pocket = plain delay repeat
      speed = 1.0f;
    } else if (mode == REVDLY_OCTAVE) {
      reversed = true;
      speed = 2.0f;
    } else if (mode == REVDLY_ALTERNATING) {
      reversed = altToggle;
      altToggle = !altToggle;
      speed = 1.0f;
    } else {
      reversed = true;
      speed = 1.0f;
    }

    // Reuse a free slot, else steal the oldest grain (it is nearly faded out).
    int slot = 0;
    float oldest = -1.0f;
    for (int i = 0; i < kMaxGrains; i++) {
      if (!grains[i].active) { slot = i; oldest = -1.0f; break; }
      if (grains[i].age > oldest) { oldest = grains[i].age; slot = i; }
    }
    Grain& g = grains[slot];
    g.active = true;
    g.age = 0.0f;
    g.phase = 0.0f;
    g.len = len;
    g.speed = speed;
    g.reversed = reversed;
  }

  // Advance one sample of `dt` seconds and return the wet/dry output.
  float process(float in, float dt) {
    // A NaN or an infinity has no int16 value for the line, and with
    // feedback it would circulate.
    in = audioIn(in);

    // clampNanHi: a NaN control must not reach a smoother, where it would
    // stay for good (a NaN mix silenced the output, a NaN chunk time stopped
    // the grains). A NaN becomes the top of its range.
    const float chunkT = clampNanHi(chunkSec, kReverseMinChunkSec, kReverseMaxChunkSec);
    const float feedbackT = clampNanHi(feedback, 0.0f, kReverseMaxFeedback);
    const float wetT = clampNanHi(wet, 0.0f, 1.0f);
    const float swellT = clampNanHi(swell, 0.0f, 1.0f);

    // The first grain launches below, when hopTimer runs out. This block
    // used to launch one too, so two identical grains started together.
    if (!primed) {
      chunkSecS = chunkT;
      feedbackS = feedbackT;
      wetS = wetT;
      swellS = swellT;
      primed = true;
    }

    // One-pole parameter smoothing (~20 Hz) — no zipper on any control.
    const float pc = onePoleCoef(20.0f, dt);
    smoothTo(chunkSecS, chunkT, pc);
    smoothTo(feedbackS, feedbackT, pc);
    smoothTo(wetS, wetT, pc);
    smoothTo(swellS, swellT, pc);

    // Write the input plus the (soft-limited) reversed feedback. DelayLine
    // clamps to +/-1, so the buffer is always finite.
    line.write(softSat(in + feedbackS * fbLp));

    // Launch a fresh grain every half-grain-life so ~2 grains always overlap.
    hopTimer -= 1.0f;
    if (hopTimer <= 0.0f) {
      launchGrain(dt);
      // grain real lifetime = len / speed; hop = half of it (50% overlap).
      float lenNow = clampf(chunkSecS / dt, 4.0f, maxChunkSamples());
      float speedNow = (mode == REVDLY_OCTAVE && !flip) ? 2.0f : 1.0f;
      hopTimer = 0.5f * (lenNow / speedNow);
      if (hopTimer < 1.0f) hopTimer = 1.0f;
    }

    // Normalised overlap-add of the active grains.
    float num = 0.0f;
    float den = 1e-4f;
    float newestAge = 1e30f;
    for (int i = 0; i < kMaxGrains; i++) {
      Grain& g = grains[i];
      if (!g.active) continue;
      const float u = g.phase / g.len;
      if (u >= 1.0f) { g.active = false; continue; }
      const float w = reverseGrainWindow(u, swellS);
      const float delay = g.reversed ? (g.age + g.phase)
                                     : (g.age + g.len - g.phase);
      const float s = line.read(delay);
      num += s * w;
      den += w;
      if (g.age < newestAge) { newestAge = g.age; ledSweep = u; }
      g.age += 1.0f;
      g.phase += g.speed;
    }
    const float rev = num / den;

    // Low-pass the feedback path (darker, controlled recirculation), at the
    // hardware's cutoff at every rate (see kReverseFbLpNominalHz). logf()
    // and expf() run only when the rate changes.
    if (dt != fbLpCoefDt) {
      const float aHw = kTwoPi * kReverseFbLpNominalHz / kReverseHardwareFs;
      const float cutoffHz = -logf(1.0f - aHw) * kReverseHardwareFs / kTwoPi;
      fbLpCoef = 1.0f - expf(-kTwoPi * cutoffHz * dt);
      fbLpCoefDt = dt;
    }
    fbLp += (rev - fbLp) * fbLpCoef;
    // In silence the state would decay into the subnormal range (1.4e-45 at
    // 96 kHz) and stay there. The error is below 1e-9.
    if (fabsf(fbLp) < 1e-9f) fbLp = 0.0f;

    return in + (rev - in) * wetS;
  }
};

}  // namespace sc
