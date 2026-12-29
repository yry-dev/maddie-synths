#include "web_module.h"
#include <GeigerCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Geiger web module: on each clock, a coin toss for each of three trigger
	outputs; with PROB3 fully right, exactly one output fires per clock
	(Bernoulli mode).

	This glue file mirrors rack-plugins/src/mod1-geiger.cpp. The probability
	model, the Bernoulli nesting, the trigger width, the random number
	generator and the knob mapping live in sc::GeigerCore and
	sc::geigerMapParams; this file owns only the web module's I/O and the F1
	edge detection. When the Rack module's process() changes, change this
	file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  PROB1_CONTROL    -> Output 1 probability (F2)
		control 1  PROB2_CONTROL    -> Output 2 probability (F3)
		control 2  PROB3_CONTROL    -> Output 3 probability (F4); above
		                               1000/1023 it selects Bernoulli mode
		control 3  MANUAL_CONTROL   -> Manual clock, a momentary button
		input 0    F1_INPUT         -> Clock: each rising edge draws the coins
		output 0   F2_OUTPUT        -> Trigger 1, 10 V for 10 ms
		output 1   F3_OUTPUT        -> Trigger 2, 10 V for 10 ms
		output 2   F4_OUTPUT        -> Trigger 3, 10 V for 10 ms
		light 0    ACTIVITY_LIGHT   -> On while any output is high, then fades

	The core makes a trigger shorter than 10 ms when the clock is faster than
	50 Hz: never wider than half the time since the last clock.

	There are no settings: the Rack module has no right-click menu items.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too. The web module adds these:

	- Random numbers: the Rack module seeds the core from Rack's
	  random::u32() at start and on Initialize, so each instance plays its
	  own pattern. The wasm imports nothing, so it has no host random source:
	  wm_reset() seeds the core with the fixed seed that the other glue files
	  use (0x2545F491). So each page load, and each reset, plays the same
	  pattern. The draws themselves are the core's.
	- wm_reset() also clears the trigger and the button state. Rack's
	  onReset() only resets and seeds the core.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jack is
	  still read sample by sample, so a clock lands on the right sample, and
	  the LED fades sample by sample as in Rack. The Manual clock button acts
	  on the first sample of a block.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	Apache License 2.0 for the engine: the original Geiger firmware is
	Copyright 2023 Sean Luke (sean@cs.gmu.edu), from the GRAINS project
	(github.com/eclab/grains). The notice and the list of changes live at
	firmwares/hagiwo-mod1/mod1-geiger/LICENSE.md and in the firmware header.
	The wasm file built from this glue contains the engine, so the page shows
	that credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

// The seed of the glue files' xorshift stand-ins for Rack's random source
// (mod1-euclidean, mod1-dual-ad-env, mod1-terrain-lfo).
constexpr uint32_t kGlueSeed = 0x2545F491u;

enum ControlId { PROB1_CONTROL, PROB2_CONTROL, PROB3_CONTROL, MANUAL_CONTROL, CONTROLS_LEN };
enum InputId { F1_INPUT, INPUTS_LEN };
enum OutputId { F2_OUTPUT, F3_OUTPUT, F4_OUTPUT, OUTPUTS_LEN };
enum LightId { ACTIVITY_LIGHT, LIGHTS_LEN };

sc::GeigerCore core;

wm::SchmittTrigger clockIn;
wm::BooleanTrigger manualBtn;
wm::SmoothLight activityLight;

// Defaults match the Rack module's config*() defaults: 50% on each output.
// wm_set_control() puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 0.5f, 0.5f, 0.f};
float controls[CONTROLS_LEN] = {0.5f, 0.5f, 0.5f, 0.f};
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
	core.seed(kGlueSeed);
	clockIn.reset();
	manualBtn.reset();
	activityLight.reset();
	lights[ACTIVITY_LIGHT] = 0.f;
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

	const sc::GeigerParams p =
		sc::geigerMapParams(controls[PROB1_CONTROL], controls[PROB2_CONTROL], controls[PROB3_CONTROL]);

	// Manual clock button: the edge test runs once per block, and the press
	// acts on the first sample.
	bool btnPress = manualBtn.process(controls[MANUAL_CONTROL] > 0.5f);

	for (int s = 0; s < n; s++) {
		const bool clockRose = clockIn.process(inputs[F1_INPUT][s], 0.1f, 1.f);

		const sc::GeigerResult r = core.process(dt, clockRose || btnPress, p);
		btnPress = false;

		outputs[F2_OUTPUT][s] = r.out1 ? 10.f : 0.f;
		outputs[F3_OUTPUT][s] = r.out2 ? 10.f : 0.f;
		outputs[F4_OUTPUT][s] = r.out3 ? 10.f : 0.f;
		// 10 ms triggers are hard to see, so the LED fades as in Rack.
		activityLight.setBrightnessSmooth(r.any ? 1.f : 0.f, dt);
	}

	lights[ACTIVITY_LIGHT] = activityLight.value;
}
