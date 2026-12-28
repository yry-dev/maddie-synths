#include "web_module.h"
#include <TerrainLfoCore.h>  // Shared terrain core (also used by the firmware and the Rack module)

/*
	Terrain LFO web module: three slow LFOs that read random "terrain"
	wavetables at three close speeds, with random slow-downs.

	This glue file mirrors rack-plugins/src/mod1-terrain-lfo.cpp. The terrain
	generation, the read-back, the slow-downs ("SloMo"), the output smoothing
	and the knob mapping live in sc::TerrainLfoCore and sc::terrainMapParams;
	this file owns only the web module's I/O and the Rack module's loop
	emulation. When the Rack module's process() changes, change this file to
	match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  SPEED_CONTROL    -> Base speed, 0.01 .. 3 Hz
		control 1  SLOMO_CONTROL    -> SloMo probability
		control 2  KNOTS_CONTROL    -> Knots per waveform, 3..12, read when
		                               the terrains are made
		control 3  GEN_CONTROL      -> Generate new terrains, a momentary
		                               button
		input 0    F1_INPUT         -> Speed CV, 0..5 V adds 0..1 Hz
		output 0   F2_OUTPUT        -> Terrain 1 (speed x0.9), 0..10 V
		output 1   F3_OUTPUT        -> Terrain 2 (speed x1.0), 0..10 V
		output 2   F4_OUTPUT        -> Terrain 3 (speed x1.1), 0..10 V
		light 0    GEN_LIGHT        -> On for 200 ms after each Generate

	There are no settings: the Rack module has no right-click menu items.

	Loop emulation: as in the Rack module, the core runs whole firmware loop
	iterations at LOOP_HZ (1 kHz), not one step per sample, because the
	output smoothing and the SloMo odds are per-iteration quantities. This is
	timing for the core, copied from the Rack module, not part of the
	algorithm.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too. The web module adds these:

	- The seed for each new set of terrains comes from a small xorshift
	  generator with a fixed seed, not from Rack's random::u32(). So each page
	  load starts with the same three terrains, and the Generate button steps
	  through the same series. The firmware seeds from analog noise and
	  micros(), so the hardware makes new terrains at each power-up. The core
	  draws everything else from its own generator, seeded by that value.
	- wm_reset() also clears the GEN trigger, the loop accumulator and the
	  LED timer. Rack's onReset() resets only the core and makes new terrains.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The F1 jack is
	  still read sample by sample. The Generate button acts on the first
	  sample of a block.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	MIT License for the engine: the original Terrain LFO firmware is the
	mod1-1D-wavetable sketch by Robert Heel (rob-scape) for the HAGIWO MOD1,
	from hgw-mod1-firmwares (github.com/rob-scape/hgw-mod1-firmwares),
	Copyright (c) 2025 Robert Heel, Copyright (c) 2026 Madelyn Yeary. The
	notice lives at
	firmwares/hagiwo-mod1/mod1-terrain-lfo/LICENSE.md. The wasm file built
	from this glue contains the engine, so the page shows that credit and
	license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

// Emulated Arduino loop rate, as in the Rack module.
constexpr float LOOP_HZ = 1000.f;

enum ControlId { SPEED_CONTROL, SLOMO_CONTROL, KNOTS_CONTROL, GEN_CONTROL, CONTROLS_LEN };
enum InputId { F1_INPUT, INPUTS_LEN };
enum OutputId { F2_OUTPUT, F3_OUTPUT, F4_OUTPUT, OUTPUTS_LEN };
enum LightId { GEN_LIGHT, LIGHTS_LEN };

// Uniform random 32-bit numbers, the stand-in for Rack's random::u32().
// xorshift32 with a fixed seed.
uint32_t rngState = 0x2545F491u;

uint32_t randomU32() {
	rngState ^= rngState << 13;
	rngState ^= rngState >> 17;
	rngState ^= rngState << 5;
	return rngState;
}

// Terrain state lives in the shared core (the same engine as the firmware).
sc::TerrainLfoCore core;

// Fractional loop-iteration accumulator and generate-LED timer.
float loopAccum = 0.f;
float blinkRemaining = 0.f;

wm::SchmittTrigger genTrigger;

// Defaults match the Rack module's config*() defaults: middle speed, no
// SloMo, middle knot count. wm_set_control() puts a control back to its
// default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 0.f, 0.5f, 0.f};
float controls[CONTROLS_LEN] = {0.5f, 0.f, 0.5f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float sampleRate) {
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

// The Rack module's onReset(): reset the core and make new terrains with the
// present Knots value. At wm_init() the Knots control holds its default, so
// this also does what the Rack module's constructor does.
void wm_reset() {
	core.reset();
	core.regenerate((int) wm::clamp(3.f + controls[KNOTS_CONTROL] * 9.f, 3.f, 12.f), randomU32());
	genTrigger.reset();
	loopAccum = 0.f;
	blinkRemaining = 0.f;
	lights[GEN_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

// No settings (see the header comment).
void wm_set_setting(int, int) {}

int wm_get_setting(int) {
	return 0;
}

float* wm_input(int i) {
	return (i >= 0 && i < INPUTS_LEN) ? inputs[i] : nullptr;
}

float* wm_output(int i) {
	return (i >= 0 && i < OUTPUTS_LEN) ? outputs[i] : nullptr;
}

float wm_light(int i) {
	return (i >= 0 && i < LIGHTS_LEN) ? lights[i] : 0.f;
}

void wm_process(int n) {
	if (n > WM_BLOCK) n = WM_BLOCK;

	// The knobs are constant across a block, so map them once.
	const sc::TerrainParams tp =
		sc::terrainMapParams(controls[SPEED_CONTROL], controls[SLOMO_CONTROL], controls[KNOTS_CONTROL]);

	// GEN button: make three new terrains and light the LED. Rack tests the
	// param with a Schmitt trigger at its default 0 / 1 thresholds; here the
	// test runs once per block, before the first sample.
	if (genTrigger.process(controls[GEN_CONTROL], 0.f, 1.f)) {
		core.regenerate(tp.knots, randomU32());
		blinkRemaining = 0.2f;  // 200 ms, like the firmware's blinkDuration
	}

	const float fwDt = 1.f / LOOP_HZ;
	for (int s = 0; s < n; s++) {
		// F1: speed CV, 0..5 V -> 0..1 Hz. wm::clamp turns a NaN into the top
		// of the range, as Rack's clamp() does.
		const float cvHz = wm::clamp(inputs[F1_INPUT][s], 0.f, 5.f) / 5.f;

		// Run whole loop iterations at LOOP_HZ, and keep the fraction.
		loopAccum += LOOP_HZ * dt;
		int iters = (int) loopAccum;
		loopAccum -= (float) iters;
		if (iters < 0) iters = 0;
		if (iters > 64) iters = 64;
		for (int i = 0; i < iters; i++) core.step(fwDt, tp.baseHz, cvHz, tp.intensity);

		// The terrains are 0..1 -> 0..10 V.
		outputs[F2_OUTPUT][s] = wm::clamp(core.out[0] * 10.f, 0.f, 10.f);
		outputs[F3_OUTPUT][s] = wm::clamp(core.out[1] * 10.f, 0.f, 10.f);
		outputs[F4_OUTPUT][s] = wm::clamp(core.out[2] * 10.f, 0.f, 10.f);

		if (blinkRemaining > 0.f) blinkRemaining -= dt;
	}

	// The LED is on while the generate timer runs, read at the end of the
	// block.
	if (n > 0) lights[GEN_LIGHT] = blinkRemaining > 0.f ? 1.f : 0.f;
}
