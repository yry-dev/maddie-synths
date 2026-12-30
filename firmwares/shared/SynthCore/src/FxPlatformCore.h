#pragma once

// FX Platform — multi-algorithm effects host (the "MOD2 FX" engine).
//
// Used by:
//   - firmwares/hagiwo-mod2/mod2-fx/mod2-fx.ino
//   - rack-plugins/src/mod2-fx.cpp
//
// One firmware, many effects: the MOD2 answer to an FX Aid / Pico DSP. This is
// the shared glue that BOTH the firmware and the VCV Rack port call. It hosts a
// bank of the existing pure-C++ sc:: effect cores behind a single, identical
// control surface and lets the platform switch between them click-free:
//
//   - Two normalised live controls: main (POT1) and character (POT2). Each
//     algorithm's adapter maps these onto whatever that core's own params are
//     (they are NOT uniform — the adapter is per-algorithm, see applyParams()).
//   - A wet/dry mix (BUTTON+POT1 shift layer on hardware, POT3/MIX in Rack).
//   - IN1 = clock / tap / trigger, meaning per algorithm (tap-tempo for the
//     time-based effects; strike / pluck / retrigger / recapture for the rest).
//   - IN2 = gate action, meaning per algorithm (hold / freeze / reverse-ish /
//     damp / bypass — see setGate()).
//   - A per-algorithm long-press "action" that cycles that effect's own
//     sub-mode (Clean/Dirty, Hall/Plate, the distortion flavours, ...).
//   - A fixed trim on each algorithm's wet signal, so that the algorithms
//     play at about the same level (see kFxWetTrim). The single modules
//     have no trim.
//
// Memory strategy — ONE shared arena, reused by whichever algorithm runs (only
// one runs at a time). All 16 cores are held as plain members; their *state*
// structs are tiny (delay-line pointers, filter states, a couple of KB total),
// and the big delay/capture memory is the single caller-provided int16 arena
// that init() hands to the active core. On an algorithm change the output
// fades out over 10 ms (the outgoing tail is cut), the incoming core is fully
// re-initialised (which clears the shared arena, so no core reads another
// core's leftover audio and a core that comes back starts fresh), runs muted
// until its short delay line holds audio (chorus and flanger 20 ms, pitch
// shift one grain, others not at all; see primeSec()), and fades in over
// 10 ms. The dry signal is muted with the wet one, so a switch leaves a gap
// of 20 to 122 ms. With a steady sine or noise at the input, the fade and the
// prime step the output by no more than the signal's own largest step plus
// 0.014 of full scale (the karplus string's first period at 192 kHz,
// measured on the host). After the fade-in, a switch to Delay, Tape Echo or
// Glitch Delay brings the onset of the first echo of the input, a step of
// 0.10 to 0.22 of full scale, as before. This "all-members + one arena" layout was chosen over a union because
// the per-core state is small enough that the union saves little, keeps the
// code trivially safe (no manual lifetime management / placement-new), and the
// firmware still fits RP2350 RAM once the arena is bounded (see kFxArenaSec).
//
// Nothing is excluded: all 16 planned algorithms are hosted (v1 essentials,
// v2 performance, v3 ambient, plus karplus / comb / pitch-shift). If a future
// build stops fitting flash/RAM, drop cores from the tail of FxAlgo (which is
// ordered by the README's roadmap priority) — the enum, name table and adapter
// are the only things to trim.
//
// Pure C++: depends only on <math.h>/<stdint.h> via sc_math.h / sc_dsp.h and
// the (equally pure) sc effect cores. No Arduino.h, rack.hpp or Pico SDK;
// float only, no heap, no STL — compiles on AVR, RP2350 and the desktop.
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. Derived from firmwares/hagiwo-mod2/mod2-fx/mod2-fx.ino, an original
// maddie synths firmware by Madelyn Yeary, released under CC0 1.0.

#include <math.h>
#include <stdint.h>

#include "sc_math.h"
#include "sc_dsp.h"

// Hosted effect cores (all pure, header-only, namespace sc).
#include "DelayFxCore.h"
#include "DistortionCore.h"
#include "BitcrusherCore.h"
#include "ChorusCore.h"
#include "ResonatorCore.h"
#include "TapeEchoCore.h"
#include "FlangerCore.h"
#include "PhaserCore.h"
#include "RingModCore.h"
#include "WavefolderCore.h"
#include "ReverbCore.h"
#include "FreezeCore.h"
#include "GlitchDelayCore.h"
#include "KarplusCore.h"
#include "CombCore.h"
#include "PitchShifterCore.h"

