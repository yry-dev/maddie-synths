#pragma once

// Pitch Shifter — classic delay-line "harmonizer" pitch shift core.
//
// Used by:
//   - firmwares/hagiwo-mod2/mod2-pitch-shifter/mod2-pitch-shifter.ino
//   - rack-plugins/src/mod2-pitch-shifter.cpp
//
// Real-time pitch shift of a mono input with no heap and no FFT: the standard
// two-tap granular / delay-line recipe. Input is written into a short ring
// buffer (~100 ms). A read tap sweeps that buffer as a sawtooth so its delay
// changes at rate (1 - ratio) samples/sample, which re-pitches the audio by
// `ratio`. A single tap would click every time the sawtooth wraps, so we run
// two taps 180 deg apart and equal-power crossfade them with a sin() window
// (sin^2 p + sin^2(p+0.5) == 1): while one tap fades through its wrap the other
// is at full gain in the middle of a grain. Grain length (POT2) trades pitch
// accuracy for transient smear — short for drums, long for pads.
//
// The pitch follows the ratio within 0.2 cents at 36,621 to 48 kHz, 0.4 at
// 96 kHz and 0.6 at 192 kHz (the float phase rounds). The output latency
// is one sample plus half a grain (read(1) is the sample just written):
// 25.02 ms at a 50 ms grain and 48 kHz. At no shift
// the phase stops, so the output is one tap at that latency, but only if the
// phase stopped at 0 (a fresh start). After a shift it stops wherever it
// was, and the two taps then make a fixed comb (with 50 ms grain, after -5 st:
// -15.8 dB at 100 Hz, +2.5 dB elsewhere).
//
// The equal-power window keeps the level of uncorrelated sound (noise, a
// chord). On a steady tone the two taps, half a grain apart, add with a
// phase of pi * f * grain. In phase (f * grain an even whole number) the
// level swings from 0 to +3 dB at the tap rate |1 - ratio| / grain; in
// quadrature it is steady; in antiphase (an odd whole number) the taps
// cancel twice per grain, 18 to 30 dB deep. The strongest sideband of an
// in-phase tone sits 23.5 dB below it.
//
// Modes: Octave-up (x2), Octave-down (x0.5), Free (POT1 -> +/-12 st, in
// semitone steps) and Detune (two voices at +/- detuneCents, 18 by default,
// summed — the "always sounds good" thickener). Detune is 3 dB quieter than
// the other modes on noise.
//
// FEEDBACK: the shifted signal goes back into the line through a one-pole
// low-pass (-3 dB at 7.7 kHz at the hardware rate), a DC blocker and the
// soft limiter on the write, with a gain of 0.92 * feedback. On DC or a
// low tone the two windows add to 4/pi on average, so the loop gain there
// was 1.17 at full feedback: above 85 % feedback (82 % in Octave-down) the
// loop held a DC level of up to 4.5 V for good after the input stopped.
// The DC blocker (11.67 Hz) stops it; the tail now decays to 0 in every
// mode, step and grain at 36,621 to 96 kHz. At 8 kHz the low-pass is above
// the Nyquist frequency and an Octave-up loop still holds a tone.
//
// Everything the user touches is one-pole smoothed (no zipper; the shift ratio
// glides). The input goes through the soft limiter on its way into the line,
// even with no feedback: -0.6 dB at half scale, -2.2 dB at full scale.
//
// The delay memory is a caller-provided int16 arena over sc::DelayLine — static
// SRAM in firmware, a std::vector sized per engine rate in Rack. Size it with
// pitchShifterArenaSamples().
//
// Pure C++: depends only on sc_math.h / sc_dsp.h (<math.h>/<stdint.h>). No
// Arduino.h, rack.hpp or Pico SDK; float only, no heap, no STL — compiles on
// AVR, RP2350 and the desktop.
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. Derived from
// firmwares/hagiwo-mod2/mod2-pitch-shifter/mod2-pitch-shifter.ino, an original
// maddie synths firmware by Madelyn Yeary, released under CC0 1.0.

#include "sc_dsp.h"
#include "sc_math.h"

