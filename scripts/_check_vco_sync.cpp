// _check_vco_sync.cpp — IN1 check for the VCO core (issue #57).
//
// Sync: a sync restarts the wave and keeps the low-pass state, and the reset
// step is band-limited in all six waves. Gate: the output ramps to silence and
// back, the ramp time does not depend on the sample rate, and the oscillator
// keeps running while the gate is low. With the gate high and no sync, IN1
// changes nothing.
//
// The alias measure: a master at 1010 Hz syncs a slave at 4567 Hz, at 48 kHz.
// The check takes 4800 samples (0.1 s, so 10 Hz bins) after the start has
// settled. The synced wave repeats at 1010 Hz, so all its true partials are at
// multiples of 1010 Hz, each exactly on a bin. A partial that folds at 24 kHz
// lands on a bin between those, because 1010 does not divide 48000. The alias
// level is the power in the bins below 3 kHz that are not multiples of
// 1010 Hz, divided by the total power. That band is below the slave's own
// pitch, where a folded partial is easiest to hear and where a two-sample BLEP
// does most of its work. Near 24 kHz a two-sample BLEP removes little, and the
// waves' own edges and corners alias there too, so the whole band would hide
// what the correction does. The FM depth is 0.5 rad: at 2 rad and this pitch
// the FM 4x wave folds so much by itself (about -9 dB in this band) that no
// correction at the restart can show.
//
// scripts/check-vcv.fish compiles it with the host c++ and runs it. It prints
// one line per check and exits non-zero if any check fails.
//
// License: MIT, Copyright (c) 2026 Madelyn Yeary. See LICENSE.md at the repo root.

#include <math.h>
#include <stdio.h>

#include <vector>

#include "VcoCore.h"

static int fails = 0;

static void check(bool ok, const char* what) {
  printf("%s %s\n", ok ? "ok  " : "FAIL", what);
  if (!ok) fails++;
}

static const char* kWaveNames[6] = {"sine", "triangle", "square", "saw", "FM 4x", "FM 2x"};

const int kAliasN = 4800;       // 0.1 s at 48 kHz: 10 Hz bins
const int kAliasMasterHz = 1010;
const int kAliasBandHz = 3000;

// A slave synced to a master, with sub-sample edge offsets: kAliasN samples,
// taken after 0.1 s.
static std::vector<float> synced(uint8_t wave, bool bandLimit, float slaveHz, float fm) {
  const float sr = 48000.0f;
  sc::VcoCore core;
  core.waveIndex = wave;
  core.fmAmount = fm;
  core.freq = slaveHz;
  core.syncBandLimit = bandLimit;
  std::vector<float> out(kAliasN);
  double master = 0.0;
  const double step = kAliasMasterHz / sr;
  for (int i = 0; i < 2 * kAliasN; i++) {
    master += step;
    if (master >= 1.0) {
      master -= 1.0;
      core.sync((float)(master / step));  // samples since the master's edge
    }
    const float y = core.process(1.0f / sr);
    if (i >= kAliasN) out[i - kAliasN] = y;
  }
  return out;
}

// The alias level in dB: power below kAliasBandHz that is not at 0 Hz or at a
// multiple of the master's frequency, relative to the total power.
static double aliasDb(const std::vector<float>& x) {
  double total = 0.0;
  for (int i = 0; i < kAliasN; i++) total += (double)x[i] * x[i];
  double alias = 0.0;
  for (int hz = 10; hz < kAliasBandHz; hz += 10) {
    if (hz % kAliasMasterHz == 0) continue;
    const double w = 2.0 * M_PI * hz / 48000.0;
    double re = 0.0, im = 0.0;
    for (int i = 0; i < kAliasN; i++) {
      re += x[i] * cos(w * i);
      im += x[i] * sin(w * i);
    }
    alias += 2.0 * (re * re + im * im) / kAliasN;  // this bin and its mirror
  }
  return 10.0 * log10(alias / total + 1e-30);
}