namespace sc {

// Algorithm table — ordered by the README roadmap priority (v1 first). The
// index+1 is the LED blink code on hardware. Keep additions at the tail so the
// blink codes / saved-preset indices stay stable.
enum FxAlgo : uint8_t {
  FX_DELAY = 0,     // v1
  FX_DISTORTION,    // v1
  FX_BITCRUSHER,    // v1
  FX_CHORUS,        // v1
  FX_RESONATOR,     // v1
  FX_TAPE,          // v2
  FX_FLANGER,       // v2
  FX_PHASER,        // v2
  FX_RINGMOD,       // v2
  FX_WAVEFOLDER,    // v2
  FX_REVERB,        // v3
  FX_FREEZE,        // v3
  FX_GLITCH,        // v3
  FX_KARPLUS,       // extra
  FX_COMB,          // extra
  FX_PITCH,         // extra
  FX_ALGO_COUNT
};

// --------------------------------------------------------------------------
// Shared arena sizing. One int16 buffer is reused by whichever algorithm runs.
// 2.5 s keeps the firmware comfortably inside RP2350 SRAM (~183 KB at the
// 36.6 kHz audio rate) while still giving a long delay / freeze / glitch
// buffer. The Rack port sizes the same number of *seconds* at the engine rate
// so the effects sound the same at any host sample rate.
// --------------------------------------------------------------------------
constexpr float kFxArenaSec = 2.5f;

inline uint32_t fxArenaSamples(float fsHz) {
  return (uint32_t)(kFxArenaSec * fsHz) + 64;
}

// Number of sub-modes each algorithm cycles through on the long-press action.
inline uint8_t fxModeCount(uint8_t algo) {
  switch (algo) {
    case FX_DELAY:       return DELAYFX_MODE_COUNT;      // 2
    case FX_DISTORTION:  return DISTORTION_MODE_COUNT;   // 5
    case FX_BITCRUSHER:  return BITCRUSH_MODE_COUNT;     // 3
    case FX_CHORUS:      return CHORUS_MODE_COUNT;       // 3
    case FX_RESONATOR:   return RESONATOR_MODE_COUNT;    // 3
    case FX_TAPE:        return 1;                       // no sub-mode
    case FX_FLANGER:     return FLANGER_SHAPE_COUNT;     // 3
    case FX_PHASER:      return PHASER_STAGES_COUNT;     // 3
    case FX_RINGMOD:     return RINGMOD_MODE_COUNT;      // 3
    case FX_WAVEFOLDER:  return WAVEFOLDER_MODE_COUNT;   // 3
    case FX_REVERB:      return REVERB_MODE_COUNT;       // 2
    case FX_FREEZE:      return FREEZE_MODE_COUNT;       // 3
    case FX_GLITCH:      return GLITCH_PALETTE_COUNT;    // 4
    case FX_KARPLUS:     return KARPLUS_MODE_COUNT;      // 3
    case FX_COMB:        return COMB_MODE_COUNT;         // 3
    case FX_PITCH:       return PITCH_MODE_COUNT;        // 4
    default:             return 1;
  }
}

// Short display name for each algorithm (context menu / docs).
inline const char* fxAlgoName(uint8_t algo) {
  switch (algo) {
    case FX_DELAY:       return "Delay";
    case FX_DISTORTION:  return "Distortion";
    case FX_BITCRUSHER:  return "Bitcrusher";
    case FX_CHORUS:      return "Chorus";
    case FX_RESONATOR:   return "Resonator";
    case FX_TAPE:        return "Tape Echo";
    case FX_FLANGER:     return "Flanger";
    case FX_PHASER:      return "Phaser";
    case FX_RINGMOD:     return "Ring Mod";
    case FX_WAVEFOLDER:  return "Wavefolder";
    case FX_REVERB:      return "Reverb";
    case FX_FREEZE:      return "Freeze";
    case FX_GLITCH:      return "Glitch Delay";
    case FX_KARPLUS:     return "Karplus";
    case FX_COMB:        return "Comb";
    case FX_PITCH:       return "Pitch Shift";
    default:             return "?";
  }
}

// True when IN2 (the gate) should act as a plain wet-defeat bypass for this
// algorithm — i.e. the core has no more specific gate action of its own.
inline bool fxGateIsBypass(uint8_t algo) {
  switch (algo) {
    case FX_DISTORTION:
    case FX_BITCRUSHER:
    case FX_CHORUS:
    case FX_FLANGER:
    case FX_PHASER:
    case FX_WAVEFOLDER:
    case FX_PITCH:
      return true;
    default:
      return false;  // delay/tape/reverb/freeze/comb/karplus/resonator/ringmod/glitch
  }
}

// --------------------------------------------------------------------------
// Wet trim: one fixed gain per algorithm (per sub-mode where the sub-modes
// differ by more than 3 dB, and for Chorus), on the wet signal only, so that
// the algorithms play at about the same level. The single modules do not use
// it.
//
// Target: with both knobs at the center and mix 1, the wet level within
// 3 dB of the input. The level is the wet RMS against the input RMS, in dB,
// averaged over a 220 Hz sine and a 220 Hz saw at half scale and white noise
// at the sine's RMS (host, 36,621.09 Hz and 48 kHz; the delays after 4 s of
// repeats; Freeze while frozen). Inside that band the trim that clips less
// wins: the hardware clamps the output at full scale. A trim above 1 stops
// where a half-scale signal would peak over full scale. Delay and Pitch
// Shift stop where a full-scale input at the center knobs would clip more
// often than with no trim. To reach the band, Ring Mod now clips a
// full-scale sine on 5 to 13 % of its samples (none before) and Chorus on
// up to 1.9 %. A cut goes as far as the band allows where it takes peaks
// off (Phaser, Reverb).
//
// Average level before the trim, dB at 36,621 Hz (48 kHz where it differs
// by more than 0.2 dB), the trim in dB, and the level after it:
//   Delay        -2.2 -2.4 (-2.6 -2.8)  +0.5  -1.7 -1.9 (-2.1 -2.3); more
//                                             clips a full-scale noise
//   Distortion   +0.1 +0.6 +2.9 -3.9 -0.7   0 -0.5 -3.0 +4.0 +0.5;
//                                             all within 0.2
//   Bitcrusher    0.0                       0
//   Chorus       -4.5 -5.5 -7.2             +1.7 +2.1 +4.3  -2.8 -3.4 -2.9;
//                                             the second misses: its saw
//                                             (through the input DC blocker)
//                                             peaks at full scale
//   Resonator    -5.5 -5.6 +2.1             0 +1.5 0  -5.5 -4.1 +2.1; see
//                                             below
//   Tape Echo    -0.8                       +1.0  +0.2
//   Flanger      -1.1 -1.1 -1.0             +1.0  -0.1
//   Phaser       +1.1 +0.4 +0.4             -3.0  -2.0 -2.6 -2.6; a saw or
//                                             noise peaked at 1.2 to 1.6
//                                             before the trim, at 0.9 to
//                                             1.15 after it
//   Ring Mod     -5.5 -4.9 -5.5 (-5.2)      +2.7  -2.8 -2.2 -2.8 (-2.5)
//   Wavefolder   +0.9 +0.9 +0.3             -0.5  +0.4 +0.4 -0.2
//   Reverb       -1.6 -2.0 (-1.4 -1.9)      -0.8  -2.4 -2.8 (-2.2 -2.7); a
//                                             saw peaked at 1.15, now 1.05.
//                                             An average over 4 s: its
//                                             modulation moves a 1 s
//                                             reading by about 1 dB
//   Freeze       -0.3 0.0 -0.8              0
//   Glitch Delay -0.3 (-1.0 to -1.2)        0
//   Karplus      -2.3 +2.6 -1.8             +2.0 -2.5 +2.0  -0.3 +0.1 +0.2
//   Comb         -0.5 -0.5 -1.4 (-0.8)      +1.0  +0.5 +0.5 -0.4
//   Pitch Shift  +0.2 +0.2 -0.7 -2.9        0 0 +0.5 0  +0.2 +0.2 -0.2 -2.9;
//                                             more on the fourth clips a
//                                             full-scale sine
// Resonator Modal: its level depends on the pitch, not on a gain. The 220 Hz
// test tone sits on one of its modes at the center knob (sine +6.1 dB, saw
// +5.8 dB, noise -28.4 dB); a sine off the modes reads -25 to -57 dB. Its
// trim stays 1. Resonator Comb misses the band at -4.1 dB: noise in it
// peaks at 0.78 of full scale before the trim and at 0.92 after it, so
// +1.5 dB is as far as it goes.
//
// A strike (Resonator; Karplus Pluck and Drone), 4 a second with no input,
// is compared by its peak, not its RMS: its peak stands about 23 dB above
// its RMS. The struck peaks, 0.5 to 0.9 of full scale, already match or
// pass the half-scale sine's peak (0.5), so no trim is set for a strike.
// --------------------------------------------------------------------------
constexpr uint8_t kFxMaxModes = 5;
constexpr float kFxWetTrim[FX_ALGO_COUNT][kFxMaxModes] = {
    {1.0592537f, 1.0592537f, 1, 1, 1},                     // Delay +0.5
    {1.0f, 0.9440609f, 0.7079458f, 1.5848932f, 1.0592537f},  // Distortion
    {1, 1, 1, 1, 1},                                       // Bitcrusher
    {1.2161860f, 1.2735031f, 1.6405898f, 1, 1},            // Chorus +1.7 +2.1 +4.3
    {1.0f, 1.1885022f, 1.0f, 1, 1},                        // Resonator 0 +1.5 0
    {1.1220185f, 1, 1, 1, 1},                              // Tape Echo +1.0
    {1.1220185f, 1.1220185f, 1.1220185f, 1, 1},            // Flanger +1.0
    {0.7079458f, 0.7079458f, 0.7079458f, 1, 1},            // Phaser -3.0
    {1.3645831f, 1.3645831f, 1.3645831f, 1, 1},            // Ring Mod +2.7
    {0.9440609f, 0.9440609f, 0.9440609f, 1, 1},            // Wavefolder -0.5
    {0.9120108f, 0.9120108f, 1, 1, 1},                     // Reverb -0.8
    {1, 1, 1, 1, 1},                                       // Freeze
    {1, 1, 1, 1, 1},                                       // Glitch Delay
    {1.2589254f, 0.7498942f, 1.2589254f, 1, 1},            // Karplus +2.0 -2.5 +2.0
    {1.1220185f, 1.1220185f, 1.1220185f, 1, 1},            // Comb +1.0
    {1.0f, 1.0f, 1.0592537f, 1.0f, 1},                     // Pitch Shift 0 0 +0.5 0
};

inline float fxWetTrim(uint8_t algo, uint8_t mode) {
  return (algo < FX_ALGO_COUNT && mode < kFxMaxModes) ? kFxWetTrim[algo][mode] : 1.0f;
}

struct FxPlatformCore {
  // ---- hosted cores (all state lives here; big buffers share the arena) ----
  DelayFxCore      delay;
  DistortionCore   distortion;
  BitcrusherCore   bitcrusher;
  ChorusCore       chorus;
  ResonatorCore    resonator;
  TapeEchoCore     tape;
  FlangerCore      flanger;
  PhaserCore       phaser;
  RingModCore      ringmod;
  WavefolderCore   wavefolder;
  ReverbCore       reverb;
  FreezeCore       freezeC;
  GlitchDelayCore  glitch;
  KarplusCore      karplus;
  CombCore         comb;
  PitchShifterCore pitch;

