#pragma once

// Resonator — Rings-like tuned resonator bank core.
//
// Used by:
//   - firmwares/hagiwo-mod2/mod2-resonator/mod2-resonator.ino
//   - rack-plugins/src/mod2-resonator.cpp
//   - firmwares/shared/SynthCore/src/FxPlatformCore.h (mod2-fx)
//
// External audio (or a gate-triggered internal noise-burst exciter) excites a
// bank of tuned resonators. Three modes:
//   MODAL       — 12 two-pole band-pass resonators at partial ratios that
//                 morph harmonic -> piano -> marimba -> bell with the
//                 structure control (the same 4-zone morph as FluxCore's
//                 modal voice); damping sets the Q.
//   COMB        — 4 tuned feedback combs; structure spreads their tuning from
//                 a cluster (ratios 1, 1.05, 1.1, 1.2) through a
//                 root/fifth/octave/twelfth chord (at 64 %) out to ratios
//                 1, 1.75, 2.5, 4; damping sets the feedback.
//   SYMPATHETIC — 1 bright driven Karplus string + 4 quieter strings at
//                 fifths/octaves that ring in sympathy (the input feeds them
//                 at low gain); structure spreads their detune.
// strike() fires the internal noise-burst exciter (IN1 trigger / long press
// on hardware); the damp gate (IN2) chokes the bank while high. Pitch is
// expected semitone-quantized — use resonatorPitchHz().
//
// The hardware sound is the reference. The MOD2 runs this core at
// kResonatorHwFs; at any other rate (Rack, the browser) the core keeps the
// decay of each partial, the loop filters and the color of the strike noise
// that the hardware has, so a patch sounds the same at every rate:
//   - Each comb and string loop holds a one-pole low-pass, which delays the
//     loop. The line is shorter by that phase delay at the loop's own
//     frequency. Without that, a comb or string rang up to 124 cents flat
//     on the hardware and 202 cents flat at 96 kHz. From 22.05 kHz up,
//     every loop below 2 kHz is now within 1.3 cents. Near 3.5 kHz, at
//     full damping, a loop's fundamental falls 60 dB in 6 to 10 ms, too
//     fast for a pitch to measure closer than 11 cents. At 8 kHz the
//     compensation does not hold: a loop below 2 kHz is within 14 cents,
//     and a loop near the 4 kHz Nyquist frequency has no clear pitch.
//   - The modal band-passes are state-variable filters (Zavalishin's
//     trapezoidal SVF), not direct-form biquads: the same response, but a
//     biquad's float coefficients put a low partial up to 6 cents off its
//     pitch at 96 kHz. A 55 Hz partial at Q 2000 now decays with a time
//     constant within 0.03 % of Q / (pi f) at 36,621 Hz to 192 kHz.
//
// The comb/string delay memory is a caller-provided int16 arena split into
// kResonatorStrings equal segments — static SRAM in firmware, a std::vector
// sized per engine rate in Rack (resonatorArenaSamples()).
//
// Pure C++: depends only on sc_math.h / sc_dsp.h (<math.h>/<stdint.h>). No
// Arduino.h, rack.hpp or Pico SDK; float only, no heap, no STL — compiles on
// AVR, RP2350 and the desktop.
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. Derived from
// firmwares/hagiwo-mod2/mod2-resonator/mod2-resonator.ino, an original maddie
// synths firmware by Madelyn Yeary, released under CC0 1.0.

#include "sc_dsp.h"
#include "sc_math.h"

