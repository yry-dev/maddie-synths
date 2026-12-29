#pragma once

// VCO voice — six-waveform oscillator with PolyBLEP anti-aliasing.
//
// Used by:
//   - firmwares/hagiwo-mod2/mod2-vco/mod2-vco.ino  (ISR-driven, ~36.6 kHz, RP2350 FPU)
//   - rack-plugins/src/mod2-vco.cpp                 (live synthesis at host sample rate)
//   - web/modules/mod2-vco.cpp                      (the web module, compiled to wasm)
//
// Waveforms: 0 Sine | 1 Triangle | 2 Square | 3 Saw | 4 FM-4x | 5 FM-2x.
// PolyBLEP corrects the Square and Saw discontinuities, and the step that a
// sync makes in any wave. FM uses sinf for
// both modulator and carrier (closed-form; no table required).
//
// The core file also holds the rules the three targets share: vcoPot3() maps
// POT3 to a pitch offset or an FM depth, by wave; vcoBaseFreq() maps POT2 to the
// base pitch; vcoNextOctave() steps the button's octave shift; vcoOctaveLed()
// gives the LED brightness for an octave shift; VcoCore::in1() applies the IN1
// jack in its two modes (sync and gate).
//
// Caller sets `freq`, `waveIndex`, `fmAmount`, then calls process(dt) once
// per sample where dt is 1/sampleRate. Phase is internally normalised to
// 0..1 so the math is sample-rate independent.
//
// IN1 (an addition; HAGIWO's firmware does not use the jack). In sync mode a
// rising edge restarts the wave at phase 0 (hard sync), and a BLEP correction
// band-limits the step that the restart makes. In gate mode the output sounds
// while IN1 is high, with a short gain ramp at each gate edge. The caller
// finds the level and the rising edge, then calls in1() once per sample
// before process(). With the gate high and no sync, process() gives the same
// samples as it did before IN1 had a function.
//
// Pure C++: depends only on sc_math.h / <math.h>. No Arduino / Rack / Pico SDK.
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. Derived from firmwares/hagiwo-mod2/mod2-vco/mod2-vco.ino,
// HAGIWO's CC0 1.0 firmware; CC0 places no conditions on derivative works.

#include "sc_math.h"

