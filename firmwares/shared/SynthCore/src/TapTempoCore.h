#pragma once

// Tap-tempo master clock — the shared timing engine of the TapTempo module.
//
// Used by:
//   - firmwares/hagiwo-mod1/mod1-tap-tempo/mod1-tap-tempo.ino  (millis() taps -> digitalWrite outs)
//   - rack-plugins/src/mod1-tap-tempo.cpp  (button/clock taps -> PulseGenerators)
//   - web/modules/mod1-tap-tempo.cpp  (per sample, dt from sample rate)
//
// Pure C++: depends only on sc_math.h. No Arduino / Rack / Pico SDK. float only,
// header-only, no heap, AVR-friendly (~tiny RAM footprint).
//
// UNITS: everything is in SECONDS and Hz. The engine is dt-driven: process(dt)
// advances the time since the last tap and one master phase (in *cycles*,
// wrapping at 1.0) and reports a rising trigger edge whenever an output should
// fire. Identical tempo behaviour at any sample / loop rate.
//
// The original Mod1 firmware measured tap spacing with millis() and scheduled
// each output by comparing absolute millisecond timestamps. Here that becomes:
//   - the core counts the seconds since the last tap (advanced by dt) and
//     keeps the last three tap intervals, so consistent loop/sample latency
//     cancels out. No time value grows without limit: a float sum of dt that
//     runs for minutes loses precision (at 48 kHz it ran 46% fast after
//     256 s and stopped after 512 s), so the core never keeps one,
//   - the tempo is the average of the last three tap intervals (as the firmware
//     averaged its last three press intervals),
//   - the 4x and multiply outputs are locked sub-divisions of the master phase
//     (the firmware re-synced them to the downbeat every period),
//   - the two divide ("period expansion") outputs count master downbeats and
//     fire on every Nth one. A float phase per output drifted against the
//     beat (0.27% fast at /16 and 48 kHz), because each step was very small
//     next to the phase and the rounding errors added up. A count cannot drift.
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. Derived from
// firmwares/hagiwo-mod1/mod1-tap-tempo/mod1-tap-tempo.ino, HAGIWO's CC0 1.0
// firmware; CC0 places no conditions on derivative works.

#include "sc_math.h"

namespace sc {

// Pot (0..1) -> integer rate factor {1,2,3,4,8,16}. Mirrors the firmware's
// getMultiplierFromPot ADC thresholds (170/340/510/680/850 over 0..1023), so
// firmware (pass adc/1023) and VCV Rack (pass the raw 0..1 knob) agree exactly.
inline uint8_t tapTempoFactorFromPot(float pot01) {
  if (pot01 < 170.0f / 1023.0f) return 1;
  if (pot01 < 340.0f / 1023.0f) return 2;
  if (pot01 < 510.0f / 1023.0f) return 3;
  if (pot01 < 680.0f / 1023.0f) return 4;
  if (pot01 < 850.0f / 1023.0f) return 8;
  return 16;
}

// True if advancing the master phase from `prev` to `cur` (where `cur` may have
// just wrapped back into [0,1)) crosses a k/n sub-boundary -- i.e. an
// n-pulses-per-period sub-clock should fire this step. A period roll-over always
// crosses the k=0 boundary, so every sub-clock fires on the downbeat. One edge
// per step (sample rate is assumed >> clock rate, as on both targets).
inline bool tapTempoSubEdge(float prev, float cur, uint8_t n, bool wrapped) {
  if (n == 0) return false;
  if (wrapped) return true;
  return (int)(cur * (float)n) != (int)(prev * (float)n);
}

// Count one master downbeat for a divide output; return true when `beats`
// reaches `factor`, and start counting again. The test is >=, not ==, so that a
// pot turned below the count already reached fires on the next downbeat.
inline bool tapTempoDivBeat(uint8_t& beats, uint8_t factor) {
  beats++;
  if (beats < factor) return false;
  beats = 0;
  return true;
}

// Trigger edges produced by one process() step. Each fX is true for the single
// step on which that output should emit a clock pulse; `beat` marks the master
// 1x downbeat (drives the panel LED). Pulse *width* is owned by the platform
// (firmware: 5ms digitalWrite; VCV: dsp::PulseGenerator).
struct TapTempoEdges {
  bool f1;    // 4x fixed sub-clock
  bool f2;    // 1..16x multiply (locked to the master phase)
  bool f3;    // 1..16x divide / period expansion (every Nth downbeat)
  bool f4;    // 1..16x divide / period expansion (every Nth downbeat)
  bool beat;  // master 1x downbeat (LED)
};

struct TapTempoCore {
  // --- Constants (seconds), from the firmware ---
  // Default period before any tempo is tapped (firmware clockInterval = 500ms).
  static constexpr float kDefaultPeriodSec = 0.5f;
  // LED on-time, reused as the minimum-period guard (firmware ledOnTime = 10ms).
  static constexpr float kLedOnSec = 0.010f;
  // Number of fixed sub-pulses on F1 per master period (firmware fires 4).
  static constexpr uint8_t kMainPulsesPerBeat = 4;
  // The count of seconds since the last tap stops here, so it stays a small
  // float. A gap this long is not a tempo anyone taps.
  static constexpr float kMaxTapGapSec = 60.0f;