namespace sc {

// Shift mode (BUTTON short-press cycles these on hardware).
enum PitchShifterMode : uint8_t {
  PITCH_OCT_UP = 0,    // fixed +12 st  (x2)
  PITCH_OCT_DOWN = 1,  // fixed -12 st  (x0.5)
  PITCH_FREE = 2,      // POT1 +/-12 st (semitone-detented)
  PITCH_DETUNE = 3,    // dual voice +/- detuneCents (chorus-like thickener)
  PITCH_MODE_COUNT = 4
};

// Grain buffer length. 100 ms of grain + the small floor delay + margin. At
// 36.6 kHz this is ~4 KB samples (~8 KB int16), well under the README's ~15 KB.
constexpr float kPitchBufferSec = 0.110f;
constexpr float kPitchMinGrainSec = 0.010f;  // POT2 = 0  -> tight, drum-friendly
constexpr float kPitchMaxGrainSec = 0.100f;  // POT2 = 1  -> smooth, pad-friendly
constexpr float kPitchMinDelay = 2.0f;       // floor so a tap never hits write

// MOD2 audio rate (150 MHz / 4096). The rate-dependent coefficients keep the
// values they have at this rate, so the hardware sounds as it always did and
// Rack and the web at other rates match it. (A core cannot include
// Mod2Common, so the constant lives here.)
constexpr float kPitchHwFs = 36621.09375f;

inline uint32_t pitchShifterArenaSamples(float fsHz) {
  return (uint32_t)(kPitchBufferSec * fsHz) + 16;
}

// POT1 -> shift amount in semitones over +/-12 st. `quantize` snaps to the
// nearest semitone; every caller passes true. false gives a continuous sweep.
inline float pitchShifterSemitones(float pot01, bool quantize) {
  float st = mapClampf(pot01, 0.0f, 1.0f, -12.0f, 12.0f);
  if (quantize) st = floorf(st + 0.5f);
  return st;
}

// Semitones -> playback ratio (2^(st/12)).
inline float pitchRatioFromSemitones(float semitones) {
  return powf(2.0f, semitones * (1.0f / 12.0f));
}

// POT2 -> grain length in seconds (10 .. 100 ms).
inline float pitchShifterGrainSec(float pot01) {
  return mapClampf(pot01, 0.0f, 1.0f, kPitchMinGrainSec, kPitchMaxGrainSec);
}

// Flush tiny values to zero so a decaying feedback tail can't drop into
// denormal range (very expensive on some FPUs, and inaudible anyway).
inline float pitchFlushDenorm(float x) {
  return (x < 1e-15f && x > -1e-15f) ? 0.0f : x;
}

// One sweeping two-tap read head. Owns only its sawtooth phase; the ring buffer
// is shared (one input write per sample feeds every voice).
struct PitchGrainVoice {
  float phase = 0.0f;  // sawtooth position, 0..1

  void reset() { phase = 0.0f; }

  // Advance and read a pitch-shifted sample from `line`. `ratio` is the shift
  // factor (2 = +1 oct), `grainSamples` the current window length in samples.
  float read(const DelayLine& line, float ratio, float grainSamples) {
    // Delay must change at rate (1 - ratio) samples/sample to re-pitch by
    // `ratio`; delay = kPitchMinDelay + phase*grainSamples, so the phase
    // increment is (1 - ratio) / grainSamples.
    phase += (1.0f - ratio) / grainSamples;
    phase -= floorf(phase);  // frac(), valid for negative increments too

    float p2 = phase + 0.5f;
    p2 -= floorf(p2);

    const float d1 = kPitchMinDelay + phase * grainSamples;
    const float d2 = kPitchMinDelay + p2 * grainSamples;

    // Equal-power crossfade: each tap is silent at its own wrap (sin(pi*0)=0)
    // and full in the middle; sin^2 p + sin^2(p+0.5) == 1.
    const float w1 = sinf(kPi * phase);
    const float w2 = sinf(kPi * p2);
    return w1 * line.read(d1) + w2 * line.read(d2);
  }
};

struct PitchShifterCore {
  // Parameters (write directly; see the mapper free functions above).
  uint8_t mode = PITCH_FREE;   // PitchShifterMode
  float semitones = 0.0f;      // Free-mode pitch, -12..+12 st
  float grainSec = 0.050f;     // POT2 grain length (kPitchMin..MaxGrainSec)
  float wet = 1.0f;            // 0 dry .. 1 fully shifted (mix)
  float feedback = 0.0f;       // 0..1 shifted-signal feedback (shimmer)
  float detuneCents = 18.0f;   // Detune-mode spread (+/- cents per voice)

