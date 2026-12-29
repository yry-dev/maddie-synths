// License:
// GPLv3, (c) 2025 — see LICENSE.md in this directory. Part of the Mutable
// Instruments Tides port (based on mi_Ugens by Volker Boehm); the upstream MI
// sources are MIT. GPLv3 carries conditions the CC0 modules in this repo do
// not: the notice and source-availability terms travel with every copy.

// tides.h - Tides DSP engine for MOD2
// Based on Mutable Instruments Tides2 PolySlopeGenerator

#pragma once

#include <STMLIB.h>
#include <TIDES.h>
// Shared Tiny Tides rules (also used by the Rack module and the web module):
// the frequency range, and how one OUT jack stands in for Tides' four outputs.
#include <TidesCore.h>

// TidesCore.h names the library's modes by number; fail the build if they move.
SC_TIDES_ASSERT_ENUMS(tides);

// Block size for audio processing
#define BLOCK_SIZE sc::kTidesBlockSize

// Mode names for debug output
const char* outputModeNames[] = {"GATES", "AMPLITUDES", "PHASES", "FREQUENCIES"};
const char* rampModeNames[] = {"AD", "LOOPING", "AR"};

// DSP parameters (directly set from controls)
float freq_in = 440.0f;      // Frequency in Hz (default A4)
float shape_in = 0.5f;       // Shape parameter 0-1
float slope_in = 0.5f;       // Slope parameter 0-1
float smooth_in = 0.5f;      // Smoothness parameter 0-1
float trigger_in = 0.0f;     // Trigger input 0-1 (gate for envelope modes)
int output_mode_in = 1;      // Output mode: 0=GATES, 1=AMPLITUDES, 2=PHASES, 3=FREQUENCIES
int ramp_mode_in = 1;        // Ramp mode: 0=AD, 1=LOOPING, 2=AR
int range_in = 1;            // Range: 0=CONTROL (slow LFO), 1=AUDIO (audible)

// Trigger edge detection (like braids)
bool last_trigger = false;

// Smoothed parameters for zipper-free control
float freq_smooth = 440.0f;
float shape_smooth = 0.5f;
float slope_smooth = 0.5f;
float smooth_smooth = 0.5f;

// Smoothing coefficient (lower = smoother, more latency)
const float SMOOTH_COEFF = 0.02f;

// Gate state tracking
stmlib::GateFlags previous_gate_flags = stmlib::GATE_FLAG_LOW;

// The hardware has a single jack, so each output mode "emulates" Tides' four
// outputs: Render() gets a shift value that is fixed per mode
// (sc::tidesShiftForOutputMode), and the conversion loop below taps or mixes
// the channels (sc::tidesMixForOutputMode). TidesCore.h holds both rules and
// explains each number.

// Voice structure
struct Voice {
  tides::PolySlopeGenerator poly_slope_generator;
  int16_t buffer[BLOCK_SIZE];  // 16-bit signed for PWMAudio
};

Voice voices[1];

// Initialize voices
void initVoices() {
  voices[0].poly_slope_generator.Init();

  // Clear buffer
  for (int i = 0; i < BLOCK_SIZE; i++) {
    voices[0].buffer[i] = 0;
  }
}

// Update Tides audio - called from main loop when buffer needs refill
void updateTidesAudio() {
  // Smooth parameters to avoid zipper noise
  freq_smooth += SMOOTH_COEFF * (freq_in - freq_smooth);
  shape_smooth += SMOOTH_COEFF * (shape_in - shape_smooth);
  slope_smooth += SMOOTH_COEFF * (slope_in - slope_smooth);
  smooth_smooth += SMOOTH_COEFF * (smooth_in - smooth_smooth);

  // Output buffer
  tides::PolySlopeGenerator::OutputSample out[BLOCK_SIZE];

  // Convert frequency to normalized form (cycles per sample), clamped to
  // what Tides accepts (0.0001 to 0.25). The range is always AUDIO here, so
  // the core applies no divisor.
  const float normalized_freq =
      sc::tidesNormalizedFreq(freq_smooth, range_in, 1.0f / (float)SAMPLERATE);

  // Build gate flags array
  stmlib::GateFlags gate_flags[BLOCK_SIZE];
  bool gate_high = (trigger_in > 0.5f);

  for (int i = 0; i < BLOCK_SIZE; i++) {
    gate_flags[i] = stmlib::ExtractGateFlags(previous_gate_flags, gate_high);
    previous_gate_flags = gate_flags[i];
  }

  // Render the poly slope generator. Shift is fixed per output mode so the
  // single OUT1 channel stays at full level (see TidesCore.h).
  voices[0].poly_slope_generator.Render(
    static_cast<tides::RampMode>(ramp_mode_in),
    static_cast<tides::OutputMode>(output_mode_in),
    static_cast<tides::Range>(range_in),
    normalized_freq,
    slope_smooth,        // pw / slope parameter
    shape_smooth,        // shape parameter
    smooth_smooth,       // smoothness parameter
    sc::tidesShiftForOutputMode(output_mode_in),
    gate_flags,
    nullptr,             // no external ramp input
    out,
    BLOCK_SIZE
  );

  // Convert to 16-bit signed for PWMAudio. Channels are normalized floats
  // (roughly -1..+1 after folding), so full scale is *32768 with a saturating
  // clip, as in poetaster's TidesEngineScarp reference.
  //
  // Single-jack multi-output emulation: each mode taps or mixes the channels
  // that make it distinct (sc::tidesMixForOutputMode, in TidesCore.h). The mix
  // gains keep summed peaks near ±1; rare overshoots hit the clip.
  for (int i = 0; i < BLOCK_SIZE; i++) {
    const float* c = out[i].channel;
    const float s = sc::tidesMixForOutputMode(output_mode_in, c[0], c[1], c[2], c[3]);
    voices[0].buffer[i] = stmlib::Clip16(static_cast<int32_t>(s * 32768.0f));
  }
}
