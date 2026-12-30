#pragma once

// Stutter — clock-aware beat-repeat / glitch core.
//
// Used by:
//   - firmwares/hagiwo-mod2/mod2-stutter/mod2-stutter.ino
//   - rack-plugins/src/mod2-stutter.cpp
//
// Always-recording circular buffer (sc::DelayLine over a caller-provided int16
// arena). While idle the effect passes the dry input through and keeps the
// buffer fresh. When the stutter gate engages it LOCKS the last `sliceSec`
// seconds of audio and machine-guns that slice in musical divisions — the
// classic beat-repeat performance effect. Four flavours (BUTTON short-press
// cycles them on hardware):
//   STRAIGHT   — clean repeats of the locked slice.
//   DECAY      — each repeat is quieter (gain x decayFactor).
//   PITCH_UP   — each repeat reads faster (rate x k>1): the classic riser.
//   PITCH_DOWN — each repeat reads slower (rate x k<1): the faller.
// A per-division probability (POT2 shift layer on hardware) rolls at each
// division while engaged: when it fails, that division passes the live input
// (and the buffer keeps recording) — instant IDM. The LED flashes per repeat.
//
// Anti-click: the slice is read through a short raised-cosine grain window.
// The window fades the read in from silence at the start of each repeat and
// out to silence at the end of the slice or of the division, whichever comes
// first. So each seam is a short gap, not a crossfade. With steady noise at
// 36,621 Hz, in 0.5 ms RMS windows, the level is below -3 dB for 3.7 ms and
// below -20 dB for 1.2 ms of each seam; the bottom reads -30 dB in 1 ms
// windows and -42 dB in 0.5 ms windows. Engaging and releasing also
// crossfade dry<->wet through a one-pole with a time constant of kEngageSec.
// On a release in mid-slice, the slice plays on under that fade-out (up to
// the end of the slice or of the division) while the buffer records again.
// At a division that probability skips, the window has already taken the
// repeat to silence, and the dry input fades in from there. The next
// capture grabs current audio (the "resume live at current time"
// behaviour — the documented default for the README's open question,
// dropout-free).
//
// Known limit, not fixed: a gate that drops and comes back within about
// 8 ms still clicks. The new capture starts while the old slice is still
// fading out. With a 0.8 peak sine at 100 Hz the step is 0.75 for a 0.2 ms
// drop, 0.48 for 2 ms, 0.17 for 6 ms and 0.08 for 8 ms (the old core: 0.81
// for a drop of any length).
//
// Timing: the division clock counts samples, so the repeats keep the grid
// for good (a seconds timer in float drifted 7.4 to 7.8 ms a minute at
// 36,621 Hz). Each repeat is the captured slice sample for sample: the slice
// length is a whole number of samples, so a straight repeat reads no
// interpolated samples. The grid starts at the gate's rising edge, not at a
// clock tick, and the first repeat plays the audio that came just before
// that edge.
//
// Pure C++: depends only on sc_math.h / sc_dsp.h (<math.h>/<stdint.h>). No
// Arduino.h, rack.hpp or Pico SDK; float only, no heap, no STL — compiles on
// AVR, RP2350 and the desktop. Sample-rate independent: process(in, dt)
// advances the engine by the caller-supplied dt (seconds).
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. Derived from firmwares/hagiwo-mod2/mod2-stutter/mod2-stutter.ino, an
// original maddie synths firmware by Madelyn Yeary, released under CC0 1.0.

#include "sc_dsp.h"
#include "sc_math.h"

