#pragma once

// Karplus — dedicated Karplus-Strong plucked-string voice / audio processor.
//
// Used by:
//   - firmwares/hagiwo-mod2/mod2-karplus/mod2-karplus.ino
//   - rack-plugins/src/mod2-karplus.cpp
//
// A single tuned feedback delay line (the "string") is excited either by an
// internal shaped noise burst (a pluck) or by external audio on the CV jack
// (a continuous "bow"). It is the Karplus mode of FluxCore promoted to a
// dedicated engine, upgraded with fractional-delay tuning (Flux's integer
// period drifts sharp up high), a colourable exciter, an in-loop damping
// filter, a DC blocker and an energy limiter. Three modes:
//   PLUCK — triggered plucks ring and decay naturally (feedback < 1).
//   BOW   — the external input is summed continuously into the loop at high
//           gain, so the string is driven/scraped and "sings" as long as
//           audio is patched (feed it noise or a pad and it hums a pitch).
//   DRONE — the feedback is 0.99994 at every damping setting, so only the
//           damping low-pass shortens the ring. The string does not sustain
//           on its own: the filters in the loop take more than
//           1 - 0.99994 from each pass at most notes, and the int16 line
//           ends the rest (see below). A 220 Hz pluck stops after 9.0 s in
//           Drone and 7.7 s in Pluck with no damping, and after 0.54 s and
//           0.40 s with full damping (36,621 Hz, color 50 %). Patched audio
//           keeps the string going, as in Pluck.
//
// The energy limiter acts above an average level of 0.7. A 5 V saw into Bow
// reaches 0.59, so in practice the soft clip on the write bounds the loop.
// That soft clip is not transparent: at a level of 0.3 it takes 2.6 %
// from each pass, far more than the feedback does, so a loud string decays
// faster at first.
//
// Control model (matches the firmware):
//   pitchHz  — fundamental, semitone-quantized over 4 octaves (karplusPitchHz)
//   damping  — 0 bright / long sustain .. 1 dark / short (loop LP + feedback)
//   colour   — excitation brightness, 0 dark noise burst .. 1 bright
//   wet      — 0 = the raw excitation signal (dry), 1 = the string (wet)
//   dampGate — palm-mute: chokes the loop while true (IN2)
// pluck() fires the internal exciter (IN1 trigger / button long-press); a
// retrigger adds a fresh burst *into* the still-ringing line rather than
// clearing it, so fast replucks never click.
//
// The delay memory is a caller-provided int16 arena over sc::DelayLine —
// static SRAM in firmware, a std::vector sized per engine rate in Rack. Size
// it with karplusArenaSamples(). The int16 storage also ends the ring at
// exactly zero (denormal-safe), but well above one LSB: DelayLine::write()
// truncates toward zero, so each pass loses up to one LSB, and a quiet tail
// stops early. With no damping at 36,621 Hz, the last 100 ms before the
// stop peak at 6 LSB (-75 dBFS) for A1, 16 LSB (-66 dBFS) for A3 and 69
// LSB (-54 dBFS) for A5. Rounding instead of truncation would let a quiet
// loop cycle for good. The truncation also ends the notes whose loop gain
// is a little above 1: with no damping, the DC blocker's gain of 1.001
// above its corner beats the feedback of 0.9997 when the line's linear
// interpolation takes almost nothing. That is the hardware's sound (the
// first firmware had 3 such notes at 36,621 Hz, this one has 1). At
// 96 kHz the interpolation takes less, 15 notes have a loop gain above 1,
// and the longest ring (a low note in Drone with no damping) stops after
// 55 s, against 39 s at 36,621 Hz.
//
// Tuning: the loop is the line plus the phase delay of every filter in it.
// The damping low-pass delays the loop and the DC blocker advances it, so
// the line is the period less the low-pass delay plus the DC blocker's
// lead, both at the fundamental. Without that, A1 rang 55 cents sharp (the
// DC blocker's lead) and A5 with full damping 223 cents flat (the low-pass
// delay) at 36,621 Hz. Now the loop's pole is within 0.07 cents of the note
// at every pitch and damping where the note rings for more than 200 ms,
// at 36,621 Hz to 96 kHz. The spectral peak of a pluck agrees within 1
// cent up to 48 kHz; at 96 kHz the int16 truncation moves a low, heavily
// damped note by up to 2 cents (0.08 cents with a float line).
//
// Sound: the hardware's sound is the reference. The low-pass coefficients
// are the first firmware's at 36,621 Hz (CombCore::hwOnePoleCoef()), and the
// DC blocker keeps the hardware's corner and gain, so the hardware sounds as
// it did before the tuning fix. At another rate each filter has the
// hardware's response in hertz. With a float line the fundamental's decay
// then agrees within 1 % from 36,621 Hz to 96 kHz in Pluck at 50 % and
// full damping (A1 and A3). Two things still move with the rate. The
// line's linear interpolation damps the high notes less at a higher rate:
// with no damping, the fundamental of A5 rings for 2.1 s (T60) at
// 36,621 Hz and 5.6 s at 96 kHz. And the pluck is one noise value per
// sample, so it is quieter at a higher rate, and the int16 truncation ends
// a quiet ring sooner: at 50 % damping, A1 reaches -40 dB after 5.3 s at 36,621 Hz and
// 4.6 s at 96 kHz. The first firmware's fixed DC blocker coefficient made
// the fundamental of A1 with no damping ring for 6.0 s (T60) at 36,621 Hz
// and 2.0 s at 96 kHz; now 5.9 s and 5.5 s.
//
// Pure C++: depends only on CombCore.h, sc_math.h and sc_dsp.h
// (<math.h>/<stdint.h>). No Arduino.h, rack.hpp or Pico SDK; float only, no
// heap, no STL — compiles on AVR, RP2350 and the desktop.
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. Derived from firmwares/hagiwo-mod2/mod2-karplus/mod2-karplus.ino, an
// original maddie synths firmware by Madelyn Yeary, released under CC0 1.0.