  // ---- shared arena ----
  int16_t* arena = nullptr;
  uint32_t arenaLen = 0;

  // ---- control state (set from the platform; adapter maps to the core) ----
  float pot1 = 0.5f;   // main
  float pot2 = 0.5f;   // character
  float wet = 0.5f;    // wet/dry mix
  bool  gateHi = false;  // IN2 level
  uint8_t modeOf[FX_ALGO_COUNT] = {0};  // per-algorithm sub-mode (persists)

  // ---- algorithm / click-free switch state ----
  uint8_t algo = FX_DELAY;
  uint8_t pendingAlgo = FX_DELAY;
  enum Switch : uint8_t { SW_NORMAL = 0, SW_FADE_OUT = 1, SW_FADE_IN = 2 };
  uint8_t swState = SW_NORMAL;
  float fadeGain = 1.0f;
  static constexpr float kFadeSec = 0.010f;  // ~10 ms mute each side of a swap
  // Samples the incoming core runs muted before the fade-in, so that its
  // delay line holds audio before anyone hears it (see primeSec()).
  uint32_t primeLeft = 0;

  // ---- clock (for the time-based algorithms) ----
  // The rule of the single delay modules (sc::ClockFollower): the clock sets
  // the time while its last edge is less than four periods old; the knob
  // takes over after that. A clock that comes back after a pause takes over
  // at its second edge: the first edge only starts the count. The period is
  // counted in whole samples from edge to edge, and a period of more than
  // kFxArenaSec (2.5 s) is no clock.
  ClockFollower clock;
  bool clockEdge = false;       // onClock() came before this process()
  float clockLimitDt = -1.0f;   // dt that clockLimit was made for
  uint32_t clockLimit = 0;      // first count that is no period (see clockLimitFor())
  float clockPeriod = 0.0f;     // measured period in seconds (0 = none)
  bool  clockValid = false;