namespace sc {

// Repeat flavour (BUTTON short-press cycles these on hardware).
enum StutterMode : uint8_t {
  STUTTER_STRAIGHT = 0,    // clean machine-gun repeats
  STUTTER_DECAY = 1,       // each repeat quieter
  STUTTER_PITCH_UP = 2,    // each repeat faster — riser
  STUTTER_PITCH_DOWN = 3,  // each repeat slower — faller
  STUTTER_MODE_COUNT = 4
};

// POT1 (unclocked) -> free repeat length in seconds: exponential 20 ms .. 1 s.
inline float stutterFreeSec(float pot01) {
  return 0.020f * powf(50.0f, clampf(pot01, 0.0f, 1.0f));  // 0.02 .. 1.0 s
}

// POT1 (clocked) -> musical division as a ratio of the measured clock period.
// With a quarter-note clock these span a 1/32 note (0.125 beat) up to a bar
// (4 beats). The platform multiplies the measured period by this ratio.
constexpr float kStutterClockRatios[8] = {
    0.125f, 0.25f, 1.0f / 3.0f, 0.5f, 2.0f / 3.0f, 1.0f, 2.0f, 4.0f};

inline float stutterClockRatio(float pot01) {
  int idx = (int)(clampf(pot01, 0.0f, 1.0f) * 7.999f);
  return kStutterClockRatios[idx];
}

// POT2 -> per-repeat gain multiplier for DECAY (1.0 = no decay .. 0.5 = -6 dB
// per repeat at full travel; the README's "gain x 0.8" sits around pot 0.4).
inline float stutterDecayFactor(float amount01) {
  return lerpf(1.0f, 0.5f, clampf(amount01, 0.0f, 1.0f));
}

// POT2 -> per-repeat pitch step for the ramp flavours (rate x (1 +/- step)).
// Full travel ~ +/-12% per repeat; the README's k ~ 1.06 / 0.94 is pot ~ 0.5.
inline float stutterPitchStep(float amount01) {
  return 0.12f * clampf(amount01, 0.0f, 1.0f);
}

// Longest slice the effect can lock; also sizes the always-recording buffer.
// 1.3 s holds a half note down to 93 BPM, but a full bar in 4/4 only from
// 185 BPM up (a bar lasts 2 s at 120 BPM and 4 s at 60 BPM). The platforms
// clamp a longer division to 1.3 s, and those repeats then leave the grid.
constexpr float kStutterBufferSec = 1.3f;

inline uint32_t stutterArenaSamples(float fsHz) {
  return (uint32_t)(kStutterBufferSec * fsHz) + 16;
}

struct StutterCore {
  // Parameters (write directly; see the mappers above).
  float sliceSec = 0.125f;              // repeat length target (seconds)
  float amount = 0.4f;                  // POT2 behaviour amount (0..1)
  float wet = 1.0f;                     // 0 dry .. 1 fully wet
  float probability = 1.0f;             // per-division trigger chance (1 = always)
  uint8_t mode = STUTTER_STRAIGHT;      // StutterMode
  bool engaged = false;                 // stutter gate/latch (platform-combined)

  // Anti-click timings.
  static constexpr float kSeamSec = 0.003f;    // grain-window edge (loop seam)
  static constexpr float kEngageSec = 0.004f;  // dry<->wet engage crossfade

  // State.
  DelayLine line;
  float sliceSecS = 0.125f;   // smoothed slice length (no zipper)
  float amountS = 0.4f;       // smoothed behaviour amount
  float wetS = 1.0f;          // smoothed wet/dry
  float divCount = 0.0f;      // samples into the current division (counts
                              // by 1.0, exact in float, so it cannot drift)
  float phase = 0.0f;         // slice read position (samples)
  float sliceLen = 1.0f;      // locked slice length (whole samples)
  float written = 0.0f;       // samples recorded since the slice froze (the
                              // fade-out after a release reads past them)
  bool sliceDone = false;     // the fade-out reached the slice's end (or a
                              // skipped division's start): read silence
  float rate = 1.0f;          // playback rate (pitch ramp)
  float gain = 1.0f;          // per-repeat decay gain
  float engEnv = 0.0f;        // 0 dry .. 1 stutter (engage crossfade)
  float ledEnv = 0.0f;        // LED flash envelope (per repeat)
  int repeatIndex = 0;        // repeats since capture
  bool repeatActive = false;  // probability roll for the current division
  bool wasEngaged = false;    // engage edge detect
  uint32_t rng = 0x51557321u; // deterministic PRNG (portable, seedable)

  // `buf`/`n`: caller-owned arena (stutterArenaSamples() long).
  void init(int16_t* buf, uint32_t n) {
    line.init(buf, n);
    reset();
  }

  void reset() {
    line.clear();
    sliceSecS = sliceSec;
    amountS = amount;
    wetS = wet;
    divCount = 0.0f;
    phase = 0.0f;
    sliceLen = 1.0f;
    written = 0.0f;
    sliceDone = false;
    rate = 1.0f;
    gain = 1.0f;
    engEnv = 0.0f;
    ledEnv = 0.0f;
    repeatIndex = 0;
    repeatActive = false;
    wasEngaged = false;
    rng = 0x51557321u;
  }