  // Smoothed working values (one-pole; ratio glides, others de-zipper).
  float ratioSA = 1.0f;  // voice A smoothed ratio
  float ratioSB = 1.0f;  // voice B smoothed ratio (Detune only)
  float grainS = 0.050f;
  float wetS = 1.0f;
  float fbS = 0.0f;

  // State.
  DelayLine line;
  PitchGrainVoice voiceA;
  PitchGrainVoice voiceB;
  float fbLp = 0.0f;      // low-passed feedback source (previous shifted out)
  DcBlocker fbDc;         // DC block in the feedback loop
  float ledPhase = 0.0f;  // LED indicator LFO, 0..1
  bool primed = false;    // first process() snaps smoothers to their targets
  uint8_t lastMode = PITCH_FREE;  // mode of the previous sample

  // Caches. powf() runs only when the semitones or the detune change, and
  // the rate-dependent coefficients only when dt changes.
  float ratioFor = 0.0f, ratioFreeA = 1.0f;
  float detuneFor = -1.0f, ratioDetA = 1.0f, ratioDetB = 1.0f;
  float coefDt = 0.0f, fbLpCoef = 0.0f;

  // `buf`/`n`: caller-owned arena (pitchShifterArenaSamples() long).
  void init(int16_t* buf, uint32_t n) {
    line.init(buf, n);
    reset();
  }

  void reset() {
    line.clear();
    voiceA.reset();
    voiceB.reset();
    fbLp = 0.0f;
    fbDc.x1 = fbDc.y1 = 0.0f;
    ledPhase = 0.0f;
    primed = false;
  }

  // Target ratios for the current mode. Voice B is only used in Detune.
  // clampNanHi: a NaN control must not reach the read positions.
  void targetRatios(float& rA, float& rB) {
    switch (mode) {
      case PITCH_OCT_UP:   rA = 2.0f; rB = 2.0f; break;
      case PITCH_OCT_DOWN: rA = 0.5f; rB = 0.5f; break;
      case PITCH_DETUNE: {
        const float cents = clampNanHi(detuneCents, 0.0f, 100.0f);
        if (cents != detuneFor) {
          const float c = cents * (1.0f / 1200.0f);  // cents -> exponent
          ratioDetA = powf(2.0f, c);
          ratioDetB = powf(2.0f, -c);
          detuneFor = cents;
        }
        rA = ratioDetA;
        rB = ratioDetB;
        break;
      }
      case PITCH_FREE:
      default: {
        const float st = clampNanHi(semitones, -12.0f, 12.0f);
        if (st != ratioFor) {
          ratioFreeA = pitchRatioFromSemitones(st);
          ratioFor = st;
        }
        rA = rB = ratioFreeA;
        break;
      }
    }
  }

  // 0..1 brightness for the panel LED. Pulses faster the further from unison,
  // so the blink rate reads out shift size; direction shows as a bias.
  float ledLevel() const {
    const float dir = (ratioSA >= 1.0f) ? 0.65f : 0.35f;  // up brighter than down
    return clampf(dir + 0.35f * sinf(kTwoPi * ledPhase), 0.0f, 1.0f);
  }