namespace sc {

// Resonator flavours (BUTTON short-press cycles these on hardware).
enum ResonatorMode : uint8_t {
  RESONATOR_MODAL = 0,
  RESONATOR_COMB = 1,
  RESONATOR_SYMPATHETIC = 2,
  RESONATOR_MODE_COUNT = 3
};

constexpr int kResonatorModes = 12;   // modal band-pass bank size
constexpr int kResonatorCombs = 4;    // comb-cluster voices
constexpr int kResonatorStrings = 5;  // sympathetic strings (1 main + 4)

// Pitch floor: A1. POT1 quantizes to semitones over 4 octaves (A1..A5) —
// it's a melodic module.
constexpr float kResonatorBaseHz = 55.0f;
constexpr float kResonatorTopHz = 880.0f;

// The MOD2 audio rate (mod2::AUDIO_FS = 150 MHz / 4096). A core cannot
// include Mod2Common, so it keeps its own copy. The coefficients that set
// the sound are made at this rate, then carried to the host rate.
constexpr float kResonatorHwFs = 150000000.0f / 4096.0f;  // 36621.09 Hz

// The structure and damping controls rebuild the coefficients only when
// they move by more than this step, so a still knob costs nothing. Each
// mode's step keeps a stale ratio under 1 cent. In Modal the steepest ratio
// is partial 12 just above structure 0.5, at about 33,000 cents per unit of
// structure, so a stale value costs it at most 0.7 cents. The comb ratios
// move at most 4,000 cents per unit, and the string detune 45 cents. A move
// into another zone of the modal morph rebuilds at any distance.
inline float resonatorKnobStep(uint8_t mode) {
  if (mode == RESONATOR_COMB) return 0.0002f;
  if (mode == RESONATOR_SYMPATHETIC) return 0.02f;
  return 0.00002f;
}

// A rebuild of the modal filters costs 12 tanf(), a powf() and 36 float
// divisions. By estimate that is 4,500 to 8,000 cycles on the RP2350, one
// to two whole samples of the audio interrupt (about 4,096 cycles each).
// Pot noise or a turning knob asks for a rebuild on almost every sample,
// so the core rebuilds at most once in this many samples: 0.87 ms on the
// hardware, and at most 6 % of the interrupt's time on average.
constexpr uint8_t kResonatorRebuildInterval = 32;

// The zone of the modal morph (harmonic, piano, marimba, bell) that a
// structure value falls in. The ratios jump at a zone edge.
inline int resonatorZone(float s) {
  return s < 0.25f ? 0 : (s < 0.5f ? 1 : (s < 0.75f ? 2 : 3));
}

inline float resonatorPitchHz(float pot01) {
  const float semis = floorf(clampf(pot01, 0.0f, 1.0f) * 48.0f + 0.5f);
  return kResonatorBaseHz * powf(2.0f, semis * (1.0f / 12.0f));
}

// Arena size for `fsHz`: kResonatorStrings segments, each long enough for a
// full period at the lowest pitch.
inline uint32_t resonatorArenaSamples(float fsHz) {
  return (uint32_t)kResonatorStrings * ((uint32_t)(fsHz / 50.0f) + 8);
}

// One modal partial: a trapezoidal state-variable band-pass. Its band output
// has a peak gain of 1/k; `gain` brings the peak to Q.
// The filter's a1 = 1 / (1 + g (g + k)) is within a few millionths of 1 for
// a low partial, and the decay lives in that small difference: a float a1
// rounds it by up to a few percent. So the filter keeps d1 = 1 - a1, which
// a float holds to full precision.
struct ResonatorSvf {
  float d1 = 0, a2 = 0, a3 = 0, gain = 0;
  float ic1 = 0, ic2 = 0;

  void reset() { ic1 = ic2 = 0; }

  inline float process(float x) {
    const float v3 = x - ic2;
    const float v1 = ic1 - d1 * ic1 + a2 * v3;
    const float v2 = ic2 + a2 * ic1 + a3 * v3;
    ic1 = 2.0f * v1 - ic1;
    ic2 = 2.0f * v2 - ic2;
    return v1 * gain;
  }
};

struct ResonatorCore {
  // Parameters (write directly; see the mappers above).
  float pitchHz = 220.0f;              // fundamental (semitone-quantized)
  float structure = 0.5f;              // partial / detune spread
  float damping = 0.5f;                // decay time (0 short .. 1 long)
  float wet = 0.5f;                    // 0 dry .. 1 fully wet
  uint8_t mode = RESONATOR_MODAL;      // ResonatorMode
  bool dampGate = false;               // choke the bank while true