#include "CombCore.h"  // CombCore::dampDelay(): phase delay of a one-pole low-pass
#include "sc_dsp.h"
#include "sc_math.h"

namespace sc {

// Voicing (BUTTON short-press cycles these on hardware).
enum KarplusMode : uint8_t {
  KARPLUS_PLUCK = 0,   // triggered plucks decay naturally
  KARPLUS_BOW = 1,     // continuous external-audio drive
  KARPLUS_DRONE = 2,   // near-unity feedback, long ring (not self-sustaining)
  KARPLUS_MODE_COUNT = 3
};

// Pitch floor: A1. POT1 quantizes to semitones over 4 octaves (A1..A5) — it's
// a melodic module, same range/quantization as ResonatorCore.
constexpr float kKarplusBaseHz = 55.0f;

inline float karplusPitchHz(float pot01) {
  const float semis = floorf(clampf(pot01, 0.0f, 1.0f) * 48.0f + 0.5f);
  return kKarplusBaseHz * powf(2.0f, semis * (1.0f / 12.0f));
}

// The DC blocker's corner. The firmware's alpha of 0.998 at 36,621 Hz is
// this corner; set in hertz, it stays at that corner at any rate.
constexpr float kKarplusDcHz = 11.66f;

// Steps for the cached coefficients and the tuning correction: each one is
// made again only when its smoothed control has moved more than its step
// since the last time, or has reached its target. One ADC count of pot noise
// keeps a smoother moving, and without a step the logf(), the expf() and the
// two dampDelay() calls ran on every sample. The steps keep the tuning error
// from a stale value below 0.1 cents: a damping step moves it by at most
// 0.072 cents and a pitch step by at most 0.012 cents (measured, A1 to A5,
// every damping, 36,621 Hz to 96 kHz). The color changes only the burst, not
// the tuning; its step is 12 Hz of the burst's cutoff.
constexpr float kKarplusDampStep = 5e-5f;    // of the 0..1 damping travel
constexpr float kKarplusPitchStep = 1e-4f;   // relative to the pitch
constexpr float kKarplusColourStep = 1e-3f;  // of the 0..1 color travel

// Arena size for `fsHz`: one full period at the lowest pitch, plus 1 ms for
// the DC blocker's phase lead at that pitch (the tuning lengthens the line
// by it: 0.61 ms at A1), plus guard samples for the fractional read.
// ~1.4 KB at 36.6 kHz (well under the 2 KB per-string budget).
constexpr uint32_t karplusArenaSamples(float fsHz) {
  return (uint32_t)(fsHz * (1.0f / kKarplusBaseHz + 0.001f)) + 8;
}

struct KarplusCore {
  // Parameters (write directly; smoothed internally — no zipper).
  float pitchHz = 220.0f;          // fundamental (semitone-quantized)
  float damping = 0.5f;            // 0 bright/long .. 1 dark/short
  float colour = 0.5f;             // excitation brightness (0 dark .. 1 bright)
  float wet = 1.0f;                // 0 dry (excitation) .. 1 wet (string)
  uint8_t mode = KARPLUS_PLUCK;    // KarplusMode
  bool dampGate = false;           // palm-mute the loop while true

