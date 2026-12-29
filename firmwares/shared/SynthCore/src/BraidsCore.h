#pragma once

// Tiny Braids rules — the shared core of the Tiny Braids module.
//
// Used by:
//   - firmwares/hagiwo-mod2/mod2-braids/mod2-braids.ino  (through its braids.h)
//   - rack-plugins/src/mod2-braids.cpp
//   - web/modules/mod2-braids.cpp                        (the web module, compiled to wasm)
//
// The oscillator itself is Mutable Instruments' braids::MacroOscillator. It
// lives in the external BRAIDS library, which this repo does not vendor, so
// this file cannot hold it. This file holds the rules that the three targets
// put around the oscillator, so each rule has one home:
//   - braidsEngineClass(): which engines a trigger strikes, which follow the
//     gate, and which run all the time behind the envelope.
//   - BraidsEnvelope: the attack and release envelope of the continuous
//     engines.
//   - braidsPitch(), braidsParam() and braidsNextEngine(): the knob and
//     button mapping of the Rack module and the web module. The firmware
//     maps its own ADC readings, because its pitch pot and CV share a pin.
//
// An engine number is a value of braids::MacroOscillatorShape. This file may
// not include the BRAIDS headers, so each target that has them puts
// SC_BRAIDS_ASSERT_SHAPES(braids) after its includes: the build then fails if
// the library's numbers ever move.
//
// Pure C++: depends only on sc_math.h. No Arduino / Rack / Pico SDK, and no
// Mutable Instruments header.
//
// License:
// GNU General Public License v3.0. This core is NOT under the MIT terms of
// the other cores; see "Carve-out: `src/BraidsCore.h`" in LICENSE.md in this
// library. The engine classes and the envelope come from the MOD2 Braids
// firmware, firmwares/hagiwo-mod2/mod2-braids/ (braids.h), which is GPLv3:
//   Copyright (c) 2025 blueprint@poetaster.de
//   Copyright (c) 2026 Madelyn Yeary (this core, and the knob and button
//   mapping)
// The notice lives at firmwares/hagiwo-mod2/mod2-braids/LICENSE.md and the
// full text at LICENSES/GPL-3.0.txt in the repo root. Every program that
// includes this file is under GPLv3 as a whole when someone distributes it.
// This file holds no code from the Mutable Instruments Braids sources
// (Copyright (c) Émilie Gillet, MIT License); it only wraps them.

#include "sc_math.h"

namespace sc {

// Engine numbers that the rules below name. Engines 28..36 are the physical
// models and the drums, in one run.
constexpr int kBraidsShapeVowel             = 22;
constexpr int kBraidsShapeVowelFof          = 23;
constexpr int kBraidsShapePlucked           = 28;
constexpr int kBraidsShapeSnare             = 36;
constexpr int kBraidsShapeParticleNoise     = 45;
constexpr int kBraidsShapeDigitalModulation = 46;
// How many engines there are; the last one (47) is the Question Mark.
constexpr int kBraidsShapeCount = 48;

// The oscillator renders in blocks of this many samples on every target.
constexpr int kBraidsBlockSize = 32;

// How an engine answers the trigger input.
enum BraidsEngineClass : uint8_t {
  // A rising edge strikes the engine, and it gets no envelope: Plucked,
  // Bowed, Blown, Fluted, Struck bell, Struck drum, Kick, Cymbal, Snare,
  // Particle noise and Digital modulation. The struck ones decay by
  // themselves; Bowed, Blown, Fluted, Cymbal and the last two sound all the
  // time.
  BRAIDS_ENGINE_PERCUSSIVE,
  // The engine reads the gate from its sync input: Vowel and Vowel FOF.
  BRAIDS_ENGINE_GATED,
  // The engine sounds all the time. BraidsEnvelope shapes its level.
  BRAIDS_ENGINE_CONTINUOUS,
};

inline BraidsEngineClass braidsEngineClass(int shape) {
  if ((shape >= kBraidsShapePlucked && shape <= kBraidsShapeSnare) ||
      shape == kBraidsShapeParticleNoise || shape == kBraidsShapeDigitalModulation)
    return BRAIDS_ENGINE_PERCUSSIVE;
  if (shape == kBraidsShapeVowel || shape == kBraidsShapeVowelFof)
    return BRAIDS_ENGINE_GATED;
  return BRAIDS_ENGINE_CONTINUOUS;
}

// Keep an engine number inside 0..kBraidsShapeCount-1.
inline int braidsClampEngine(int engine) {
  return engine < 0 ? 0 : (engine >= kBraidsShapeCount ? kBraidsShapeCount - 1 : engine);
}

// The button of the Rack module and the web module steps through every
// engine and wraps. (The firmware's button stops before the Question Mark.)
inline int braidsNextEngine(int engine) {
  return (engine + 1) % kBraidsShapeCount;
}

// The envelope of the continuous engines. A rising edge of the gate opens
// it, a falling edge closes it, and step() moves the level once per rendered
// block. The steps are per block, not per second: about 67 ms of attack and
// 670 ms of release at 48 kHz with blocks of 32 samples, as in the firmware.
constexpr float kBraidsEnvAttackStep  = 0.01f;
constexpr float kBraidsEnvReleaseStep = 0.001f;

struct BraidsEnvelope {
  float level = 0.0f;
  float target = 0.0f;

