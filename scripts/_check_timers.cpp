// _check_timers.cpp — long-run timer check for the shared cores (issue #51).
//
// A float timer that adds dt each sample loses precision after some minutes:
// at 48 kHz it runs 46% fast after 256 s and stops after 512 s. This program
// runs ten minutes of simulated time at 48 kHz, then checks that the
// rabid.audio CLK tap tempo (sc::ClkTapTempo) and the Acid303 button gestures
// (sc::Acid303Button) still measure time correctly.
//
// scripts/check-vcv.fish compiles it with the host c++ and runs it. It prints
// one line per check and exits non-zero if any check fails.
//
// License: MIT, Copyright (c) 2026 Madelyn Yeary. See LICENSE.md at the repo root.

#include <stdio.h>

#include "Acid303Core.h"
#include "ClkCore.h"

static const float kDt = 1.0f / 48000.0f;
static const float kIdleSec = 600.0f;  // ten minutes
static int fails = 0;

static void check(bool ok, const char* what) {
  printf("%s %s\n", ok ? "ok  " : "FAIL", what);
  if (!ok) fails++;
}

// Advance the tap tempo for `sec` seconds with the button at `pressed`.
static uint16_t runTap(sc::ClkTapTempo& tap, float sec, bool pressed) {
  uint16_t bpm = 0;
  long n = (long)(sec / kDt + 0.5f);
  for (long i = 0; i < n; i++) bpm = tap.tick(kDt, pressed);
  return bpm;
}

// Tap five times, `periodSec` apart, and return the BPM after the last tap.
static uint16_t tapFive(sc::ClkTapTempo& tap, float periodSec) {
  uint16_t bpm = 0;
  for (int i = 0; i < 5; i++) {
    runTap(tap, 0.010f, true);
    bpm = runTap(tap, periodSec - 0.010f, false);
  }
  return bpm;
}

// Advance the button for `sec` seconds at level `down`. Return the last
// gesture seen (kAcid303None if there was none) and count all gestures.
static uint8_t runBtn(sc::Acid303Button& btn, sc::Acid303Core& voice, float sec, bool down,
                      int& gestures, float dt = kDt) {
  uint8_t last = sc::kAcid303None;
  long n = (long)(sec / dt + 0.5f);
  for (long i = 0; i < n; i++) {
    uint8_t g = btn.update(dt, down, voice);
    if (g != sc::kAcid303None) {
      last = g;
      gestures++;
    }
  }
  return last;
}

