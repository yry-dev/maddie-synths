#include "web_module.h"
#include <DivMultCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Div Mult web module: two clock dividers and multipliers in one. Each ratio
	knob sweeps 21 ratios, from x16 through x1 to /96, and F4 repeats the
	clock at x1.

	This glue file mirrors rack-plugins/src/mod1-divmult.cpp. Both option
	tables, the divider, the multiplier, the ratio hysteresis and both
	pulse-width rules live in sc::DivMultCore; this file owns only the web
	module's I/O. When the Rack module's process() changes, change this file
	to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  RATIO_A_CONTROL  -> Track A ratio, 21 slots: x16, x7, x6,
		                               x5, x4, x3, swing 2, x2, x1, /2,
		                               /2 offset 1, /3, /4, /4 offset 2, /6,
		                               /8, /16, /24, /32, /64, /96
		control 1  RATIO_B_CONTROL  -> Track B ratio, the same 21 slots
		control 2  WIDTH_CONTROL    -> Pulse width, shared by all three outputs
		control 3  RESET_CONTROL    -> Reset both tracks, a momentary button
		input 0    F1_CLOCK_INPUT   -> Clock
		output 0   F2_A_OUTPUT      -> Track A, 0/10 V
		output 1   F3_B_OUTPUT      -> Track B, 0/10 V
		output 2   F4_THRU_OUTPUT   -> Clock thru at x1, 0/10 V
		light 0    ACTIVITY_LIGHT   -> Full while A is high, 0.4 while only
		                               B is high, 0.1 while only the thru is
		                               high

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	There are no settings: the Rack module has no right-click menu items.

	Ratio names: in Rack, the two ratio knobs use DivMultRatioQuantity, so the
	tooltip names the ratio that plays (for example "/4 offset 2"). The page
	shows the plain 0..1 knob value instead. The slot list above gives the
	order; each slot is 1/21 of the knob.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the GRAINS firmwares that the Rack module's header lists
	applies here too. The web module adds these:

	- wm_reset() also clears the clock trigger, the button state and the LED.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample. The core still gets the knob values on every sample, so
	  the ratio debounce counts samples as in Rack. The F1 jack is read sample
	  by sample, so each clock edge lands on the right sample. The Reset button
	  acts on the first sample of a block.
	- The LED is the smoothed value after the last sample of a block.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	Apache License 2.0 for the engine: the original Divvy and Multiple
	firmwares are Copyright 2023 Sean Luke (sean@cs.gmu.edu), from the GRAINS
	project (github.com/eclab/grains), Apache 2.0. The notice lives at
	firmwares/hagiwo-mod1/mod1-divmult/LICENSE.md, and the list of deliberate
	divergences in the sketch header is the notice of changes. The wasm file
	built from this glue contains the engine, so the page shows that credit
	and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { RATIO_A_CONTROL, RATIO_B_CONTROL, WIDTH_CONTROL, RESET_CONTROL, CONTROLS_LEN };
enum InputId { F1_CLOCK_INPUT, INPUTS_LEN };
enum OutputId { F2_A_OUTPUT, F3_B_OUTPUT, F4_THRU_OUTPUT, OUTPUTS_LEN };
enum LightId { ACTIVITY_LIGHT, LIGHTS_LEN };

sc::DivMultCore core;
wm::SchmittTrigger clockTrigger;
wm::BooleanTrigger resetBtnTrigger;
wm::SmoothLight activityLight;

// Defaults match the Rack module's config*() defaults: both ratios in the
// middle of the x1 slot, (8 + 0.5) / 21, and half width. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float kUnityPot = ((float)sc::kDivMultUnity + 0.5f) / (float)sc::kDivMultOptions;
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {kUnityPot, kUnityPot, 0.5f, 0.f};
float controls[CONTROLS_LEN] = {kUnityPot, kUnityPot, 0.5f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float sampleRate) {
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

// The Rack module's onReset(), plus the trigger, button and LED state.
void wm_reset() {
	core.reset();
	clockTrigger.reset();
	resetBtnTrigger.reset();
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

	// Reset button: the edge test runs once per block, and the press acts on
	// the first sample.
	bool resetPress = resetBtnTrigger.process(controls[RESET_CONTROL] > 0.5f);

	for (int s = 0; s < n; s++) {
		if (resetPress) core.reset();
		resetPress = false;

		// Ratios and width, mapped by the same helpers as in the firmware and
		// the Rack module. The core applies the selector hysteresis and
		// debounces a ratio change itself (upstream's OPTION_WAIT), so it gets
		// the knobs on every sample, as in Rack.
		core.setRatioPot(0, controls[RATIO_A_CONTROL]);
		core.setRatioPot(1, controls[RATIO_B_CONTROL]);
		core.setOption(2, sc::kDivMultUnity);  // F4 is always the x1 thru
		core.setPulseWidth(controls[WIDTH_CONTROL]);

		const bool clockRose = clockTrigger.process(inputs[F1_CLOCK_INPUT][s], 0.1f, 1.f);
		core.step(dt, clockRose);

		const bool a = core.out(0);
		const bool b = core.out(1);
		const bool thru = core.out(2);

		outputs[F2_A_OUTPUT][s] = a ? 10.f : 0.f;
		outputs[F3_B_OUTPUT][s] = b ? 10.f : 0.f;
		outputs[F4_THRU_OUTPUT][s] = thru ? 10.f : 0.f;

		// Full for A, dim for B, dimmest for the thru, which fires on every
		// clock and would otherwise wash the other two out.
		const float led = a ? 1.f : (b ? 0.4f : (thru ? 0.1f : 0.f));
		activityLight.setBrightnessSmooth(led, dt);
	}

	lights[ACTIVITY_LIGHT] = activityLight.value;
}