  // State.
  ResonatorSvf modal[kResonatorModes];
  bool modalActive[kResonatorModes] = {};
  float modalInScale = 1.0f;
  DelayLine seg[kResonatorStrings];    // comb/string delay segments
  float loopLp[kResonatorStrings] = {};  // in-loop damping filters
  float loopDelay[kResonatorStrings] = {};  // line length of each loop
  float exciteEnv = 0.0f;              // strike noise-burst envelope
  uint32_t rng = 0x52534E31u;          // "RSN1"
  float noiseHeld = 0.0f;              // strike noise, held at the hw rate
  float noisePhase = 0.0f;             // 0..1 to the next noise sample
  float energy = 0.0f;                 // smoothed |wet| for the LED

  // Cached per-parameter work (recomputed only when the keys change).
  float lastPitch = -1.0f, lastStructure = -1.0f, lastDamping = -1.0f;
  float lastDt = -1.0f;
  uint8_t lastMode = 0xFF;
  float seenPitch = -1.0f, seenStructure = -1.0f, seenDamping = -1.0f;
  bool rebuildPending = false;         // a control moved since the last check
  uint8_t rebuildWait = 0;             // samples until a rebuild may run
  float exciteCoef = 0.99f;            // per-sample burst decay
  float chokeCoef = 0.995f;            // per-sample state decay while damped
  float noiseStep = 1.0f;              // hw noise samples per host sample
  float burstGain = 1.0f;              // noise level below the hw rate
  float combLpCoef = 0.6f;             // comb loop low-pass coefficient
  float stringLpCoef = 0.5f;           // string loop low-pass coefficient

  // `buf`/`n`: caller-owned arena (resonatorArenaSamples() long), split into
  // kResonatorStrings equal delay segments.
  void init(int16_t* buf, uint32_t n) {
    const uint32_t segLen = n / (uint32_t)kResonatorStrings;
    for (int i = 0; i < kResonatorStrings; i++)
      seg[i].init(buf + (uint32_t)i * segLen, segLen);
    reset();
  }

  void reset() {
    for (int i = 0; i < kResonatorModes; i++) modal[i].reset();
    clearLoops();
    exciteEnv = 0.0f;
    energy = 0.0f;
    lastPitch = -1.0f;  // force a coefficient rebuild
    lastDt = -1.0f;
    rebuildWait = 0;
  }

  void clearLoops() {
    for (int i = 0; i < kResonatorStrings; i++) {
      seg[i].clear();
      loopLp[i] = 0.0f;
    }
  }

  // Fire the internal noise-burst exciter (IN1 trigger / long press).
  void strike() {
    exciteEnv = 1.0f;
    noisePhase = 1.0f;  // draw a fresh noise sample now
  }

  // 0..1 brightness for the panel LED — follows the bank's energy.
  float ledLevel() const { return clampf(energy * 3.0f, 0.0f, 1.0f); }

  static inline float fdenorm(float x) {
    return (x < 1e-15f && x > -1e-15f) ? 0.0f : x;
  }

  // Partial ratio for modal mode `i` at structure `s` — FluxCore's 4-zone
  // morph (harmonic -> piano -> marimba -> bell).
  static float modalRatio(int i, float s) {
    const float n = (float)(i + 1);
    if (s < 0.25f) return n;
    if (s < 0.5f) {
      const float inh = (s - 0.25f) * 4.0f * 0.001f;
      return n * (1.0f + inh * n * n);
    }
    if (s < 0.75f) {
      static const float marimba[kResonatorModes] = {
          1.0f, 2.76f, 5.4f, 8.93f, 13.34f, 18.64f,
          24.82f, 31.87f, 39.81f, 48.62f, 58.31f, 68.88f};
      const float blend = (s - 0.5f) * 4.0f;
      return n * (1.0f - blend) + marimba[i] * blend;
    }
    static const float bell[kResonatorModes] = {
        1.0f, 1.88f, 2.83f, 3.76f, 4.67f, 5.52f,
        6.35f, 7.15f, 7.93f, 8.69f, 9.43f, 10.15f};
    return bell[i];
  }

