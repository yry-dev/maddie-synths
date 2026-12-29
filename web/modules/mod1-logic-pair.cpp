#include "web_module.h"
#include <LogicPairCore.h>  // Shared boolean-logic core (also used by the firmware and the Rack module)

/*
	Logic Pair web module: two gate or CV inputs through one of six logic
	modes (AND/NAND, OR/NOR, XOR/XNOR, compare, max/min, flip-flop), with two
	outputs.

	This glue file mirrors rack-plugins/src/mod1-logic-pair.cpp. The six modes,
	the mode select and the flip-flop state live in sc::LogicPairCore and
	sc::select6; this file owns only the web module's I/O. When the Rack
	module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  MODE_CONTROL     -> Logic mode, six positions
		control 1  OFFSET_A_CONTROL -> Input A offset, 0..5 V added to F1
		control 2  OFFSET_B_CONTROL -> Input B offset, 0..5 V added to F2
		input 0    F1_INPUT         -> Gate or CV A, 5 V is full scale
		input 1    F2_INPUT         -> Gate or CV B, 5 V is full scale
		output 0   F3_OUTPUT        -> Output A, 0 or 10 V (max/min: 0..10 V)
		output 1   F4_OUTPUT        -> Output B, 0 or 10 V (max/min: 0..10 V)
		light 0    OUT_A_LIGHT      -> Follows output A

	There are no settings: the Rack module has no right-click menu items.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too. The web module adds these:

	- wm_reset() also clears the two Schmitt triggers. Rack's onReset()
	  resets only the flip-flops.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	CC0 1.0 Universal for the engine: the original logic firmware is by
	HAGIWO, from the MOD1 firmware collection at
	github.com/modulove/MOD1/tree/main/Firmware, and HAGIWO dedicated it to
	the public domain. The notice lives at
	firmwares/hagiwo-mod1/mod1-logic-pair/LICENSE.md. The wasm file built from
	this glue contains the engine, so the page shows that credit and license
	beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { MODE_CONTROL, OFFSET_A_CONTROL, OFFSET_B_CONTROL, CONTROLS_LEN };
enum InputId { F1_INPUT, F2_INPUT, INPUTS_LEN };
enum OutputId { F3_OUTPUT, F4_OUTPUT, OUTPUTS_LEN };
enum LightId { OUT_A_LIGHT, LIGHTS_LEN };

// Logic state lives in the shared core (the same initial state as the
// firmware).
sc::LogicPairCore core;

// Schmitt triggers for the two gate inputs.
wm::SchmittTrigger schmittA;
wm::SchmittTrigger schmittB;

// Defaults match the Rack module's config*() defaults: AND/NAND, no offsets.
// wm_set_control() puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.f, 0.f, 0.f};
float controls[CONTROLS_LEN] = {0.f, 0.f, 0.f};

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

// The Rack module uses no time step, so the sample rate does not matter here.
void wm_init(float) {
	wm_reset();
}

void wm_reset() {
	core.reset();
	schmittA.reset();
	schmittB.reset();
	lights[OUT_A_LIGHT] = 0.f;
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

	// Map the mode knob (0..1) to one of 6 logic operations via the shared
	// selector. The knob is constant across a block.
	const uint8_t mode = sc::select6(controls[MODE_CONTROL]);

	float outA = 0.f;
	for (int s = 0; s < n; s++) {
		// Sum the offset pot (0..1 -> 0..5 V, the full scale of the MOD1 ADC)
		// with the CV jack, as the Rack module does.
		const float combinedA = controls[OFFSET_A_CONTROL] * 5.f + inputs[F1_INPUT][s];
		const float combinedB = controls[OFFSET_B_CONTROL] * 5.f + inputs[F2_INPUT][s];

		// The core needs the held gate level, not an edge: read isHigh().
		// The same 2 V / 2.5 V thresholds as the Rack module.
		schmittA.process(combinedA, 2.f, 2.5f);
		schmittB.process(combinedB, 2.f, 2.5f);
		const bool digitalA = schmittA.isHigh();
		const bool digitalB = schmittB.isHigh();

		// Normalised levels (0..1) for the compare and max/min modes: 5 V is
		// full scale. wm::clamp turns a NaN into the top of the range, as
		// Rack's clamp() does.
		const float valA01 = wm::clamp(combinedA / 5.f, 0.f, 1.f);
		const float valB01 = wm::clamp(combinedB / 5.f, 0.f, 1.f);

		// Run the shared logic core.
		const sc::LogicPairResult out = core.step(digitalA, digitalB, valA01, valB01, mode);

		// Scale 0..1 to 0..10 V, so a 5 V level in max/min gives 10 V out.
		outputs[F3_OUTPUT][s] = out.outA * 10.f;
		outputs[F4_OUTPUT][s] = out.outB * 10.f;
		outA = out.outA;
	}

	// The LED follows output A, read at the end of the block.
	if (n > 0) lights[OUT_A_LIGHT] = outA;
}