  // ---- control mapping cache ----
  // applyParams() maps the knobs through powf/log2f mappers. They run once
  // every kMapEvery samples, and at once on a change of algorithm, sub-mode,
  // clock period or dt; on other samples only the mix and the gate go to the
  // core. A threshold on knob travel saved nothing on the hardware: the ADC
  // noise on a still pot crossed it on nearly every sample. Run on every
  // sample, the mappers made the comb cost 33 ns a sample on the host, against
  // 11 ns for the bare core.
  static constexpr uint8_t kMapEvery = 16;  // 0.44 ms at 36,621 Hz
  bool paramsDirty = true;
  uint8_t mapCountdown = 0;
  float mappedDt = -1.0f;
  float mappedPeriod = -1.0f;
  uint8_t mappedMode = 0xFF;
  bool mappedClock = false;

  // ---- LED activity follower (uniform across every algorithm) ----
  float ledEnv = 0.0f;

  // ---- wet trim (see kFxWetTrim) ----
  // It takes a new algorithm's trim at the swap, while the output is muted,
  // and glides to a new sub-mode's trim over about 10 ms.
  float trimS = 1.0f;
  static constexpr float kTrimSec = 0.010f;

  // -----------------------------------------------------------------------
  // Lifecycle
  // -----------------------------------------------------------------------
  // `buf`/`n`: the one caller-owned int16 arena, fxArenaSamples() long.
  void init(int16_t* buf, uint32_t n) {
    arena = buf;
    arenaLen = n;
    // A switch that was under way when the arena moved (a Rack sample-rate
    // change) completes at once, so it is not lost.
    algo = pendingAlgo;
    swState = SW_NORMAL;
    fadeGain = 1.0f;
    primeLeft = 0;
    clock.reset();
    clockEdge = false;
    clockPeriod = 0.0f;
    clockValid = false;
    ledEnv = 0.0f;
    initActive();  // give the arena to the current algorithm
  }

  void reset() {
    for (uint8_t i = 0; i < FX_ALGO_COUNT; i++) modeOf[i] = 0;
    algo = pendingAlgo = FX_DELAY;
    swState = SW_NORMAL;
    fadeGain = 1.0f;
    primeLeft = 0;
    clock.reset();
    clockEdge = false;
    clockPeriod = 0.0f;
    clockValid = false;
    ledEnv = 0.0f;
    initActive();
  }

  uint8_t algorithm() const { return algo; }
  uint8_t currentMode() const { return modeOf[algo]; }
  static uint8_t algorithmCount() { return FX_ALGO_COUNT; }
  static const char* algorithmName(uint8_t i) { return fxAlgoName(i); }

  // -----------------------------------------------------------------------
  // Control inputs (the identical surface every algorithm shares)
  // -----------------------------------------------------------------------
  // A NaN control keeps the last value. clampf() passes a NaN through, and a
  // NaN knob silenced eleven of the sixteen algorithms for as long as it
  // stayed (it reached their time, rate and mix fields).
  void setControls(float main01, float character01, float wet01) {
    setMain(main01);
    setCharacter(character01);
    setWet(wet01);
  }
  void setMain(float v) { if (v == v) pot1 = clampf(v, 0.0f, 1.0f); }
  void setCharacter(float v) { if (v == v) pot2 = clampf(v, 0.0f, 1.0f); }
  void setWet(float v) { if (v == v) wet = clampf(v, 0.0f, 1.0f); }

  // IN2 gate level.
  void setGate(bool hi) { gateHi = hi; }