namespace sc {

// Wave selector matching the firmware's A0 ADC thresholds.
// Pass pot as normalised 0..1 (firmware: analogRead(A0) / 1023.f).
inline uint8_t vcoWaveSelect(float pot01) {
    if (pot01 <  32.0f / 1023.0f) return 0;  // Sine
    if (pot01 < 248.0f / 1023.0f) return 1;  // Triangle
    if (pot01 < 514.0f / 1023.0f) return 2;  // Square
    if (pot01 < 720.0f / 1023.0f) return 3;  // Saw
    if (pot01 < 926.0f / 1023.0f) return 4;  // FM 4×
    return 5;                                 // FM 2×
}

// POT3 (the bottom knob) has one of two roles. The wave decides which:
//   - Waves 0..3 (sine, triangle, square, saw): pitch offset in octaves,
//     -kVcoPot3SpanOct at pot 0 up to 0 (no offset) at pot 1. FM depth is 0
//     (these waves do not use it).
//   - Waves 4..5 (FM 4×, FM 2×): FM depth, 0 rad at pot 0 up to
//     kVcoFmMaxRad at pot 1. The pitch offset is 0, the same pitch as POT3
//     at its no-offset end in a plain wave.
// Pass pot01 as 0..1 with clockwise = higher. The firmware must invert its
// A2 reading first, because the hardware inverts that path. The helper keeps
// no state, so a wave change with the pot at rest cannot leave a stale value.
// A NaN pot value reads as 0, so it cannot reach the core's low-pass state.
//
// The span is the firmware's A2 scale, 8.3 × 33/55 = about 4.98 octaves
// across the full ADC range. The firmware multiplies the pitch offset by its
// own TUNE_CAL; Rack and the web module do not.
constexpr float kVcoPot3SpanOct = 8.3f * (33.0f / 55.0f);
constexpr float kVcoFmMaxRad    = 4.0f;

struct VcoPot3 {
    float pitchOct;  // pitch offset in octaves (0 or negative)
    float fmRad;     // FM depth in radians (VcoCore::fmAmount)
};

inline VcoPot3 vcoPot3(uint8_t waveIndex, float pot01) {
    // Comparisons, not clampf: clampf passes a NaN through.
    const float p = (pot01 > 0.0f) ? (pot01 < 1.0f ? pot01 : 1.0f) : 0.0f;
    VcoPot3 r;
    if (waveIndex >= 4) {
        r.pitchOct = 0.0f;
        r.fmRad    = p * kVcoFmMaxRad;
    } else {
        r.pitchOct = (p - 1.0f) * kVcoPot3SpanOct;
        r.fmRad    = 0.0f;
    }
    return r;
}

// The tune pot (POT2) sets the base pitch: kVcoTuneMinHz at pot 0 up to
// kVcoTuneMinHz + kVcoTuneRangeHz at pot 1 (a 0..1 control, clockwise = higher).
constexpr float kVcoTuneMinHz   = 320.0f;
constexpr float kVcoTuneRangeHz = 90.0f;

inline float vcoBaseFreq(float tune01) {
    return kVcoTuneMinHz + kVcoTuneRangeHz * tune01;
}

// The button steps the octave shift 0, +1, +2, +3 and then back to 0.
inline uint8_t vcoNextOctave(uint8_t octShift) {
    return (octShift + 1) & 3;
}

// The LED shows the octave shift by brightness: off at 0, then 1/3, 2/3 and
// full at +3.
inline float vcoOctaveLed(uint8_t octShift) {
    return (octShift & 3) / 3.0f;
}

// The two modes of the IN1 jack. Sync is the default: an unpatched IN1 reads
// low, and gate mode would then give silence.
enum VcoIn1Mode : uint8_t {
    VCO_IN1_SYNC = 0,  // a rising edge restarts the wave
    VCO_IN1_GATE = 1,  // the output sounds while IN1 is high
};

// A long press of the firmware's button changes the IN1 mode.
inline uint8_t vcoNextIn1Mode(uint8_t mode) {
    return (mode == VCO_IN1_SYNC) ? VCO_IN1_GATE : VCO_IN1_SYNC;
}

// The gate ramps the output gain between 0 and 1 in this time, at each gate
// edge, so that the gate does not click.
constexpr float kVcoGateRampSec = 0.003f;

// How long ago a rising input crossed `thresholdV`, in samples (0..1), from
// the voltage one sample before (prevV) and the voltage now (v). It assumes a
// straight line between the two samples. This is the `offset` that
// VcoCore::sync() takes. No rise, or a NaN, gives 0.
inline float vcoSyncOffset(float prevV, float v, float thresholdV) {
    const float rise = v - prevV;
    if (!(rise > 0.0f)) return 0.0f;
    const float off = (v - thresholdV) / rise;
    return (off > 0.0f) ? (off < 1.0f ? off : 1.0f) : 0.0f;
}

// PolyBLEP discontinuity residual. t and dt are both normalised (0..1 per
// period). Matches the firmware's inline polyBLEP helper.
inline float polyBLEP(float t, float dt) {
    if (t < dt)          { float x = t / dt;            return  x + x - x*x - 1.0f; }
    if (t > 1.0f - dt)   { float x = (t - 1.0f) / dt;  return  x*x + x + x + 1.0f; }
    return 0.0f;
}

// Six-waveform VCO core.  All signal synthesis lives here; platform I/O and
// volatile bookkeeping stay in the firmware / Rack wrapper.
struct VcoCore {
    float   freq      = 320.0f;  // oscillator frequency (Hz)
    uint8_t waveIndex = 0;       // 0..5 (use vcoWaveSelect to map a pot)
    float   fmAmount  = 2.0f;    // FM phase-modulation depth (radians)

    // IN1 gate level. While it is false the output ramps to silence and stays
    // there; the oscillator keeps running. Leave it true when IN1 is not a gate.
    bool    gate      = true;

    // True: band-limit the step that a sync makes. False leaves the step as it
    // is; scripts/_check_vco_sync.cpp uses that to measure what the correction
    // removes. Nothing else sets it.
    bool    syncBandLimit = true;

    void reset() {
        phase     = 0.0f;
        lpState   = 0.0f;
        syncState = 0;
        gateGain  = gate ? 1.0f : 0.0f;
    }