  // State.
  DelayLine line;                  // the string
  float loopLp = 0.0f;             // in-loop damping (brightness) filter state
  DcBlocker dc;                    // in-loop DC blocker -> decays to true zero
  float exciteEnv = 0.0f;          // pluck burst envelope
  float exciteLp = 0.0f;           // burst colour filter state
  uint32_t rng = 0x4B504C31u;      // "KPL1"
  float energy = 0.0f;             // smoothed |string| for LED + limiter

  // Smoothed parameter shadows (one-pole, anti-zipper).
  float sPitchHz = 220.0f, sDamping = 0.5f, sColour = 0.5f, sWet = 1.0f;
  bool primed = false;             // first-sample smoother snap

  // Cached burst-envelope work (recomputed when dt or the pitch moves).
  float lastDt = -1.0f;
  float lastCoefPitch = -1.0f;
  float exciteCoef = 0.99f;        // per-sample burst decay (~one period)

  // Cached filter coefficients and the tuning correction. Each one is
  // recomputed only when its control moves by more than its step (see
  // kKarplusDampStep).
  float coefDt = -1.0f;            // dt the cache was made for
  float dcGain = 1.0f;             // gives the DC blocker the hardware's gain
  float dampCoef = 0.5f;           // loop low-pass coefficient
  float dampCoefFor = -1.0f;       // sDamping that dampCoef was made for
  float colourCoef = 0.5f;         // burst colour low-pass coefficient
  float colourCoefFor = -1.0f;     // sColour that colourCoef was made for
  float loopDelay = 0.0f;          // filter delay in the loop, in samples
  float loopDelayFor = -1.0f;      // sPitchHz that loopDelay was made for
                                   // (-1: make it on the next sample)
  uint8_t loopDelayMode = 0xFF;    // mode that loopDelay was made for

  // `buf`/`n`: caller-owned arena (karplusArenaSamples() long).
  void init(int16_t* buf, uint32_t n) {
    line.init(buf, n);
    reset();
  }

  void reset() {
    line.clear();
    loopLp = 0.0f;
    dc.x1 = dc.y1 = 0.0f;
    exciteEnv = 0.0f;
    exciteLp = 0.0f;
    energy = 0.0f;
    sPitchHz = pitchHz;
    sDamping = damping;
    sColour = colour;
    sWet = wet;
    primed = false;
    lastDt = -1.0f;
    lastCoefPitch = -1.0f;
    coefDt = -1.0f;
  }

  // Fire the internal exciter (IN1 trigger / button long-press). Adds a fresh
  // burst into the loop; does not clear the line, so replucks don't click.
  void pluck() { exciteEnv = 1.0f; }
  void strike() { pluck(); }  // alias (matches the ResonatorCore vocabulary)

  // 0..1 brightness for the panel LED — follows the string's energy.
  float ledLevel() const { return clampf(energy * 3.0f, 0.0f, 1.0f); }