  // 0..1 brightness for the panel LED — flashes on each repeat.
  float ledLevel() const { return ledEnv; }

  // One 0..1 probability roll (portable, platform-identical sequence).
  float roll01() {
    return (float)(xorshift32(rng) >> 8) * (1.0f / 16777216.0f);
  }

  // Read the locked slice at fractional position `pos` (0 = oldest sample of
  // the slice, sliceLen = newest). The buffer write is frozen while a repeat
  // plays, so the slice stays addressable relative to line.writeIdx. During
  // the fade-out after a release the buffer records again; `written` counts
  // those samples, so the read still finds the slice.
  float readSlice(float pos) const {
    const float delay = sliceLen - pos + written;  // pos 0 -> oldest
    return line.read(clampf(delay, 1.0f, (float)(line.len - 2)));
  }

  // Lock the last sliceLen samples as the repeat slice and reset ramp state.
  // The length is rounded to whole samples: a fractional length made every
  // straight repeat an interpolated (low-passed) copy of the slice.
  void capture(float dt) {
    sliceLen = floorf(clampf(sliceSecS / dt, 8.0f, (float)(line.len - 2)) + 0.5f);
    written = 0.0f;
    sliceDone = false;
    phase = 0.0f;
    rate = 1.0f;
    gain = 1.0f;
    repeatIndex = 0;
  }

  // Apply the per-repeat flavour modification at a division boundary. Each
  // flavour also sets back the rate or the gain that it does not use. Else
  // a flavour change with the gate held kept the old ramp until the next
  // capture: Straight after eight full Decay repeats stayed at -26 dB. The
  // window is closed at the boundary, so the change does not click.
  void advanceFlavour() {
    repeatIndex++;
    switch (mode) {
      case STUTTER_DECAY:
        gain = clampf(gain * stutterDecayFactor(amountS), 0.05f, 1.0f);
        rate = 1.0f;  // a pitch ramp from an earlier flavour ends here
        break;
      case STUTTER_PITCH_UP:
        rate = clampf(rate * (1.0f + stutterPitchStep(amountS)), 0.25f, 4.0f);
        gain = 1.0f;  // a decay from an earlier flavour ends here
        break;
      case STUTTER_PITCH_DOWN:
        rate = clampf(rate * (1.0f - stutterPitchStep(amountS)), 0.25f, 4.0f);
        gain = 1.0f;
        break;
      default:  // STUTTER_STRAIGHT: clean repeats (amount unused here)
        rate = 1.0f;
        gain = 1.0f;
        break;
    }
  }