  // Comb tuning ratio at structure `s`: 1, 1.05, 1.1, 1.2 at 0; the chord
  // root/fifth/octave/twelfth (1, 1.5, 2, 3) at s = 0.643; 1, 1.75, 2.5, 4
  // at 1.
  static float combRatio(int i, float s) {
    static const float chord[kResonatorCombs] = {1.0f, 1.5f, 2.0f, 3.0f};
    return 1.0f + (chord[i] - 1.0f) * (0.1f + 1.4f * s);
  }

  // Sympathetic string ratio for strings 1..4 (0 is the driven string at the
  // fundamental): fifths/octaves, detuned up to ~half a semitone by structure.
  static float stringRatio(int i, float s) {
    static const float base[kResonatorStrings] = {1.0f, 1.5f, 2.0f, 3.0f, 4.0f};
    static const float detSemis[kResonatorStrings] = {0.0f, -0.5f, 0.35f, -0.25f, 0.45f};
    return base[i] * powf(2.0f, detSemis[i] * s * (1.0f / 12.0f));
  }

  // One-pole loop low-pass y += a (x - y) for a cutoff of `fc` Hz. On the
  // hardware this is onePoleCoef(fc, dt), unchanged. At another rate the pole
  // goes where the hardware's pole is in hertz: onePoleCoef() is 2 pi fc dt,
  // which gives a darker loop at a higher rate.
  static float loopLpCoef(float fc, float dt, bool hwRate) {
    if (hwRate) return onePoleCoef(fc, dt);
    const float aHw = onePoleCoef(fc, 1.0f / kResonatorHwFs);
    const float fcEff = -logf(1.0f - aHw) * kResonatorHwFs / kTwoPi;
    return 1.0f - expf(-kTwoPi * fcEff * dt);
  }

  // Phase delay, in samples, of the loop low-pass y += a (x - y) at `w`
  // radians per sample. The loop rings where the line plus this delay is one
  // period.
  static float lpPhaseDelay(float a, float w) {
    const float b = 1.0f - a;
    return atan2f(b * sinf(w), a + b * (1.0f - cosf(w))) / w;
  }