  // BUTTON short-press (or Rack ALGO button): advance to the next algorithm,
  // click-free. Safe to call from a control-rate context; the actual swap
  // (arena clear + core re-init) happens inside process() while muted.
  void nextAlgorithm() { requestAlgorithm((algo + 1) % FX_ALGO_COUNT); }

  void requestAlgorithm(uint8_t a) {
    if (a >= FX_ALGO_COUNT) return;
    if (a == algo && swState == SW_NORMAL) return;
    pendingAlgo = a;
    swState = SW_FADE_OUT;  // fade out -> swap at silence -> fade in
  }

  // BUTTON long-press: the per-algorithm action = cycle this effect's sub-mode.
  void action() {
    const uint8_t n = fxModeCount(algo);
    if (n <= 1) return;
    modeOf[algo] = (uint8_t)((modeOf[algo] + 1) % n);
    if (algo == FX_WAVEFOLDER)   // wavefolder wants a crossfade on mode change
      wavefolder.setMode(modeOf[FX_WAVEFOLDER]);
  }
  void setMode(uint8_t m) {
    const uint8_t n = fxModeCount(algo);
    modeOf[algo] = n ? (uint8_t)(m % n) : 0;
    if (algo == FX_WAVEFOLDER) wavefolder.setMode(modeOf[FX_WAVEFOLDER]);
  }

  // IN1 rising edge — meaning depends on the algorithm. Call it before the
  // process() of the same sample. It holds one edge until the next
  // process(), which hands it to the clock follower; a second call before
  // that process() is the same edge. The period is measured in every algorithm
  // (process() feeds the edge to the clock follower), so that a clock that
  // runs while another algorithm plays sets the time at once after a switch
  // to a delay. Strikes, plucks and retriggers count as a clock too: after a
  // switch to Delay, Tape Echo or Glitch Delay, their interval sets the time
  // until four intervals pass with no edge.
  void onClock() {
    clockEdge = true;
    switch (algo) {
      case FX_DELAY:
      case FX_TAPE:
      case FX_GLITCH:
        break;  // tap tempo / clock: applyParams() reads clockPeriod
      case FX_RESONATOR: resonator.strike(); break;
      case FX_KARPLUS:   karplus.pluck();    break;
      case FX_RINGMOD:   ringmod.trigger();  break;
      case FX_FLANGER:   flanger.retrigger(); break;
      case FX_PHASER:    phaser.retrigger();  break;
      case FX_FREEZE:    freezeC.recapture(); break;
      default: break;  // distortion / bitcrusher / chorus / wavefolder /
                       // reverb / comb / pitch: IN1 unused
    }
  }

  // The clock follower's limit: the smallest count of samples that is no
  // period. The longest period stays what it was before the follower:
  // count * dt <= kFxArenaSec in float, 91,552 samples (2.49998 s) at
  // 36,621.09 Hz and 120,000 samples at 48 kHz. The loops correct the
  // rounding of the first guess by a step or two; this runs only when dt
  // changes.
  static uint32_t clockLimitFor(float dt) {
    if (!(dt > 0.0f)) return 0;
    uint32_t n = (uint32_t)(kFxArenaSec / dt);
    while (n > 0 && (float)(n - 1) * dt > kFxArenaSec) n--;
    while ((float)n * dt <= kFxArenaSec) n++;
    return n;
  }

  // Control-rate hook (call from loop() in firmware, once per Rack block is
  // fine). Only the pitch-tracking ring-mod actually does work here.
  void analyze(float fsAudio) {
    if (algo == FX_RINGMOD) ringmod.analyzePitch(fsAudio);
  }

  // 0..1 LED brightness — a uniform output-activity follower. The firmware
  // overrides this to blink the algorithm ID after a switch.
  float ledLevel() const { return clampf(ledEnv * 2.0f, 0.0f, 1.0f); }

  // -----------------------------------------------------------------------
  // Internal: (re-)initialise the active core, handing it the shared arena.
  // Cores with delay/capture memory take the arena; memoryless cores just
  // reset. This clears the arena, so it runs only while output is muted.
  // -----------------------------------------------------------------------
  void initActive() {
    paramsDirty = true;  // the incoming core takes the mapped knobs at once
    trimS = fxWetTrim(algo, modeOf[algo]);
    switch (algo) {
      case FX_DELAY:       delay.init(arena, arenaLen); break;
      case FX_CHORUS:      chorus.init(arena, arenaLen); break;
      case FX_RESONATOR:   resonator.init(arena, arenaLen); break;
      case FX_TAPE:        tape.init(arena, arenaLen); break;
      case FX_FLANGER:     flanger.init(arena, arenaLen); break;
      case FX_REVERB:      reverb.init(arena, arenaLen); break;
      case FX_FREEZE:      freezeC.init(arena, arenaLen); break;
      case FX_GLITCH:      glitch.init(arena, arenaLen); break;
      case FX_KARPLUS:     karplus.init(arena, arenaLen); break;
      case FX_COMB:        comb.init(arena, arenaLen); break;
      case FX_PITCH:       pitch.init(arena, arenaLen); break;
      // Memoryless cores: no arena, just power-on state.
      case FX_DISTORTION:  distortion.reset(); break;
      case FX_BITCRUSHER:  bitcrusher.reset(); break;
      case FX_PHASER:      phaser.reset(); break;
      case FX_RINGMOD:     ringmod.reset(); break;
      case FX_WAVEFOLDER:  wavefolder.reset(); wavefolder.setMode(modeOf[FX_WAVEFOLDER]); break;
      default: break;
    }
  }

