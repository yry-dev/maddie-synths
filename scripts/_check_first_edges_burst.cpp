// _check_first_edges_burst.cpp — start-up check for Trigger Burst (issue #50).
//
// The external clock period must be the mean of the periods measured so far.
// It must report no period before the second edge, and it must ignore the
// time before the first edge.
//
// The Logic Pair check is in _check_first_edges_logic.cpp: both core headers
// define sc::select6, so one program cannot include both.
//
// scripts/check-vcv.fish compiles it with the host c++ and runs it. It prints
// one line per check and exits non-zero if any check fails.
//
// License: MIT, Copyright (c) 2026 Madelyn Yeary. See LICENSE.md at the repo root.

#include <math.h>
#include <stdio.h>

#include "TriggerBurstCore.h"

static int fails = 0;

static void check(bool ok, const char* what) {
  printf("%s %s\n", ok ? "ok  " : "FAIL", what);
  if (!ok) fails++;
}

static bool near(float got, float want) {
  return fabsf(got - want) <= 1e-3f * want;
}

// Advance the clock for `sec` seconds in steps of `dt`, with no edge. When
// `zeroSteps` is set, a step with dt = 0 follows every third step; it adds no
// time. Return the last period.
static float idle(sc::TriggerBurstClock& clk, float sec, float dt, bool zeroSteps) {
  float p = 0.f;
  long n = (long)(sec / dt + 0.5f);
  for (long i = 0; i < n; i++) {
    p = clk.tick(dt, false);
    if (zeroSteps && i % 3 == 2) p = clk.tick(0.f, false);
  }
  return p;
}

// Send one edge after `gapSec` of idle time. Return the period it reports.
static float edgeAfter(sc::TriggerBurstClock& clk, float gapSec, float dt, bool zeroSteps) {
  idle(clk, gapSec - dt, dt, zeroSteps);
  return clk.tick(dt, true);
}

// Send the first edge after `delaySec`, then four more `periodSec` apart.
// Check: no period at edge 1, then `periodSec` at edges 2 to 5.
static void steadyClock(sc::TriggerBurstClock& clk, float delaySec, float periodSec, float dt,
                        bool zeroSteps, const char* label) {
  char msg[160];
  float p1 = edgeAfter(clk, delaySec, dt, zeroSteps);
  snprintf(msg, sizeof msg, "%s: no period at edge 1 (got %.4f)", label, p1);
  check(p1 == 0.f, msg);
  for (int e = 2; e <= 5; e++) {
    float p = edgeAfter(clk, periodSec, dt, zeroSteps);
    snprintf(msg, sizeof msg, "%s: period at edge %d is %.4f (want %.4f)", label, e, p, periodSec);
    check(near(p, periodSec), msg);
  }
}

int main() {
  char msg[160];
  const float kDt = 1.0f / 48000.0f;

  // ── TriggerBurstClock: steady clock, two start delays ───────────────────────
  {
    sc::TriggerBurstClock clk;
    steadyClock(clk, 0.137f, 0.5f, kDt, false, "clock, 0.137 s delay");
  }
  {
    sc::TriggerBurstClock clk;
    steadyClock(clk, 3.0f, 0.5f, kDt, false, "clock, 3 s delay");
  }

  // ── After reset the same two rules hold again ───────────────────────────────
  {
    sc::TriggerBurstClock clk;
    steadyClock(clk, 0.2f, 0.5f, kDt, false, "clock, first run");
    idle(clk, 1.0f, kDt, false);
    clk.reset();
    steadyClock(clk, 1.3f, 0.4f, kDt, false, "clock, after reset");
  }

  // ── Tempo change: the mean covers the last three periods only ───────────────
  {
    sc::TriggerBurstClock clk;
    steadyClock(clk, 0.1f, 0.5f, kDt, false, "clock, tempo change setup");
    float p = 0.f;
    for (int e = 0; e < 3; e++) p = edgeAfter(clk, 0.25f, kDt, false);
    snprintf(msg, sizeof msg, "clock: three edges at 0.25 s give %.4f (want 0.25)", p);
    check(near(p, 0.25f), msg);
  }

  // ── The 60 s cap ────────────────────────────────────────────────────────────
  {
    sc::TriggerBurstClock clk;
    edgeAfter(clk, 0.1f, 0.01f, false);
    float p = edgeAfter(clk, 90.0f, 0.01f, false);
    snprintf(msg, sizeof msg, "clock: a 90 s gap reports %.4f (want 60)", p);
    check(near(p, 60.0f), msg);
  }

  // ── The firmware's 1 ms step, with some dt = 0 steps ────────────────────────
  {
    sc::TriggerBurstClock clk;
    steadyClock(clk, 0.137f, 0.5f, 0.001f, true, "clock, 1 ms steps with dt = 0");
  }

  return fails == 0 ? 0 : 1;
}