  // Advance one sample of `dt` seconds and return the wet/dry output.
  float process(float in, float dt) {
    // A NaN, infinite or huge sample counts as silence, so it cannot reach
    // the feedback state or the int16 line.
    in = audioIn(in);

    if (dt != coefDt) {
      // The feedback low-pass was onePoleCoef(4000, dt): 2 pi 4000 dt, which
      // moved with the rate and hit the 0.99 clamp below 25.4 kHz. Put the
      // pole where the hardware had it at 36,621 Hz, at every rate.
      const float aHw = 2.0f * kPi * 4000.0f / kPitchHwFs;
      fbLpCoef = 1.0f - expf(logf(1.0f - aHw) * kPitchHwFs * dt);
      // DcBlocker's 0.998 is an 11.67 Hz corner at the hardware rate; keep
      // that corner at every rate.
      fbDc.alpha = expf(logf(0.998f) * kPitchHwFs * dt);
      coefDt = dt;
    }

    float rA, rB;
    targetRatios(rA, rB);
    const float grainT = clampNanHi(grainSec, kPitchMinGrainSec, kPitchMaxGrainSec);
    const float wetT = clampNanHi(wet, 0.0f, 1.0f);
    const float fbT = clampNanHi(feedback, 0.0f, 1.0f);

    if (!primed) {
      ratioSA = rA;
      ratioSB = rB;
      grainS = grainT;
      wetS = wetT;
      fbS = fbT;
      lastMode = mode;
      primed = true;
    }

    // Voice B reads only in Detune and keeps its old phase in between. On the
    // way into Detune it starts on voice A's phase, so the two voices read
    // the same samples and the output does not step.
    if (mode == PITCH_DETUNE && lastMode != PITCH_DETUNE) voiceB.phase = voiceA.phase;
    lastMode = mode;

    // Smooth every user parameter. The ratio glides more slowly (~8 Hz) so
    // pitch changes portamento rather than jump; the rest de-zipper fast.
    // Near its target each smoother snaps to it. Without the snap a smoother
    // whose target is 0 (mix, feedback) decayed into the subnormal range and
    // stayed there. The ratio stopped where one step of the glide rounds to
    // nothing: 2.8e-5 short at 48 kHz, 2.3e-4 (0.4 cents) at 192 kHz. Its
    // snap of up to 0.1 % (1.7 cents) ends the glide on the exact ratio.
    const float glide = onePoleCoef(8.0f, dt);
    const float smooth = onePoleCoef(40.0f, dt);
    ratioSA += (rA - ratioSA) * glide;
    if (fabsf(rA - ratioSA) < 1e-3f * rA) ratioSA = rA;
    ratioSB += (rB - ratioSB) * glide;
    if (fabsf(rB - ratioSB) < 1e-3f * rB) ratioSB = rB;
    grainS += (grainT - grainS) * smooth;
    if (fabsf(grainT - grainS) < 1e-7f) grainS = grainT;
    wetS += (wetT - wetS) * smooth;
    if (fabsf(wetT - wetS) < 1e-6f) wetS = wetT;
    fbS += (fbT - fbS) * smooth;
    if (fabsf(fbT - fbS) < 1e-6f) fbS = fbT;

    // Grain length in samples, kept inside the buffer.
    const float maxGrain = (float)line.len - kPitchMinDelay - 2.0f;
    const float grainSamples =
        clampf(grainS / dt, kPitchMinGrainSec / dt, maxGrain);

    // Write input + low-passed shifted feedback. The write soft-saturates and
    // DelayLine::write clamps, so the loop warms into a limit instead of
    // wrapping the int16 buffer.
    const float fbGain = 0.92f * fbS;
    line.write(softSat(in + fbGain * fbLp));

    // Read the shifted signal (one voice, or two summed for Detune).
    float shifted;
    if (mode == PITCH_DETUNE) {
      shifted = 0.5f * (voiceA.read(line, ratioSA, grainSamples) +
                        voiceB.read(line, ratioSB, grainSamples));
    } else {
      shifted = voiceA.read(line, ratioSA, grainSamples);
    }

    // Feedback source: a one-pole low-pass darkens each shimmer pass, and a
    // DC blocker keeps the loop off DC (see FEEDBACK above).
    fbLp += (fbDc.process(shifted) - fbLp) * fbLpCoef;
    fbLp = pitchFlushDenorm(fbLp);
    if (fabsf(fbDc.y1) < 1e-15f) fbDc.y1 = 0.0f;

    // LED LFO: 1 Hz at unison, 4 Hz at -1 oct, 7 Hz at +1 oct.
    const float ledHz = 1.0f + 6.0f * clampf(fabsf(ratioSA - 1.0f), 0.0f, 1.0f);
    ledPhase += ledHz * dt;
    ledPhase -= floorf(ledPhase);

    return in + (shifted - in) * wetS;
  }
};

}  // namespace sc