    // Hard sync: restart the wave at phase 0. Only the phase changes; the
    // low-pass state stays. Call it before process() for the sample at which
    // the caller saw the rising edge. `offset` is how long ago the edge fell,
    // in samples (0..1); a caller that cannot tell (a digital pin) passes 0.
    //
    // The restart takes effect one sample late. The correction for a step
    // changes the sample before the step and the sample after it, and the
    // sample before a restart with no delay has already gone out. The delay is
    // the same for each edge (27 us at 36.6 kHz), so it adds no jitter.
    void sync(float offset = 0.0f) {
        // Comparisons, not clampf: clampf passes a NaN through.
        syncReqOffset = (offset > 0.0f) ? (offset < 1.0f ? offset : 1.0f) : 0.0f;
        syncState |= kSyncRequested;
    }

    // Apply the IN1 jack, once per sample, before process(). `high` is the
    // level, `rose` is true on the sample of a rising edge, and `offset` is as
    // in sync(). Sync mode: an edge restarts the wave and the level does
    // nothing. Gate mode: the level gates the output and an edge does not
    // restart the wave.
    void in1(uint8_t mode, bool high, bool rose, float offset = 0.0f) {
        if (mode == VCO_IN1_GATE) {
            gate = high;
        } else {
            gate = true;
            if (rose) sync(offset);
        }
    }

    // Render one sample and advance by dt seconds. Returns audio in -1..+1.
    // Firmware: call with dt = the sample period in seconds (computed once in setup).
    // VCV Rack: call with args.sampleTime.
    float process(float dt) {
        const float dp = freq * dt;   // phase increment per sample

        float s;
        if (syncState != 0) {
            s = syncSample(dp);       // the two samples around a restart
        } else {
            const float t = phase;    // normalised phase 0..1
            s = withEdgeBlep(wave(t), t, dp);
        }

        // One-pole RC low-pass — matches firmware LP_ALPHA (0.18). Softens
        // residual alias / PWM texture, identical math in both platforms.
        lpState += (s - lpState) * 0.18f;

        // Advance and wrap phase accumulator.
        phase += dp;
        phase -= floorf(phase);

        // Gate ramp: a straight line, kVcoGateRampSec from end to end at any
        // sample rate. With the gate held high the gain stays 1 and the output
        // is the low-pass state itself.
        if (gate) {
            if (gateGain < 1.0f) gateGain = fminf(gateGain + dt / kVcoGateRampSec, 1.0f);
        } else {
            if (gateGain > 0.0f) gateGain = fmaxf(gateGain - dt / kVcoGateRampSec, 0.0f);
        }
        return (gateGain == 1.0f) ? lpState : lpState * gateGain;
    }

private:
    static constexpr uint8_t kSyncRequested = 1;  // sync() came; the restart is next sample
    static constexpr uint8_t kSyncDue       = 2;  // the restart is this sample

    // The wave at phase t (0..1) with no edge correction.
    float wave(float t) const {
        switch (waveIndex) {
            case 0:  // Sine — closed-form replaces firmware LUT + interpolation
                return sinf(kTwoPi * t);
            case 1:  // Triangle: −1 at t=0, +1 at t=0.5, −1 at t=1
                return 1.0f - 4.0f * fabsf(t - 0.5f);
            case 2:  // Square
                return (t < 0.5f) ? 1.0f : -1.0f;
            case 3:  // Saw
                return 2.0f * t - 1.0f;
            case 4: {  // FM — modulator at 4× carrier freq
                float mod = sinf(kTwoPi * t * 4.0f);
                return sinf(kTwoPi * t + fmAmount * mod);
            }
            default: {  // FM — modulator at 2× carrier freq (waveIndex == 5)
                float mod = sinf(kTwoPi * t * 2.0f);
                return sinf(kTwoPi * t + fmAmount * mod);
            }
        }
    }

    // Add the PolyBLEP for the wave's own edges to the sample s: both edges
    // of the square and the wrap of the saw. The other waves have no edge.
    // The terms go on one at a time, in this order, so that the result is the
    // same float as before the sync was added.
    float withEdgeBlep(float s, float t, float dp) const {
        if (waveIndex == 2) {
            s += polyBLEP(t, dp);
            s -= polyBLEP(fmodf(t + 0.5f, 1.0f), dp);  // falling edge at t=0.5
        } else if (waveIndex == 3) {
            s -= polyBLEP(t, dp);
        }
        return s;
    }