  // Muted run time of an incoming core before its fade-in. initActive()
  // clears the arena, and a core whose wet path reads a short delay at once
  // then plays silence until the line fills: the first audio steps in after
  // the fade-in. A switch to the flanger stepped the output by 0.198 (of
  // full scale) 12 ms after the swap, the pitch shifter by 0.22 three times
  // in one grain, the chorus by 0.033; their own steady steps are 0.007,
  // 0.019 and 0.008 (220 Hz sine at half scale, half wet, 48 kHz). The delays,
  // the reverb and the resonators start from silence as an echo or a ring
  // does, and need no priming.
  float primeSec() const {
    switch (algo) {
      case FX_CHORUS:  return kChorusBufferSec;
      case FX_FLANGER: return kFlangerBufferSec;
      case FX_PITCH:   return pitchShifterGrainSec(pot2) + 0.002f;
      default:         return 0.0f;
    }
  }

  // Map the two normalised controls + wet + gate onto the active core's own
  // parameters. Called every sample; the mapping itself runs every kMapEvery
  // samples or at once on a discrete change (see paramsDirty), the mix and
  // the gate every time. A knob therefore moves the core in steps of 0.44 ms
  // at the hardware rate; the cores smooth their parameters.
  void applyParams(float dt) {
    const uint8_t m = modeOf[algo];
    if (dt != mappedDt || m != mappedMode || clockValid != mappedClock ||
        clockPeriod != mappedPeriod || mapCountdown == 0)
      paramsDirty = true;
    else
      mapCountdown--;
    if (paramsDirty) {
      mapParams(dt);
      paramsDirty = false;
      mapCountdown = kMapEvery - 1;
      mappedDt = dt;
      mappedMode = m;
      mappedClock = clockValid;
      mappedPeriod = clockPeriod;
    }
    applyLive();
  }

  // The mix and the gate, every sample: a gate edge must act at once.
  void applyLive() {
    switch (algo) {
      case FX_DELAY:      delay.wet = wet;      delay.hold = gateHi;        break;  // IN2 = hold (infinite repeat)
      case FX_DISTORTION: distortion.wet = wet; break;
      case FX_BITCRUSHER: bitcrusher.wet = wet; break;
      case FX_CHORUS:     chorus.wet = wet;     break;
      case FX_RESONATOR:  resonator.wet = wet;  resonator.dampGate = gateHi; break;  // IN2 = damp/choke
      case FX_TAPE:       tape.wet = wet;       tape.splice = gateHi;       break;  // IN2 = tape-stop splice
      case FX_FLANGER:    flanger.wet = wet;    break;
      case FX_PHASER:     phaser.wet = wet;     break;
      case FX_RINGMOD:    ringmod.wet = wet;    ringmod.octaveDrop = gateHi; break;  // IN2 = octave-down
      case FX_WAVEFOLDER: wavefolder.wet = wet; break;
      case FX_REVERB:     reverb.wet = wet;     reverb.freeze = gateHi;     break;  // IN2 = freeze the tail
      case FX_FREEZE:     freezeC.wet = wet;    freezeC.freeze = gateHi;    break;  // IN2 = freeze gate
      case FX_GLITCH:     glitch.wet = wet;     glitch.force = gateHi;      break;  // IN2 = force a glitch
      case FX_KARPLUS:    karplus.wet = wet;    karplus.dampGate = gateHi;  break;  // IN2 = palm-mute
      case FX_COMB:       comb.wet = wet;       comb.fbKill = gateHi;       break;  // IN2 = choke the feedback
      case FX_PITCH:      pitch.wet = wet;      break;
      default: break;
    }
  }

