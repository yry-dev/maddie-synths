#pragma once

// Tiny Tides rules — the shared core of the Tiny Tides module.
//
// Used by:
//   - firmwares/hagiwo-mod2/mod2-tides/mod2-tides.ino  (through its tides.h)
//   - rack-plugins/src/mod2-tides.cpp
//   - web/modules/mod2-tides.cpp                       (the web module, compiled to wasm)
//
// The slope generator itself is Mutable Instruments' tides2
// PolySlopeGenerator. It lives in the external TIDES library, which this repo
// does not vendor, so this file cannot hold it. This file holds the rules
// that the three targets put around the generator, so each rule has one home:
//   - tidesKnobHz() and tidesNormalizedFreq(): the frequency knob's range and
//     the cycles-per-sample value that Render() takes.
//   - tidesShiftForOutputMode() and tidesMixForOutputMode(): how one OUT jack
//     stands in for the four outputs of the original module.
//   - tidesNextOutputMode(): the button's step.
//
// The numbers for the output mode, the ramp mode and the range are the
// values of tides::OutputMode, tides::RampMode and tides::Range. This file
// may not include the TIDES headers, so each target that has them puts
// SC_TIDES_ASSERT_ENUMS(tides) after its includes: the build then fails if
// the library's numbers ever move.
//
// Pure C++: depends only on sc_math.h. No Arduino / Rack / Pico SDK, and no
// Mutable Instruments header.
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. These rules were written for maddie synths; they wrap, and hold no
// code from, the Mutable Instruments tides2 sources (Copyright (c) Émilie
// Gillet, MIT License).

#include "sc_math.h"

namespace sc {

// Output mode: which of the generator's four channels reach the one OUT jack.
constexpr int kTidesOutputGates       = 0;
constexpr int kTidesOutputAmplitudes  = 1;
constexpr int kTidesOutputPhases      = 2;
constexpr int kTidesOutputFrequencies = 3;
constexpr int kTidesOutputModeCount   = 4;

// Ramp mode.
constexpr int kTidesRampAd        = 0;
constexpr int kTidesRampLooping   = 1;
constexpr int kTidesRampAr        = 2;
constexpr int kTidesRampModeCount = 3;

// Range. The firmware always uses Audio; Control is a Rack menu extension.
constexpr int kTidesRangeControl = 0;
constexpr int kTidesRangeAudio   = 1;
constexpr int kTidesRangeCount   = 2;

// The firmware's boot state.
constexpr int kTidesDefaultOutputMode = kTidesOutputAmplitudes;
constexpr int kTidesDefaultRampMode   = kTidesRampLooping;
constexpr int kTidesDefaultRange      = kTidesRangeAudio;

// The generator renders in blocks of this many samples on every target.
constexpr int kTidesBlockSize = 16;

// The frequency knob (POT3): 20 Hz at 0 up to 2000 Hz at 1.
constexpr float kTidesFreqMinHz   = 20.0f;
constexpr float kTidesFreqRangeHz = 1980.0f;

// The Control range divides the frequency by this, so the knob spans about
// 0.16 to 15.6 Hz.
constexpr float kTidesControlDiv = 128.0f;

// Render() takes the frequency in cycles per sample, inside these limits.
constexpr float kTidesNormFreqMin = 0.0001f;
constexpr float kTidesNormFreqMax = 0.25f;

inline float tidesKnobHz(float freq01) {
  return kTidesFreqMinHz + kTidesFreqRangeHz * freq01;
}

// Hz to cycles per sample, kept inside the limits of Render(). `dt` is
// 1 / sampleRate. The Control range divides the frequency first.
// The frequency can include a CV, so a NaN becomes the top limit and cannot
// reach the generator.
inline float tidesNormalizedFreq(float hz, int range, float dt) {
  if (range == kTidesRangeControl) hz /= kTidesControlDiv;
  return clampNanHi(hz * dt, kTidesNormFreqMin, kTidesNormFreqMax);
}

// The shift value handed to Render() for each output mode. The module has one
// OUT jack, so each mode taps or mixes the four channels (see
// tidesMixForOutputMode); the shift is fixed per mode so that the tap or mix
// sounds right. Render() maps shift 0..1 to -1..+1, and each mode uses it in
// its own way:
//   Gates       the shift only scales channel 0, which this mode does not
//               tap, so 1.0 does no harm.
//   Amplitudes  the channels crossfade on an index of |internal shift| * 5.1.
//               Channel 0 peaks when that index is 1.0, which is shift 0.598.
//               (0.5 mutes channel 0.)
//   Phases      the shift spreads the channel phases by internal/3 each.
//               0.875 gives quarter-phase offsets, the widest stack.
//   Frequencies the shift picks the frequency-ratio table row,
//               round(shift * 20). 0.7 gives row 14, the C-E-G-C chord.
inline float tidesShiftForOutputMode(int mode) {
  switch (mode) {
    case kTidesOutputGates:      return 1.0f;
    case kTidesOutputAmplitudes: return 0.598f;
    case kTidesOutputPhases:     return 0.875f;
    default:                     return 0.7f;
  }
}

// One OUT jack in place of four. On the original module the four channels
// have a jack each, and the output modes sound very different. On channel 0
// alone the modes sound almost the same, so each mode taps or mixes the
// channels that make it distinct:
//   Gates       channel 1: the ramp before shaping (a bright saw when it
//               loops at audio rate; the gate wave in AD and AR).
//   Amplitudes  channel 0: the classic shaped slope.
//   Phases      the four quarter-phase copies mixed: a comb or chorus.
//   Frequencies the four ratio channels mixed: a C-E-G-C chord.
// The mix gains keep the summed peaks near +/-1. The caller clips the result.
inline float tidesMixForOutputMode(int mode, float c0, float c1, float c2, float c3) {
  switch (mode) {
    case kTidesOutputGates:       return c1;
    case kTidesOutputPhases:      return 0.4f * (c0 + c1 + c2 + c3);
    case kTidesOutputFrequencies: return 0.3f * (c0 + c1 + c2 + c3);
    default:                      return c0;
  }
}

// A short press of the button steps the output mode and wraps.
inline int tidesNextOutputMode(int mode) {
  return (mode + 1) % kTidesOutputModeCount;
}

}  // namespace sc

// Fails the build if the TIDES library's enum values differ from the numbers
// above. `ns` is the library's namespace: SC_TIDES_ASSERT_ENUMS(tides).
#define SC_TIDES_ASSERT_ENUMS(ns)                                                                 \
  static_assert(sc::kTidesOutputGates == ns::OUTPUT_MODE_GATES, "tides output mode");              \
  static_assert(sc::kTidesOutputAmplitudes == ns::OUTPUT_MODE_AMPLITUDE, "tides output mode");     \
  static_assert(sc::kTidesOutputPhases == ns::OUTPUT_MODE_SLOPE_PHASE, "tides output mode");       \
  static_assert(sc::kTidesOutputFrequencies == ns::OUTPUT_MODE_FREQUENCY, "tides output mode");    \
  static_assert(sc::kTidesRampAd == ns::RAMP_MODE_AD, "tides ramp mode");                          \
  static_assert(sc::kTidesRampLooping == ns::RAMP_MODE_LOOPING, "tides ramp mode");                \
  static_assert(sc::kTidesRampAr == ns::RAMP_MODE_AR, "tides ramp mode");                          \
  static_assert(sc::kTidesRangeControl == ns::RANGE_CONTROL, "tides range");                       \
  static_assert(sc::kTidesRangeAudio == ns::RANGE_AUDIO, "tides range")