  // Advance one sample of `dt` seconds and return the wet/dry output.
  float process(float in, float dt) {
    // A NaN or an infinity has no int16 value for the line, and with feedback
    // it would circulate for good.
    in = audioIn(in);

    if (!primed) {  // snap the smoothers so startup doesn't glide
      sPitchHz = pitchHz;
      sDamping = damping;
      sColour = colour;
      sWet = wet;
      primed = true;
    }

    // --- parameter smoothing (~20 Hz one-pole; kills zipper on every knob) --
    // Near its target each smoother snaps to it. A smoother whose target is
    // 0 would otherwise decay into the subnormal range and stay there, and
    // the cached coefficients below would never stop being recomputed. The
    // pitch snaps within 1e-4 Hz (0.003 cents at A1).
    const float ps = onePoleCoef(20.0f, dt);
    sPitchHz += (pitchHz - sPitchHz) * ps;
    if (fabsf(pitchHz - sPitchHz) < 1e-4f) sPitchHz = pitchHz;
    sDamping += (damping - sDamping) * ps;
    if (fabsf(damping - sDamping) < 1e-6f) sDamping = damping;
    sColour += (colour - sColour) * ps;
    if (fabsf(colour - sColour) < 1e-6f) sColour = colour;
    sWet += (wet - sWet) * ps;
    if (fabsf(wet - sWet) < 1e-6f) sWet = wet;

    // --- cached coefficients ----------------------------------------------
    // The hardware's sound is the reference. CombCore::hwOnePoleCoef() gives
    // each low-pass the coefficient that the firmware had at 36,621 Hz, and
    // the same cutoff in hertz at any other rate. So, as on the hardware, the
    // first 13 % of the damping travel holds the loop low-pass still, and the
    // upper half of the color travel barely changes the burst. Each one is
    // made again only on a step (see kKarplusDampStep), when its smoother
    // reaches its target, or on a new rate.
    const bool newDt = dt != coefDt;
    if (newDt) {
      dc.alpha = expf(-kTwoPi * kKarplusDcHz * dt);
      // DcBlocker's gain well above its corner is 2 / (1 + alpha), not 1:
      // 1.001 per pass at 36,621 Hz, 1.0004 at 96 kHz. In a loop that rings
      // for thousands of passes, that difference moves the decay with the
      // rate. This gain gives every rate the hardware's 2 / (1 + alpha):
      // the hardware keeps its ring, and the other rates get the same one.
      const float hwAlpha = expf(-kTwoPi * kKarplusDcHz / kCombHwFs);
      dcGain = (1.0f + dc.alpha) / (1.0f + hwAlpha);
    }
    if (newDt || fabsf(sDamping - dampCoefFor) > kKarplusDampStep ||
        (sDamping == damping && dampCoefFor != damping)) {
      const float brightHz = lerpf(6500.0f, 700.0f, clampf(sDamping, 0.0f, 1.0f));
      dampCoef = CombCore::hwOnePoleCoef(brightHz, dt);
      dampCoefFor = sDamping;
      loopDelayFor = -1.0f;  // the low-pass delay changed
    }
    if (newDt || fabsf(sColour - colourCoefFor) > kKarplusColourStep ||
        (sColour == colour && colourCoefFor != colour)) {
      const float cutoff = lerpf(500.0f, 12000.0f, clampf(sColour, 0.0f, 1.0f));
      colourCoef = CombCore::hwOnePoleCoef(cutoff, dt);
      colourCoefFor = sColour;
    }

    // Feedback per pass before the palm mute and the limiter.
    const float baseFb = (mode == KARPLUS_DRONE)
                             ? 0.99994f  // near-unity
                             : lerpf(0.9997f, 0.982f, clampf(sDamping, 0.0f, 1.0f));

    // The feedback follows the damping, which the step above already
    // watches; a mode change moves it at once.
    if (newDt || mode != loopDelayMode || fabsf(sPitchHz - loopDelayFor) > kKarplusPitchStep * sPitchHz ||
        (sPitchHz == pitchHz && loopDelayFor != pitchHz)) {
      const float w = kTwoPi * sPitchHz * dt;
      // The DC blocker (1 - z^-1) / (1 - alpha z^-1) has a phase of
      // pi/2 - w/2 less the angle of 1 - alpha e^-jw, and that angle is
      // dampDelay(1 - alpha) times w. Its delay is negative (a lead), so the
      // line grows by it.
      const float dcDelay =
          CombCore::dampDelay(1.0f - dc.alpha, w) - 0.5f * kPi / w + 0.5f;
      // The ring decays, so its pitch is where the loop's phase is right on
      // the circle of the decay radius r, not on the unit circle. r^N is the
      // loop gain per pass, g (N samples per period), and on that circle the
      // low-pass pole b acts as b / r. With the phase taken on the unit
      // circle, the loop's pole at full damping sat 13.5 cents flat at A5
      // and 3.3 cents flat at C5 (36,621 Hz). The DC blocker's gain is near 1 at every
      // note, so its phase stays on the unit circle. 1 - cos w and exp() are
      // short series (at 36,621 Hz and above, w < 0.16 and |ln g| / N <
      // 0.011); logf() runs only while the pitch, the damping or the mode
      // moves.
      const float w2 = w * w;
      const float oneMinusCos = w2 * 0.5f * (1.0f - w2 * (1.0f / 12.0f));
      const float b = 1.0f - dampCoef;
      const float a2 = dampCoef * dampCoef;
      const float lpGain2 = a2 / (a2 + 2.0f * b * oneMinusCos);  // |low-pass|^2
      const float x = -0.5f * logf(lpGain2 * baseFb * baseFb) * sPitchHz * dt;  // -ln(g) / N
      const float invR = 1.0f + x * (1.0f + 0.5f * x);
      loopDelay = CombCore::dampDelay(1.0f - b * invR, w) + dcDelay;
      loopDelayFor = sPitchHz;
      loopDelayMode = mode;
    }
    coefDt = dt;

    // Noise-burst length tracks the string's period rather than a fixed 3 ms.
    // Karplus-Strong excites exactly one period of noise, and GRAINS `pluck`
    // does literally that — it fills the whole delay line from a noise table on
    // each trigger. A fixed burst is wrong at both ends: at A1 (18 ms period) 3
    // ms barely stirs the string, and at A5 (1.1 ms) the burst spans three laps
    // and partly cancels itself. Decaying by e^-4 over one period lands the
    // burst inside a single lap at every pitch. GRAINS `pluck` is Apache 2.0,
    // Copyright 2023 Sean Luke (github.com/eclab/grains) — the sizing idea is
    // its (and Karplus & Strong's), the envelope code is ours.
    if (dt != lastDt || fabsf(sPitchHz - lastCoefPitch) > 0.01f * sPitchHz) {
      const float burstSec = 0.25f / clampf(sPitchHz, 20.0f, 5000.0f);
      exciteCoef = expf(-dt / burstSec);
      lastDt = dt;
      lastCoefPitch = sPitchHz;
    }

    const float fs = 1.0f / dt;

    // --- excitation ------------------------------------------------------
    // Internal pluck: a short noise burst, colour = one-pole brightness of the
    // noise (dark low-passed .. bright raw). Injected additively into the loop.
    float burst = 0.0f;
    if (exciteEnv > 0.0001f) {
      const float nz = noise1f(rng);
      exciteLp += (nz - exciteLp) * colourCoef;
      const float shaped = lerpf(exciteLp, nz, clampf(sColour, 0.0f, 1.0f));
      burst = shaped * exciteEnv;
      exciteEnv *= exciteCoef;
    }

    // External audio drives the string continuously. Bow leans on it hard so
    // patched audio makes the string sing; Pluck/Drone still let a hot input
    // excite the string quietly (the "scraped string" trick).
    const float extGain = (mode == KARPLUS_BOW) ? 0.5f : 0.15f;
    const float excitation = burst + in * extGain;

    // --- read the string at the tuned (fractional) delay -----------------
    // Read before write: read(1) is the sample written last, so the line
    // adds exactly delaySamples to the loop. clampNanHi: a NaN pitch must
    // not reach the read index.
    const float delaySamples =
        clampNanHi(fs / sPitchHz - loopDelay, 2.0f, (float)(line.len - 2));
    const float s = line.read(delaySamples);  // the string output tap

    // --- in-loop damping low-pass (string brightness) --------------------
    loopLp += (s - loopLp) * dampCoef;
    if (fabsf(loopLp) < 1e-18f) loopLp = 0.0f;  // denormal flush

    // --- DC blocker in the loop (so a decayed string reaches true zero) ---
    float looped = dc.process(loopLp) * dcGain;
    if (fabsf(looped) < 1e-18f) {
      looped = 0.0f;
      dc.x1 = dc.y1 = 0.0f;  // flush the blocker's denormal tail
    }

    // --- feedback gain (decay), with palm-mute + energy limiter ----------
    float fb = baseFb;
    if (dampGate) fb *= 0.85f;  // palm mute -> faster decay
    // Pull feedback back as energy rises so Drone / hot Bow can't run away
    // past the soft-clip and turn to fuzz.
    if (energy > 0.7f) fb *= 0.7f / energy;

    // Soft-clip the value written back so the loop is unconditionally stable.
    const float writeVal = softSat(excitation + looped * fb);
    line.write(writeVal);

    // --- energy tracker (LED + limiter) ----------------------------------
    // In silence the level would decay into the subnormal range and stay
    // there. Near its input it snaps to it; the error is below 1e-6.
    const float mag = fabsf(s);
    energy += (mag - energy) * onePoleCoef(8.0f, dt);
    if (fabsf(mag - energy) < 1e-6f) energy = mag;

    // Wet/dry: dry = the excitation signal, wet = the ringing string.
    const float dry = excitation;
    return dry + (s - dry) * clampf(sWet, 0.0f, 1.0f);
  }
};

}  // namespace sc