int main() {
  char msg[160];

  // ── ClkTapTempo: tap 120 BPM after ten minutes ──────────────────────────────
  {
    sc::ClkTapTempo tap;
    runTap(tap, kIdleSec, false);
    uint16_t bpm = tapFive(tap, 0.5f);
    snprintf(msg, sizeof msg, "ClkTapTempo: 0.5 s taps after %.0f s read %u BPM (want 120)",
             kIdleSec, (unsigned)bpm);
    check(bpm == 120, msg);
    check(tap.isActive(), "ClkTapTempo: tempo is active just after the taps");
    runTap(tap, 2.5f, false);
    check(!tap.isActive(), "ClkTapTempo: tempo is not active 2.5 s after the last tap");

    // 1.0 s taps: half the timeout, well inside the 4 s cap of the count.
    bpm = tapFive(tap, 1.0f);
    snprintf(msg, sizeof msg, "ClkTapTempo: 1.0 s taps read %u BPM (want 60)", (unsigned)bpm);
    check(bpm == 60, msg);
  }

  // ── Acid303Button: each gesture after ten minutes ───────────────────────────
  {
    sc::Acid303Core voice;
    sc::Acid303Button btn;
    int gestures = 0;
    runBtn(btn, voice, kIdleSec, false, gestures);

    // Short press, then wait: next scale.
    int g0 = gestures;
    runBtn(btn, voice, 0.100f, true, gestures);
    uint8_t g = runBtn(btn, voice, 0.600f, false, gestures);
    snprintf(msg, sizeof msg, "Acid303Button: short press after %.0f s gives scale (gesture %u, count %d)",
             kIdleSec, (unsigned)g, gestures - g0);
    check(g == sc::kAcid303Scale && gestures - g0 == 1, msg);

    // Two short presses 0.15 s apart: next waveform.
    g0 = gestures;
    runBtn(btn, voice, 0.050f, true, gestures);
    runBtn(btn, voice, 0.150f, false, gestures);
    runBtn(btn, voice, 0.050f, true, gestures);
    g = runBtn(btn, voice, 0.600f, false, gestures);
    snprintf(msg, sizeof msg, "Acid303Button: double click gives wave (gesture %u, count %d)",
             (unsigned)g, gestures - g0);
    check(g == sc::kAcid303Wave && gestures - g0 == 1, msg);

    // Hold for 0.7 s: regenerate.
    g0 = gestures;
    runBtn(btn, voice, 0.700f, true, gestures);
    g = runBtn(btn, voice, 0.600f, false, gestures);
    snprintf(msg, sizeof msg, "Acid303Button: 0.7 s hold gives regenerate (gesture %u, count %d)",
             (unsigned)g, gestures - g0);
    check(g == sc::kAcid303Regen && gestures - g0 == 1, msg);

    // Hold for 0.4 s: a short press (below the 0.52 s hold limit), so scale.
    g0 = gestures;
    runBtn(btn, voice, 0.400f, true, gestures);
    g = runBtn(btn, voice, 0.600f, false, gestures);
    snprintf(msg, sizeof msg, "Acid303Button: 0.4 s press gives scale (gesture %u, count %d)",
             (unsigned)g, gestures - g0);
    check(g == sc::kAcid303Scale && gestures - g0 == 1, msg);

    // Hold for 2 s, past the 1 s cap of the count: still regenerate, once.
    g0 = gestures;
    runBtn(btn, voice, 2.000f, true, gestures);
    g = runBtn(btn, voice, 0.600f, false, gestures);
    snprintf(msg, sizeof msg, "Acid303Button: 2 s hold gives regenerate (gesture %u, count %d)",
             (unsigned)g, gestures - g0);
    check(g == sc::kAcid303Regen && gestures - g0 == 1, msg);

    // A second click 0.36 s after the first, past the 0.35 s double-click
    // limit: no wave. The firmware starts a new series on the second click,
    // so one scale gesture follows it.
    g0 = gestures;
    runBtn(btn, voice, 0.050f, true, gestures);
    runBtn(btn, voice, 0.310f, false, gestures);
    runBtn(btn, voice, 0.050f, true, gestures);
    g = runBtn(btn, voice, 0.600f, false, gestures);
    snprintf(msg, sizeof msg, "Acid303Button: second click after 0.36 s gives scale, not wave "
             "(gesture %u, count %d)", (unsigned)g, gestures - g0);
    check(g == sc::kAcid303Scale && gestures - g0 == 1, msg);
  }

  // ── Acid303Button at the firmware's 1 ms steps: the exact limits ────────────
  // The firmware compares whole milliseconds, so a gap of exactly 350 ms is not
  // a double click and a hold of exactly 520 ms does not regenerate.
  {
    const float kMs = 0.001f;
    sc::Acid303Core voice;
    sc::Acid303Button btn;
    int gestures = 0;
    runBtn(btn, voice, kIdleSec, false, gestures, kMs);

    int g0 = gestures;
    runBtn(btn, voice, 0.050f, true, gestures, kMs);
    runBtn(btn, voice, 0.300f, false, gestures, kMs);
    runBtn(btn, voice, 0.050f, true, gestures, kMs);
    uint8_t g = runBtn(btn, voice, 0.600f, false, gestures, kMs);
    snprintf(msg, sizeof msg, "Acid303Button (1 ms steps): exact 350 ms gap is not a double click "
             "(gesture %u, count %d)", (unsigned)g, gestures - g0);
    check(g == sc::kAcid303Scale && gestures - g0 == 1, msg);

    g0 = gestures;
    runBtn(btn, voice, 0.520f, true, gestures, kMs);
    g = runBtn(btn, voice, 0.600f, false, gestures, kMs);
    snprintf(msg, sizeof msg, "Acid303Button (1 ms steps): exact 520 ms hold gives scale "
             "(gesture %u, count %d)", (unsigned)g, gestures - g0);
    check(g == sc::kAcid303Scale && gestures - g0 == 1, msg);

    g0 = gestures;
    runBtn(btn, voice, 0.521f, true, gestures, kMs);
    g = runBtn(btn, voice, 0.600f, false, gestures, kMs);
    snprintf(msg, sizeof msg, "Acid303Button (1 ms steps): 521 ms hold gives regenerate "
             "(gesture %u, count %d)", (unsigned)g, gestures - g0);
    check(g == sc::kAcid303Regen && gestures - g0 == 1, msg);
  }

  return fails == 0 ? 0 : 1;
}