    // One sample next to a restart. A request for a sync at sample n (the edge
    // fell `offset` samples before n) restarts the wave 1 - offset samples
    // after n: sample n still plays the old wave, and sample n + 1 plays the
    // new wave, `offset` samples after its phase 0.
    //
    // The restart is a step of height h = wave(0) - (the old wave at the
    // restart). The two-sample polynomial BLEP of polyBLEP() corrects it: for
    // a step of height h, a sample that is `a` samples before the step gets
    // +h/2 * (1 - a)^2, and a sample that is `x` samples after it gets
    // -h/2 * (1 - x)^2. All six waves can have a step here, not only square
    // and saw.
    //
    // Sine, triangle and the FM waves also get a corner at the restart: the
    // slope changes by m per sample. A step correction alone leaves most of
    // their aliasing, so they get the matching corner correction (a BLAMP):
    // +m/6 * (1 - a)^3 before and +m/6 * (1 - x)^3 after. Square and saw have
    // the same slope on both sides of a restart, so they need none.
    //
    // The wave's own edges need care in these two samples. An edge that the
    // old wave reaches before the restart is real: it gets its correction
    // before (sample n) and after (sample n + 1, from syncCarry). An edge that
    // the old wave would reach after the restart never comes, so it gets no
    // correction. Phase 0 of the new wave is the restart, not a wrap, so
    // sample n + 1 skips the usual after-the-edge correction.
    float syncSample(float dp) {
        const bool due = (syncState & kSyncDue) != 0;
        const bool req = (syncState & kSyncRequested) != 0;
        syncState = req ? kSyncDue : 0;

        if (due) phase = syncDueOffset * dp;
        const float t = phase;
        float s = wave(t);

        if (!syncBandLimit) {
            // The uncorrected restart, kept for the alias measure.
            s = withEdgeBlep(s, t, dp);
            if (req) syncDueOffset = syncReqOffset;
            return s;
        }

        // The old wave runs until `untilSync` samples after this sample.
        const float untilSync = 1.0f - syncReqOffset;
        const float phaseAtSync = t + untilSync * dp;  // not wrapped
        float carry = 0.0f;

        // The wave's own edges: the square steps +2 at phase 0 (= 1) and -2 at
        // phase 0.5; the saw steps -2 at phase 0 (= 1). The other waves have none.
        const int edges = (waveIndex == 2) ? 2 : (waveIndex == 3) ? 1 : 0;
        for (int i = 0; i < edges; i++) {
            const float edgeAt = (i == 0) ? 1.0f : 0.5f;
            const float halfStep = (i == 0 && waveIndex == 2) ? 1.0f : -1.0f;  // h/2
            if (!due) {
                // An edge in the last sample: the usual correction after it.
                const float x = (t - (edgeAt - floorf(edgeAt))) / dp;
                if (x >= 0.0f && x < 1.0f) s -= halfStep * (1.0f - x) * (1.0f - x);
            }
            // An edge in the next sample: the usual correction before it,
            // unless a restart comes first.
            const float a = (edgeAt - t) / dp;
            if (a > 0.0f && a <= 1.0f && (!req || edgeAt <= phaseAtSync)) {
                s += halfStep * (1.0f - a) * (1.0f - a);
                carry -= halfStep * a * a;  // its other half, 1 - a samples after it
            }
        }

        if (due) s += syncCarry;

        if (req) {
            const float pOld = phaseAtSync - floorf(phaseAtSync);
            const float h = wave(0.0f) - wave(pOld);
            s     += 0.5f * h * syncReqOffset * syncReqOffset;
            carry -= 0.5f * h * untilSync * untilSync;
            if (waveIndex != 2 && waveIndex != 3) {
                // The corner. Slopes per sample, from the wave a quarter
                // sample before the restart and a quarter sample after it.
                const float quarter = 0.25f * dp;
                const float before  = pOld - quarter;
                const float slopeChange =
                    4.0f * ((wave(quarter) - wave(0.0f)) - (wave(pOld) - wave(before - floorf(before))));
                s     += slopeChange * syncReqOffset * syncReqOffset * syncReqOffset * (1.0f / 6.0f);
                carry += slopeChange * untilSync * untilSync * untilSync * (1.0f / 6.0f);
            }
            syncCarry     = carry;
            syncDueOffset = syncReqOffset;
        }
        return s;
    }

    float   phase         = 0.0f;
    float   lpState       = 0.0f;
    float   gateGain      = 1.0f;  // 0..1, follows `gate` along the ramp
    uint8_t syncState     = 0;     // kSyncRequested | kSyncDue
    float   syncReqOffset = 0.0f;  // offset of the sync that was requested
    float   syncDueOffset = 0.0f;  // offset of the restart that is due
    float   syncCarry     = 0.0f;  // corrections for the sample after the restart
};

}  // namespace sc