  // --- Tap capture ---
  float tapIntervals[3] = {0.0f, 0.0f, 0.0f};  // last 3 tap intervals (sec)
  uint8_t tapCount = 0;                        // saturating 0..4
  float sinceTapSec = 0.0f;                    // seconds since the last tap

  // --- Tempo ---
  float periodSec = kDefaultPeriodSec;  // master 1x period (sec)

  // --- Master phase (cycles, wraps at 1.0) ---
  float masterPhase = 0.0f;  // drives beat, F1 (4x) and F2 (multiply)

  // --- Downbeats since the last divide edge (0..15) ---
  uint8_t divBeatsF3 = 0;
  uint8_t divBeatsF4 = 0;

  // Restore the firmware's power-on state.
  void reset() {
    for (int i = 0; i < 3; i++) tapIntervals[i] = 0.0f;
    tapCount = 0;
    sinceTapSec = 0.0f;
    periodSec = kDefaultPeriodSec;
    masterPhase = 0.0f;
    divBeatsF3 = 0;
    divBeatsF4 = 0;
  }

  // Register a tap (button press / external clock rising edge). Shifts the
  // interval since the previous tap into a 3-deep history and, once four taps
  // are in, sets the period to the average of the last three intervals
  // (guarded to a sane minimum), then restarts the master phase and the divide
  // counts so the next downbeat starts fresh -- exactly the firmware's
  // recordPressTime + calculateClockInterval.
  void tap() {
    tapIntervals[0] = tapIntervals[1];
    tapIntervals[1] = tapIntervals[2];
    tapIntervals[2] = sinceTapSec;
    sinceTapSec = 0.0f;
    if (tapCount < 4) tapCount++;
    if (tapCount < 4) return;

    float avg = (tapIntervals[0] + tapIntervals[1] + tapIntervals[2]) / 3.0f;
    if (avg < (kLedOnSec + 0.001f)) avg = kLedOnSec + 0.010f;  // firmware guard

    periodSec = avg;
    // Tempo changed: restart the master period and the divide counts
    // (firmware resets lastBlinkTime and reschedules A1/A2).
    masterPhase = 0.0f;
    divBeatsF3 = 0;
    divBeatsF4 = 0;
  }

  // Advance the engine by `dt` seconds. `tapEdge` registers a tap this step.
  // potF2/potF3/potF4 are the three division pots (0..1): F2 multiplies the
  // tempo (faster), F3 and F4 divide it (slower / period expansion).
  TapTempoEdges process(float dt, bool tapEdge, float potF2, float potF3, float potF4) {
    sinceTapSec += dt;
    if (sinceTapSec > kMaxTapGapSec) sinceTapSec = kMaxTapGapSec;
    if (tapEdge) tap();

    TapTempoEdges e = {false, false, false, false, false};
    const float invPeriod = (periodSec > 1.0e-6f) ? (1.0f / periodSec) : 0.0f;

    // Master phase: one cycle per period. Detect the downbeat at the wrap.
    const float oldMaster = masterPhase;
    masterPhase += dt * invPeriod;
    bool wrapped = false;
    while (masterPhase >= 1.0f) {
      masterPhase -= 1.0f;
      wrapped = true;
    }
    e.beat = wrapped;

    // F1: fixed 4x sub-clock locked to the master phase (firmware's "4 triggers
    // within the main period").
    e.f1 = tapTempoSubEdge(oldMaster, masterPhase, kMainPulsesPerBeat, wrapped);

    // F2: 1..16x multiply, also locked to the master phase (the firmware
    // re-synced A0 to the downbeat every period).
    const uint8_t mF2 = tapTempoFactorFromPot(potF2);
    e.f2 = tapTempoSubEdge(oldMaster, masterPhase, mF2, wrapped);

    // F3/F4: 1..16x divide -- every Nth downbeat, so a divide edge always falls
    // on the same step as a beat, an F1 edge and an F2 edge.
    if (wrapped) {
      e.f3 = tapTempoDivBeat(divBeatsF3, tapTempoFactorFromPot(potF3));
      e.f4 = tapTempoDivBeat(divBeatsF4, tapTempoFactorFromPot(potF4));
    }

    return e;
  }

  // Current tempo in Hz (master 1x rate), for display / debugging.
  float tempoHz() const { return (periodSec > 1.0e-6f) ? (1.0f / periodSec) : 0.0f; }
};

}  // namespace sc