  void updateCoefficients(float p, float s, float d, float dt) {
    const float fs = 1.0f / dt;
    const bool hwRate = fabsf(fs - kResonatorHwFs) < 0.5f;
    if (dt != lastDt) {
      exciteCoef = expf(-dt / 0.004f);  // 4 ms time constant, 28 ms to -60 dB
      chokeCoef = expf(-60.0f * dt);    // fast ring-down while damp-gated
      // A new noise value every hardware sample period: white noise at the
      // host rate spreads the same power over a wider band, so a modal
      // strike was 3.7 dB quieter at 96 kHz.
      noiseStep = hwRate ? 1.0f : fminf(1.0f, kResonatorHwFs * dt);
      // Below the hardware rate a new value comes every host sample, and
      // the same power in a narrower band is louder: +6.2 dB at 8 kHz.
      // Scale the noise so that its power per hertz is the hardware's.
      // powf(x, 0.5f), not sqrtf(): on the RP2350 sqrtf() links newlib's
      // soft-float square root and 4.4 KB of soft-float helpers into RAM.
      burstGain = (hwRate || fs > kResonatorHwFs) ? 1.0f : powf(fs / kResonatorHwFs, 0.5f);
      combLpCoef = loopLpCoef(3500.0f, dt, hwRate);
      stringLpCoef = loopLpCoef(3000.0f, dt, hwRate);
    }
    // Coming back to a mode, its state is stale: the modal filters stopped
    // mid-ring, and the comb and string lines hold whatever rang there last.
    // Comb and sympathetic share the lines, so a change between those two
    // keeps them and the ring goes on at the new tuning.
    if (lastMode != 0xFF && mode != lastMode) {
      if (mode != RESONATOR_COMB && mode != RESONATOR_SYMPATHETIC) {
        for (int i = 0; i < kResonatorModes; i++) modal[i].reset();
      } else if (lastMode != RESONATOR_COMB && lastMode != RESONATOR_SYMPATHETIC) {
        clearLoops();
      }
    }
    if (mode == RESONATOR_COMB || mode == RESONATOR_SYMPATHETIC) {
      const bool comb = mode == RESONATOR_COMB;
      const float a = comb ? combLpCoef : stringLpCoef;
      const int n = comb ? kResonatorCombs : kResonatorStrings;
      for (int i = 0; i < n; i++) {
        const float f = p * (comb ? combRatio(i, s) : stringRatio(i, s));
        const float line = fs / f - lpPhaseDelay(a, kTwoPi * f * dt);
        loopDelay[i] = clampNanHi(line, 2.0f, (float)(seg[i].len - 2));
      }
    } else {
      // The constant-skirt band-pass peaks at gain Q but its impulse response
      // starts at a Q-independent amplitude, so strikes go in unscaled and
      // ring naturally; the steady audio input is attenuated by ~1/Q instead
      // so a sustained tone at a resonance settles near unity, not at Q.
      const float q = 40.0f * powf(50.0f, d);
      modalInScale = 4.0f / q;
      // The hardware drops a partial above 0.45 of its rate; a higher host
      // rate must not add partials that the hardware never plays.
      const float fcMax = 0.45f * fminf(fs, kResonatorHwFs);
      for (int i = 0; i < kResonatorModes; i++) {
        const float fc = p * modalRatio(i, s);
        modalActive[i] = fc < fcMax;
        ResonatorSvf& m = modal[i];
        if (!modalActive[i]) {
          m.reset();  // so it does not come back mid-ring
          continue;
        }
        const float g = tanf(kPi * fc * dt);
        float k = 1.0f / q;
        if (!hwRate) {
          // The hardware's band-pass (an RBJ biquad, the same response)
          // decays faster or slower than Q says near its Nyquist frequency.
          // Keep the hardware's decay rate in seconds: take its pole radius
          // per sample, raise it to the rate ratio, and solve for k.
          const float alphaHw = sinf(kTwoPi * fc / kResonatorHwFs) / (2.0f * q);
          // r2Hw sits near 1 - 5e-6 for a low, high-Q partial, so work with
          // its logarithm (log1pf) and come back with expm1f(): a powf() on
          // r2Hw itself lost the decay to float rounding.
          const float lnR2Hw = log1pf(-2.0f * alphaHw / (1.0f + alphaHw));
          const float r2m1 = expm1f(lnR2Hw * kResonatorHwFs * dt);  // r2 - 1
          const float alpha = -r2m1 / (2.0f + r2m1);
          k = alpha * (1.0f + g * g) / g;
        }
        const float gk = g * (g + k);
        m.d1 = gk / (1.0f + gk);
        m.a2 = g / (1.0f + gk);
        m.a3 = g * m.a2;
        m.gain = q * k;
      }
    }
    lastPitch = p;
    lastStructure = s;
    lastDamping = d;
    lastMode = mode;
    lastDt = dt;
  }