  // The knob mapping of the active algorithm (powf and friends: not per
  // sample, see applyParams()).
  void mapParams(float dt) {
    const float fs = 1.0f / dt;
    // Arena length in seconds, with a little margin so time reads never hit the
    // very end of the buffer.
    const float arenaSec = (float)arenaLen * dt;
    const float maxSec = arenaSec * 0.92f;
    const uint8_t m = modeOf[algo];

    switch (algo) {
      case FX_DELAY:
        delay.timeSec = clockValid
                          ? clampf(clockPeriod * delayFxClockRatio(pot1), 0.010f, maxSec)
                          : delayFxTimeSec(pot1, maxSec);
        delay.feedback = delayFxFeedback(pot2);
        delay.mode = m;
        break;

      case FX_DISTORTION:
        distortion.drive = distortionDriveGain(pot1);
        distortion.tone = pot2;
        distortion.mode = m;
        break;

      case FX_BITCRUSHER:
        bitcrusher.rateHz = bitcrusherRateHz(pot1, fs);
        bitcrusher.bits = bitcrusherBits(pot2);
        bitcrusher.mode = m;
        break;

      case FX_CHORUS:
        chorus.rateHz = chorusRateHz(pot1);
        chorus.depth = pot2;
        chorus.mode = m;
        break;

      case FX_RESONATOR:
        resonator.pitchHz = resonatorPitchHz(pot1);
        resonator.structure = pot2;   // character = timbre spread
        resonator.damping = 0.55f;    // fixed musical decay (only 2 live knobs)
        resonator.mode = m;
        break;

      case FX_TAPE:
        tape.timeSec = clockValid
                         ? clampf(clockPeriod * delayFxClockRatio(pot1), 0.010f, maxSec)
                         : tapeEchoTimeSec(pot1, maxSec);
        // Worn tape gives more repeats: the character knob raises the age and
        // the loop gain together. The core cancels its saturator's gain, so
        // tape.feedback is the small-signal loop gain: 0.30 + 0.90 * char^2,
        // 0.30 at the bottom and 1.2 at the top. Repeats decay up to about
        // 90 % of the knob and sustain above it at every rate. A linear map
        // put the top at 1.05, where the loop's own losses at age 1 (the
        // low-pass and the dropouts) made it sustain at some rates and decay
        // at 48 kHz.
        tape.age = pot2;
        tape.feedback = 0.30f + 0.90f * pot2 * pot2;
        break;

      case FX_FLANGER:
        // Manual mode (the main knob fully down): the character knob sweeps by
        // hand and the feedback keeps its last value, as in mod2-flanger. The
        // old map put the sweep on the main knob, which manual mode pins
        // below 3 %: the notch sat at the bottom of its range.
        flanger.manual = flangerManual(pot1);
        flanger.rateHz = flangerRateHz(pot1);
        if (flanger.manual) flanger.manualPos = pot2;
        else                flanger.feedback = flangerFeedback(pot2);
        flanger.depth = 0.7f;
        flanger.shape = m;
        break;

      case FX_PHASER:
        // Manual mode as for the flanger (mod2-phaser does the same).
        phaser.manual = phaserManual(pot1);
        phaser.rateHz = phaserRateHz(pot1);
        if (phaser.manual) phaser.manualPos = pot2;
        else               phaser.feedback = phaserFeedback(pot2);
        phaser.depth = 0.8f;
        phaser.stageSel = m;
        break;

      case FX_RINGMOD:
        if (m == RINGMOD_TRACK) ringmod.trackRatio = ringModTrackRatio(pot1);
        else                    ringmod.carrierHz = ringModCarrierHz(pot1);
        ringmod.shape = pot2;         // character = sine->tri->square
        ringmod.amBlend = 0.2f;
        ringmod.mode = m;
        break;

      case FX_WAVEFOLDER:
        wavefolder.foldGain = wavefolderFoldGain(pot1);
        wavefolder.offset = wavefolderOffset(pot2);  // character = symmetry
        wavefolder.toneHz = 18000.0f;
        // .mode is driven via setMode() (crossfade); modeOf kept in sync.
        break;

      case FX_REVERB:
        reverb.sizeScale = reverbSizeScale(pot1);
        reverb.decayGain = reverbDecayGain(pot2);  // character = decay
        reverb.damping = 0.5f;
        reverb.mode = m;
        break;

      case FX_FREEZE:
        freezeC.loopLen = freezeLoopLenSec(pot1, maxSec);
        freezeC.position = pot2;   // character = scan position
        freezeC.xfadeLen = 0.030f;
        freezeC.mode = m;
        break;

      case FX_GLITCH:
        // 20 ms floor: the shortest chunk of glitchDelayTimeSec() and of
        // mod2-glitch-delay's clocked time.
        glitch.timeSec = clockValid
                           ? clampf(clockPeriod * glitchDelayClockRatio(pot1), 0.020f, maxSec)
                           : glitchDelayTimeSec(pot1, maxSec);
        glitch.chaos = glitchDelayChaos(pot2);
        glitch.feedback = 0.4f;
        glitch.palette = m;
        break;

      case FX_KARPLUS:
        karplus.pitchHz = karplusPitchHz(pot1);
        karplus.damping = pot2;    // character = brightness/decay
        karplus.colour = 0.5f;
        karplus.mode = m;
        break;

      case FX_COMB:
        comb.freqHz = combFreqHz(pot1, true);
        comb.feedback = combFeedback(pot2);  // character = bipolar resonance
        comb.damping = 0.3f;
        comb.mode = m;
        break;

      case FX_PITCH:
        pitch.mode = m;
        pitch.semitones = pitchShifterSemitones(pot1, true);
        pitch.detuneCents = mapClampf(pot1, 0.0f, 1.0f, 2.0f, 40.0f);
        pitch.grainSec = pitchShifterGrainSec(pot2);  // character = grain
        pitch.feedback = 0.0f;
        break;

      default: break;
    }
  }

  // Run one sample of the active core (no fade / no bypass applied here).
  float processActive(float in, float dt) {
    switch (algo) {
      case FX_DELAY:       return delay.process(in, dt);
      case FX_DISTORTION:  return distortion.process(in, dt);
      case FX_BITCRUSHER:  return bitcrusher.process(in, dt);
      case FX_CHORUS:      return chorus.process(in, dt);
      case FX_RESONATOR:   return resonator.process(in, dt);
      case FX_TAPE:        return tape.process(in, dt);
      case FX_FLANGER:     return flanger.process(in, dt);
      case FX_PHASER:      return phaser.process(in, dt);
      case FX_RINGMOD:     return ringmod.process(in, dt);
      case FX_WAVEFOLDER:  return wavefolder.process(in, dt);
      case FX_REVERB:      return reverb.process(in, dt);
      case FX_FREEZE:      return freezeC.process(in, dt);
      case FX_GLITCH:      return glitch.process(in, dt);
      case FX_KARPLUS:     return karplus.process(in, dt);
      case FX_COMB:        return comb.process(in, dt);
      case FX_PITCH:       return pitch.process(in, dt);
      default:             return in;
    }
  }

