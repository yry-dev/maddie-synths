#include "web_module.h"
#include <SwitchbladeCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Switchblade web module: sums two CVs, then lag-smooths or fuzzes the sum,
	then attenuverts it about 5 V. F3 is the result and F4 is its mirror.

	This glue file mirrors rack-plugins/src/mod1-switchblade.cpp. The knob
	mapping, the 3-tap median, the lag, the fuzz noise, the attenuverter and
	the 256 Hz control tick live in sc::SwitchbladeCore and
	sc::switchbladeMapParams; this file owns only the web module's I/O. When
	the Rack module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  LEVEL_CONTROL      -> Level: attenuates F1, or is a level
		                                 of its own in Manual
		control 1  ATTENUVERT_CONTROL -> Attenuvert: 0 fully inverted, 0.5
		                                 silent (5 V), 1 unity
		control 2  SHAPE_CONTROL      -> Shape: below 0.5 lag, above 0.5 fuzz
		control 3  MANUAL_CONTROL     -> Level source, a latch (0 is F1
		                                 through Level, 1 is Manual), as in
		                                 the Rack module
		input 0    F1_INPUT           -> CV A, 0..10 V, through Level
		input 1    F2_INPUT           -> CV B, 0..10 V, at unity
		output 0   F3_OUTPUT          -> Processed CV, 0..10 V
		output 1   F4_OUTPUT          -> The same CV mirrored about 5 V
		light 0    OUT_LIGHT          -> Follows F3

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	There are no settings: the Rack module has no right-click menu items.

	The Rack module shows Attenuvert as -100..+100 % (a display scale of 200
	and an offset of -100). The page has no display offset, so the JSON gives
	this knob no unit and no scale, and the page shows its plain 0..1 value.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too. The web module adds these:

	- Random numbers: the core has its own xorshift generator with a fixed
	  seed, and the Rack module uses it as it is. So the web module plays the
	  same fuzz as the Rack module at the same sample rate.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The core ticks at 256 Hz, slower than the
	  block rate, so this changes little.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	Apache License 2.0 for the engine: the original Switchblade firmware is
	by Sean Luke (sean@cs.gmu.edu), from the GRAINS project
	(github.com/eclab/grains), Copyright 2023 Sean Luke. The core is a
	modified version. The notice, and the notice of changes, live at
	firmwares/hagiwo-mod1/mod1-switchblade/LICENSE.md and in the sketch
	header. The wasm file built from this glue contains the engine, so the
	page shows that credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { LEVEL_CONTROL, ATTENUVERT_CONTROL, SHAPE_CONTROL, MANUAL_CONTROL, CONTROLS_LEN };
enum InputId { F1_INPUT, F2_INPUT, INPUTS_LEN };
enum OutputId { F3_OUTPUT, F4_OUTPUT, OUTPUTS_LEN };
enum LightId { OUT_LIGHT, LIGHTS_LEN };

sc::SwitchbladeCore core;

// Defaults match the Rack module's config*() defaults: full Level, unity
// gain, Shape at the centre (no lag, no fuzz), Level source on F1.
// wm_set_control() puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {1.f, 1.f, 0.5f, 0.f};
float controls[CONTROLS_LEN] = {1.f, 1.f, 0.5f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float sampleRate) {
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

void wm_reset() {
	core.reset();
	lights[OUT_LIGHT] = 0.f;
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

	// The latch stands in for the firmware's button-toggled Manual mode.
	core.manualMode = controls[MANUAL_CONTROL] > 0.5f;

	// The knobs change once per block, so map them once per block.
	const sc::SwitchbladeParams p = sc::switchbladeMapParams(
		controls[LEVEL_CONTROL], controls[ATTENUVERT_CONTROL], controls[SHAPE_CONTROL]);

	for (int s = 0; s < n; s++) {
		// The core works in 0..1 CV, so 0..10 V maps onto that range. wm::clamp
		// turns a NaN into the top of the range, as Rack's clamp() does.
		const float inA = wm::clamp(inputs[F1_INPUT][s] / 10.f, 0.f, 1.f);
		const float inB = wm::clamp(inputs[F2_INPUT][s] / 10.f, 0.f, 1.f);

		// The core ticks at its own 256 Hz control rate and holds its output
		// between ticks, so the glue calls it every sample.
		core.process(dt, inA, inB, p);

		outputs[F3_OUTPUT][s] = core.out() * 10.f;
		outputs[F4_OUTPUT][s] = core.inverted() * 10.f;
	}

	// The LED follows F3, read at the end of the block.
	if (n > 0) lights[OUT_LIGHT] = core.out();
}