  // Advance one sample of `dt` seconds and return the wet/dry output.
  float process(float in, float dt) {
    // A NaN or an infinity would stay in a filter state for good.
    in = audioIn(in);
    // A NaN control must not reach a coefficient or a read index.
    const float p = clampNanHi(pitchHz, kResonatorBaseHz, kResonatorTopHz);
    const float s = clampNanHi(structure, 0.0f, 1.0f);
    const float d = clampNanHi(damping, 0.0f, 1.0f);
    const float w = clampNanHi(wet, 0.0f, 1.0f);
    // A control that moved sets rebuildPending, which holds until the next
    // allowed rebuild. A knob that stops during the wait still gets its
    // check at the next slot, so a ratio is never more stale than the knob
    // step (under 1 cent) once the knob stops. A mode change, a
    // new rate or a reset rebuilds at once: they are rare, and the mode
    // change also clears stale state.
    if (p != seenPitch || s != seenStructure || d != seenDamping) {
      seenPitch = p;
      seenStructure = s;
      seenDamping = d;
      rebuildPending = true;
    }
    if (rebuildWait > 0) rebuildWait--;
    if (mode != lastMode || dt != lastDt || lastPitch < 0.0f) {
      updateCoefficients(p, s, d, dt);
      rebuildPending = false;
      rebuildWait = kResonatorRebuildInterval;
    } else if (rebuildPending && rebuildWait == 0) {
      rebuildPending = false;
      const float step = resonatorKnobStep(mode);
      if (p != lastPitch || fabsf(s - lastStructure) > step ||
          resonatorZone(s) != resonatorZone(lastStructure) ||
          fabsf(d - lastDamping) > step) {
        updateCoefficients(p, s, d, dt);
        rebuildWait = kResonatorRebuildInterval;
      }
    }

    // Internal exciter: a short noise burst rings the bank with nothing
    // patched into the audio input.
    float burst = 0.0f;
    if (exciteEnv > 0.001f) {
      noisePhase += noiseStep;
      if (noisePhase >= 1.0f) {
        noisePhase -= 1.0f;
        noiseHeld = noise1f(rng);
      }
      burst = noiseHeld * burstGain * exciteEnv;
      exciteEnv *= exciteCoef;
    }
    const float drive = in + burst;

    float wetSig = 0.0f;
    switch (mode) {
      case RESONATOR_COMB: {
        float fb = 0.86f + 0.135f * d;
        if (dampGate) fb *= 0.4f;
        for (int i = 0; i < kResonatorCombs; i++) {
          const float echo = seg[i].read(loopDelay[i]);
          loopLp[i] = fdenorm(loopLp[i] + (echo - loopLp[i]) * combLpCoef);
          seg[i].write(softSat(drive + loopLp[i] * fb));
          wetSig += echo;
        }
        wetSig *= (1.5f / (float)kResonatorCombs);
        break;
      }
      case RESONATOR_SYMPATHETIC: {
        float fb = 0.95f + 0.0495f * d;
        if (dampGate) fb *= 0.3f;
        float sympSum = 0.0f, mainOut = 0.0f;
        for (int i = 0; i < kResonatorStrings; i++) {
          const float out = seg[i].read(loopDelay[i]);
          // In-loop damping filter (string brightness) + feedback.
          loopLp[i] = fdenorm(loopLp[i] + (out - loopLp[i]) * stringLpCoef);
          // The driven string takes the input full-strength; the sympathetic
          // strings hear it (and each strike) quietly.
          const float inGain = (i == 0) ? 0.8f : 0.12f;
          seg[i].write(softSat(drive * inGain + loopLp[i] * fb));
          if (i == 0) mainOut = out;
          else sympSum += out;
        }
        wetSig = mainOut * 0.9f + sympSum * 0.3f;
        break;
      }
      case RESONATOR_MODAL:
      default: {
        const float bankIn = in * modalInScale + burst;
        for (int i = 0; i < kResonatorModes; i++) {
          if (!modalActive[i]) continue;
          ResonatorSvf& m = modal[i];
          if (dampGate) {  // bleed the filter state for a fast ring-down
            m.ic1 *= chokeCoef;
            m.ic2 *= chokeCoef;
          }
          const float g = 1.0f / (1.0f + 0.25f * (float)i);
          wetSig += m.process(bankIn * g) * g;
          m.ic1 = fdenorm(m.ic1);
          m.ic2 = fdenorm(m.ic2);
        }
        wetSig *= 0.7f;
        break;
      }
    }

    wetSig = softSat(wetSig);
    const float mag = fabsf(wetSig);
    energy += (mag - energy) * onePoleCoef(6.0f, dt);
    // In silence the LED level would decay into the subnormal range and stay
    // there. Near its input it snaps to it; the error is below 1e-6.
    if (fabsf(mag - energy) < 1e-6f) energy = mag;

    return in + (wetSig - in) * w;
  }
};

}  // namespace sc