  // The wet part of the active core's output on this sample. Each core
  // returns dry + (wet - dry) * w, with its own mix w (some cores smooth
  // it) and the dry input after audioIn(). The wet part is that output less
  // the dry part, (1 - w) * dry. Karplus is the one core whose dry signal is
  // not the input but its excitation (the pluck burst and a part of the
  // input), which it does not keep; there the wet part is w times the
  // string, read again from the line: the core read the string at d
  // samples, wrote one sample, and so finds it now at d + 1.
  //
  // This reads each core's own mix as the core used it on this sample:
  // TapeEchoCore::wetS, WavefolderCore::wetS, ReverbCore::wetS,
  // FreezeCore::wetS and ::freezeMix, GlitchDelayCore::wetS,
  // CombCore::wetSmooth, PitchShifterCore::wetS and KarplusCore::sWet; the
  // other cores mix with `wet` as the platform sets it. For Karplus it also
  // reads ::sPitchHz, ::loopDelay and ::line and repeats the core's read. A
  // core that changes how it smooths or applies its mix, or how Karplus
  // reads its string, must change this function too: else dry signal leaks
  // into the trimmed part. The web tests check this against mix sweeps.
  float wetPart(float in, float out, float dt) const {
    float w;
    switch (algo) {
      case FX_TAPE:    w = tape.wetS; break;
      case FX_WAVEFOLDER: w = wavefolder.wetS; break;
      case FX_REVERB:  w = reverb.wetS; break;
      case FX_FREEZE:  w = clampf(freezeC.wetS, 0.0f, 1.0f) * freezeC.freezeMix; break;
      case FX_GLITCH:  w = glitch.wetS; break;
      case FX_COMB:    w = comb.wetSmooth; break;
      case FX_PITCH:   w = pitch.wetS; break;
      case FX_KARPLUS: {
        w = clampf(karplus.sWet, 0.0f, 1.0f);
        if (!(w > 0.0f)) return 0.0f;
        const float d = clampNanHi((1.0f / dt) / karplus.sPitchHz - karplus.loopDelay, 2.0f,
                                   (float)(karplus.line.len - 2));
        return w * karplus.line.read(d + 1.0f);
      }
      default:         w = wet; break;  // the cores that mix with `wet` as it is
    }
    if (!(w > 0.0f)) return 0.0f;
    return out - (1.0f - w) * audioIn(in);
  }

  // -----------------------------------------------------------------------
  // Main entry — advance one sample of `dt` seconds; returns the mixed output.
  // -----------------------------------------------------------------------
  float process(float in, float dt) {
    // --- clock (only the time-based algorithms read it) --------------------
    // An edge that gives a new period, or a clock that lets go, changes
    // clockPeriod or clockValid, and applyParams() maps the knobs again on
    // this sample: the delay time moves at the edge.
    if (dt != clockLimitDt) {
      clockLimit = clockLimitFor(dt);
      clockLimitDt = dt;
    }
    clockValid = clock.process(clockEdge, clockLimit);
    clockEdge = false;
    clockPeriod = clockValid ? (float)clock.period * dt : 0.0f;

    // --- click-free algorithm switch state machine -------------------------
    if (swState == SW_FADE_OUT) {
      fadeGain -= dt / kFadeSec;
      if (fadeGain <= 0.0f) {
        fadeGain = 0.0f;
        // Perform the swap at silence: the arena clear inside initActive()
        // happens while muted, so the (potentially long) clear can't click.
        algo = pendingAlgo;
        initActive();
        primeLeft = (uint32_t)(primeSec() / dt);
        swState = SW_FADE_IN;
      }
    } else if (swState == SW_FADE_IN) {
      if (primeLeft > 0) primeLeft--;  // still muted: the line fills
      else fadeGain += dt / kFadeSec;
      if (fadeGain >= 1.0f) {
        fadeGain = 1.0f;
        swState = SW_NORMAL;
      }
    }

    // --- map controls + run the active algorithm ---------------------------
    applyParams(dt);
    float wetOut = processActive(in, dt);

    // --- wet trim: after the core, so no loop inside it sees the trim ------
    // A trim of 1 leaves the output as the core gave it, bit for bit; so
    // does a mix of 0 (the wet part is 0).
    const float trimT = fxWetTrim(algo, modeOf[algo]);
    if (trimS != trimT) {
      trimS += (trimT - trimS) * clampf(dt / kTrimSec, 0.0f, 1.0f);
      if (fabsf(trimT - trimS) < 1e-6f) trimS = trimT;
    }
    if (trimS != 1.0f) {
      const float wp = wetPart(in, wetOut, dt);
      if (wp != 0.0f) wetOut += (trimS - 1.0f) * wp;
    }

    // IN2 as a plain bypass for algorithms with no specific gate action.
    // audioIn() keeps a NaN or a huge input out of the output.
    if (gateHi && fxGateIsBypass(algo)) wetOut = audioIn(in);

    if (!isFiniteF(wetOut)) wetOut = 0.0f;

    // --- mute envelope over the switch (raised-cosine so it's smooth) ------
    const float g = (swState == SW_NORMAL) ? 1.0f : raisedCosine(clampf(fadeGain, 0.0f, 1.0f));
    float out = wetOut * g;

    // --- output safety + LED activity follower -----------------------------
    out = clampf(out, -1.2f, 1.2f);
    ledEnv += (fabsf(out) - ledEnv) * onePoleCoef(6.0f, dt);
    ledEnv = (ledEnv < 1e-18f) ? 0.0f : ledEnv;
    return out;
  }
};

}  // namespace sc