int main() {
  const float sr = 48000.0f;
  const float dt = 1.0f / sr;

  // ── Sync restarts the wave ──────────────────────────────────────────────────
  // A sync each 100 samples makes the output repeat each 100 samples, though
  // the slave's own period (48000 / 777 samples) does not fit.
  for (uint8_t wave = 0; wave < 6; wave++) {
    sc::VcoCore core;
    core.waveIndex = wave;
    core.freq = 777.0f;
    std::vector<float> out;
    for (int i = 0; i < 1000; i++) {
      if (i % 100 == 0) core.sync();
      out.push_back(core.process(dt));
    }
    float worst = 0.0f;
    for (int i = 500; i < 900; i++) worst = fmaxf(worst, fabsf(out[i] - out[i + 100]));
    char what[96];
    snprintf(what, sizeof what, "sync: %s repeats at the master's period", kWaveNames[wave]);
    check(worst < 1e-4f, what);
  }

  // ── Sync keeps the low-pass state; reset() clears it ────────────────────────
  {
    sc::VcoCore core;
    core.waveIndex = 2;  // square, high for the first half of its 1 s period
    core.freq = 1.0f;
    float y = 0.0f;
    for (int i = 0; i < 1000; i++) y = core.process(dt);
    check(y > 0.99f, "low-pass: a slow square settles near +1");
    core.sync();
    core.process(dt);
    y = core.process(dt);
    check(y > 0.9f, "sync: the low-pass state stays");
    core.reset();
    y = core.process(dt);
    check(y < 0.2f, "reset(): the low-pass state starts from 0, as before");
  }

  // ── The reset step is band-limited in all six waves ─────────────────────────
  for (uint8_t wave = 0; wave < 6; wave++) {
    const double with = aliasDb(synced(wave, true, 4567.0f, 0.5f));
    const double without = aliasDb(synced(wave, false, 4567.0f, 0.5f));
    char what[128];
    snprintf(what, sizeof what, "alias below 3 kHz: %s %.1f dB with BLEP, %.1f dB without (%.1f dB lower)",
             kWaveNames[wave], with, without, without - with);
    check(without - with >= 6.0, what);
  }

  // ── IN1 low or unpatched changes nothing ────────────────────────────────────
  for (uint8_t wave = 0; wave < 6; wave++) {
    sc::VcoCore plain, patched;
    plain.waveIndex = patched.waveIndex = wave;
    plain.freq = patched.freq = 3210.0f;
    bool same = true;
    for (int i = 0; i < 48000; i++) {
      patched.in1(sc::VCO_IN1_SYNC, false, false);
      if (plain.process(dt) != patched.process(dt)) same = false;
    }
    char what[96];
    snprintf(what, sizeof what, "sync mode, IN1 low: %s is bit-for-bit the same", kWaveNames[wave]);
    check(same, what);
  }

  // ── Sync mode: the IN1 level does not mute ──────────────────────────────────
  {
    sc::VcoCore plain, patched;
    plain.freq = patched.freq = 440.0f;
    bool same = true;
    for (int i = 0; i < 4800; i++) {
      patched.in1(sc::VCO_IN1_SYNC, i >= 100, false);  // a level, with no edge reported
      if (plain.process(dt) != patched.process(dt)) same = false;
    }
    check(same, "sync mode: IN1 held high or low does not change the level");
  }

  // ── Gate: a ramp, the same length at each sample rate ───────────────────────
  for (float rate : {48000.0f, 36621.0f, 96000.0f}) {
    sc::VcoCore core;
    core.waveIndex = 2;
    core.freq = 1.0f;
    for (int i = 0; i < 2000; i++) core.process(1.0f / rate);  // settle near +1
    core.gate = false;
    float prev = 1.0f, biggestStep = 0.0f;
    int samplesToZero = -1;
    for (int i = 0; i < (int)(rate * 0.02f); i++) {
      const float y = core.process(1.0f / rate);
      biggestStep = fmaxf(biggestStep, prev - y);
      if (y == 0.0f && samplesToZero < 0) samplesToZero = i + 1;
      prev = y;
    }
    const float ms = 1000.0f * samplesToZero / rate;
    char what[128];
    snprintf(what, sizeof what, "gate: at %.0f Hz the close takes %.2f ms, biggest step %.4f", rate, ms, biggestStep);
    check(samplesToZero > 0 && fabsf(ms - 1000.0f * sc::kVcoGateRampSec) < 0.1f && biggestStep < 0.02f, what);

    core.gate = true;
    float first = core.process(1.0f / rate);
    check(first > 0.0f && first < 0.02f, "gate: the open starts with a small step");
  }

  // ── Gate: the oscillator keeps running, and IN1 does not reset the phase ────
  {
    sc::VcoCore plain, gated;
    plain.freq = gated.freq = 440.0f;
    bool silent = true, sameAfter = true;
    for (int i = 0; i < 9600; i++) {
      const bool high = i < 1000 || i >= 5000;
      gated.in1(sc::VCO_IN1_GATE, high, i == 5000);  // a rising edge at 5000
      const float a = plain.process(dt), b = gated.process(dt);
      if (i >= 2000 && i < 5000 && b != 0.0f) silent = false;
      if (i >= 6000 && a != b) sameAfter = false;
    }
    check(silent, "gate mode: IN1 low gives silence");
    check(sameAfter, "gate mode: after IN1 rises, the wave is where it would be with no gate");
  }

  // ── The shared rules ────────────────────────────────────────────────────────
  check(sc::vcoOctaveLed(0) == 0.0f && sc::vcoOctaveLed(3) == 1.0f && fabsf(sc::vcoOctaveLed(1) - 1.0f / 3.0f) < 1e-6f &&
          fabsf(sc::vcoOctaveLed(2) - 2.0f / 3.0f) < 1e-6f,
        "LED: the octave gives 0, 1/3, 2/3 and full");
  check(sc::vcoNextIn1Mode(sc::VCO_IN1_SYNC) == sc::VCO_IN1_GATE && sc::vcoNextIn1Mode(sc::VCO_IN1_GATE) == sc::VCO_IN1_SYNC,
        "IN1 mode: a long press goes from sync to gate and back");
  {
    const float off = sc::vcoSyncOffset(0.0f, 4.0f, 1.0f);
    check(fabsf(off - 0.75f) < 1e-6f, "sync offset: 0 V to 4 V across 1 V crossed 0.75 sample ago");
    check(sc::vcoSyncOffset(2.0f, 2.0f, 1.0f) == 0.0f && sc::vcoSyncOffset(0.0f, NAN, 1.0f) == 0.0f,
          "sync offset: no rise or a NaN gives 0");
  }

  return fails ? 1 : 0;
}