  void reset() {
    level = 0.0f;
    target = 0.0f;
  }

  void open() { target = 1.0f; }
  void close() { target = 0.0f; }

  // Call once per block, after open() or close(). Returns the level to
  // multiply that block by.
  float step() {
    if (target > level) {
      level += kBraidsEnvAttackStep;
      if (level > target) level = target;
    } else {
      level -= kBraidsEnvReleaseStep;
      if (level < 0.0f) level = 0.0f;
    }
    return level;
  }
};

// The pitch knob spans MIDI notes 24..64, the firmware's POT3 range
// (pitch units 3072..8192).
constexpr float kBraidsPitchMinNote   = 24.0f;
constexpr float kBraidsPitchRangeNote = 40.0f;

// Knob (0..1) plus 1 V/oct CV to the oscillator's pitch units of 1/128
// semitone, inside what set_pitch() takes. A NaN on the CV gives the top
// pitch and does not reach the oscillator.
inline int16_t braidsPitch(float pitch01, float cvVolts) {
  const float note = kBraidsPitchMinNote + kBraidsPitchRangeNote * pitch01 + 12.0f * cvVolts;
  return (int16_t) clampNanHi(note * 128.0f, 0.0f, 16383.0f);
}

// A Timbre or Morph knob (0..1) to the oscillator's 0..32767 parameter.
inline int16_t braidsParam(float v01) {
  return (int16_t) (v01 * 32767.0f);
}

}  // namespace sc

// Fails the build if the BRAIDS library's engine numbers differ from the
// numbers above. `ns` is the library's namespace:
// SC_BRAIDS_ASSERT_SHAPES(braids). The five engines between Plucked and Snare
// are checked too, because braidsEngineClass() takes them as one run.
#define SC_BRAIDS_ASSERT_SHAPES(ns)                                                                  \
  static_assert(sc::kBraidsShapeVowel == ns::MACRO_OSC_SHAPE_VOWEL, "braids engine");                 \
  static_assert(sc::kBraidsShapeVowelFof == ns::MACRO_OSC_SHAPE_VOWEL_FOF, "braids engine");          \
  static_assert(sc::kBraidsShapePlucked == ns::MACRO_OSC_SHAPE_PLUCKED, "braids engine");             \
  static_assert(sc::kBraidsShapePlucked + 1 == ns::MACRO_OSC_SHAPE_BOWED, "braids engine");           \
  static_assert(sc::kBraidsShapePlucked + 2 == ns::MACRO_OSC_SHAPE_BLOWN, "braids engine");           \
  static_assert(sc::kBraidsShapePlucked + 3 == ns::MACRO_OSC_SHAPE_FLUTED, "braids engine");          \
  static_assert(sc::kBraidsShapePlucked + 4 == ns::MACRO_OSC_SHAPE_STRUCK_BELL, "braids engine");     \
  static_assert(sc::kBraidsShapePlucked + 5 == ns::MACRO_OSC_SHAPE_STRUCK_DRUM, "braids engine");     \
  static_assert(sc::kBraidsShapePlucked + 6 == ns::MACRO_OSC_SHAPE_KICK, "braids engine");            \
  static_assert(sc::kBraidsShapePlucked + 7 == ns::MACRO_OSC_SHAPE_CYMBAL, "braids engine");          \
  static_assert(sc::kBraidsShapeSnare == ns::MACRO_OSC_SHAPE_SNARE, "braids engine");                 \
  static_assert(sc::kBraidsShapeParticleNoise == ns::MACRO_OSC_SHAPE_PARTICLE_NOISE, "braids engine"); \
  static_assert(sc::kBraidsShapeDigitalModulation == ns::MACRO_OSC_SHAPE_DIGITAL_MODULATION,          \
                "braids engine");                                                                     \
  static_assert(sc::kBraidsShapeCount == ns::MACRO_OSC_SHAPE_LAST, "braids engine count")