  // Advance one sample of `dt` seconds and return the wet/dry output.
  float process(float in, float dt) {
    // A NaN, infinite or huge sample becomes silence. Written to the buffer
    // it would come back as a full-scale click in every repeat.
    in = audioIn(in);

    // --- one-pole smooth every user parameter (no zipper) ----------------
    // clampNanHi keeps a NaN parameter out of the smoothers, the slice
    // length and the read index. A smoother snaps to its target within
    // 1e-4. In float a one-pole stops short of its target: the step
    // (target - x) * sm rounds to nothing while the gap is still up to
    // 6e-5 at 192 kHz. A slice length that stops 15 us short (48 kHz)
    // made each division 0.7 samples short of the clock, and a target of
    // 0 (mix or amount fully left) decayed into subnormal numbers.
    const float sliceT = clampNanHi(sliceSec, 0.0f, kStutterBufferSec);
    const float amountT = clampNanHi(amount, 0.0f, 1.0f);
    const float wetT = clampNanHi(wet, 0.0f, 1.0f);
    const float prob = clampNanHi(probability, 0.0f, 1.0f);
    const float sm = onePoleCoef(30.0f, dt);
    sliceSecS += (sliceT - sliceSecS) * sm;
    amountS += (amountT - amountS) * sm;
    wetS += (wetT - wetS) * sm;
    if (fabsf(sliceT - sliceSecS) < 1e-4f) sliceSecS = sliceT;
    if (fabsf(amountT - amountS) < 1e-4f) amountS = amountT;
    if (fabsf(wetT - wetS) < 1e-4f) wetS = wetT;

    // Division length in samples (capture() uses the same 8-sample floor).
    const float divLen = fmaxf(sliceSecS / dt, 8.0f);

    // --- engage edge: force an immediate division so capture happens now.
    // Engage is deliberately immediate (not deferred to the next clock-grid
    // boundary): lowest latency for gate mashing. divCount restarts the
    // division clock from this instant, so repeats stay on an internal grid
    // anchored at the engage point.
    if (engaged && !wasEngaged) {
      divCount = divLen;     // trip the boundary on this sample
      repeatActive = false;  // boundary logic decides via the probability roll
    }
    if (!engaged) {
      repeatActive = false;
      // After a release the division clock runs on until the fade-out
      // ends, so the window still closes at the division end (below).
      if (engEnv <= 0.0f) divCount = 0.0f;
    }
    wasEngaged = engaged;

    // --- division boundary: reroll probability, (re)capture, advance ramp.
    if (engaged && divCount >= divLen) {
      divCount -= divLen;  // keep the fraction, so the grid holds on average
      if (divCount >= divLen) divCount = 0.0f;  // the length shrank a lot
      const bool wasPlaying = repeatActive;
      repeatActive = (prob >= 0.999f) || (roll01() < prob);
      if (repeatActive) {
        if (!wasPlaying)
          capture(dt);        // fresh grab: lock current audio
        else
          advanceFlavour();   // continuing: decay / pitch ramp this repeat
        phase = 0.0f;         // restart the slice on the grid
        ledEnv = 1.0f;        // flash the LED for this repeat
      } else if (wasPlaying) {
        // The grain window has just taken the repeat to silence. The dry
        // input fades in from there; the slice must not start again under
        // it. (The old core switched to the dry input in one sample: a
        // step of the input's full level at each skipped division.)
        sliceDone = true;
      }
    }
    const bool playing = engaged && repeatActive;

    // --- read the slice: while it plays, and under the fade-out after it.
    float wetVoice = in;
    if (playing || engEnv > 0.0f) {
      if (phase >= sliceLen) {
        phase -= sliceLen;  // intra-division wrap (pitch up)
        // A fade-out that reaches the slice's end stops there: the window
        // is at 0, and a restart would bring the slice back for ~20 ms.
        if (!playing) sliceDone = true;
      }

      // Short raised-cosine grain window: the read fades in from silence at
      // the slice start and out to silence at the slice end or at the end
      // of the division, whichever is nearer. A pitch ramp reaches the
      // division end in mid-slice; without the division term the restart
      // there stepped the output by 0.8 (a 0.8 peak sine). The division
      // term stays during the fade-out after a release: a release in the
      // last 3 ms of a division otherwise opened the window again in
      // mid-slice, a step of 0.71 to 0.72 in the pitch flavours.
      const float edge = clampf(kSeamSec / dt, 1.0f, sliceLen * 0.5f);
      const float divEdge = clampf(kSeamSec / dt, 1.0f, divLen * 0.5f);
      const float mu = fminf(fminf(phase, sliceLen - phase) / edge, (divLen - divCount) / divEdge);
      const float win = mu < 1.0f ? raisedCosine(fmaxf(mu, 0.0f)) : 1.0f;

      const float s = sliceDone ? 0.0f : readSlice(phase) * gain * win;
      wetVoice = lerpf(in, s, wetS);
      phase += rate;
    }

    // --- record while no repeat plays (frozen while one does, so the
    // locked slice stays intact).
    if (!playing) {
      line.write(in);
      if (engEnv > 0.0f) written += 1.0f;  // the fade-out still reads the slice
    }
    if (engaged || engEnv > 0.0f) divCount += 1.0f;

    // --- dry<->wet engage crossfade. It snaps to its target within 1e-4
    // (-80 dB), so the fade-out after a release ends after about 37 ms and a
    // held repeat is an exact copy of the slice.
    const float engStep = clampf(dt / kEngageSec, 0.0f, 1.0f);
    const float engTarget = playing ? 1.0f : 0.0f;
    engEnv += (engTarget - engEnv) * engStep;
    if (fabsf(engTarget - engEnv) < 1e-4f) engEnv = engTarget;

    // --- LED flash decay -------------------------------------------------
    ledEnv -= ledEnv * clampf(dt / 0.06f, 0.0f, 1.0f);
    if (ledEnv < 1e-15f) ledEnv = 0.0f;

    return lerpf(in, wetVoice, engEnv);
  }
};

}  // namespace sc
