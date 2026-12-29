#include "web_module.h"
#include <TardyCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Tardy web module: two channels that delay triggers and gates by up to
	about 853 ms each.

	This glue file mirrors rack-plugins/src/mod1-tardy.cpp. The ring buffers,
	the 2400 Hz tick grid, the knob law and the range select live in
	sc::TardyCore and sc::select3; this file owns only the web module's I/O.
	When the Rack module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  DELAY_A_CONTROL  -> Delay A, 0..1 of the range
		control 1  DELAY_B_CONTROL  -> Delay B, 0..1 of the range
		control 2  RANGE_CONTROL    -> Delay range (short 107 ms · medium 427 ms · long 853 ms)
		control 3  LINK_CONTROL     -> Link B to A's delay knob (latch)
		input 0    F1_INPUT         -> Trigger/gate A
		input 1    F2_INPUT         -> Trigger/gate B
		output 0   F3_OUTPUT        -> Delayed A, 0 or 10 V
		output 1   F4_OUTPUT        -> Delayed B, 0 or 10 V
		light 0    ACTIVITY_LIGHT   -> On while either output is high; dim at
		                               idle while Link is on

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	There are no settings: the Rack module has no right-click menu items.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too. The web module adds these:

	- In Rack, the tooltip of each delay knob asks the core for the delay in
	  milliseconds (TardyDelayQuantity). That number depends on Range, and the
	  page reads only the JSON file, so the page shows the knob position
	  (0..1) with no unit.
	- wm_reset() also clears the two Schmitt triggers, the held output
	  levels and the LED. Rack's onReset() resets only the core.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED value is read at the end of each block. The
	  jacks are still read sample by sample, and the LED still smooths sample
	  by sample.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	Apache License 2.0 for the engine: the original Tardy firmware is
	Copyright 2023 Sean Luke (sean@cs.gmu.edu), from the GRAINS project at
	github.com/eclab/grains. Apache 2.0 requires that notice to travel with
	the code, and requires modified files to carry a notice of changes. The
	notice lives at firmwares/hagiwo-mod1/mod1-tardy/LICENSE.md, and the
	sketch header lists the changes. The wasm file built from this glue
	contains the engine, so the page shows that credit and license beside the
	web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { DELAY_A_CONTROL, DELAY_B_CONTROL, RANGE_CONTROL, LINK_CONTROL, CONTROLS_LEN };
enum InputId { F1_INPUT, F2_INPUT, INPUTS_LEN };
enum OutputId { F3_OUTPUT, F4_OUTPUT, OUTPUTS_LEN };
enum LightId { ACTIVITY_LIGHT, LIGHTS_LEN };

// All of the delay memory and timing lives in the shared core.
sc::TardyCore core;

// The core wants the held gate level, not an edge, so these are read with
// isHigh(), as in the Rack module.
wm::SchmittTrigger gateA;
wm::SchmittTrigger gateB;

wm::SmoothLight activityLight;

// Rack sets an output only when a tick fires, and the jack keeps its last
// voltage between ticks. The glue writes every sample, so it keeps that
// last voltage here.
float heldA = 0.f;
float heldB = 0.f;

// Defaults match the Rack module's config*() defaults: both delays at 0,
// Range long, Link off. wm_set_control() puts a control back to its default
// when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.f, 0.f, 1.f, 0.f};
float controls[CONTROLS_LEN] = {0.f, 0.f, 1.f, 0.f};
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
	gateA.reset();
	gateB.reset();
	heldA = 0.f;
	heldB = 0.f;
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

	// The controls are constant across a block, so set the core once.
	const bool link = controls[LINK_CONTROL] > 0.5f;
	core.setDelay01(0, controls[DELAY_A_CONTROL]);
	core.setDelay01(1, controls[DELAY_B_CONTROL]);
	core.setRange(sc::select3(controls[RANGE_CONTROL]));
	core.setLink(link);

	// The LED at idle: dim while Link is on, so the latch shows at a glance.
	const float idle = link ? 0.08f : 0.f;

	for (int s = 0; s < n; s++) {
		// The same 0.1 V / 1 V thresholds as the Rack module.
		gateA.process(inputs[F1_INPUT][s], 0.1f, 1.f);
		gateB.process(inputs[F2_INPUT][s], 0.1f, 1.f);

		// The core banks dt and fires whole 2400 Hz ticks; the outputs move
		// only when one fires. The core latches a gate shorter than a tick.
		if (core.process(dt, gateA.isHigh(), gateB.isHigh())) {
			heldA = core.out[0] ? 10.f : 0.f;
			heldB = core.out[1] ? 10.f : 0.f;
		}
		outputs[F3_OUTPUT][s] = heldA;
		outputs[F4_OUTPUT][s] = heldB;

		// Full while either output is high, as in the Rack module.
		const bool active = core.out[0] || core.out[1];
		activityLight.setBrightnessSmooth(active ? 1.f : idle, dt);
	}

	lights[ACTIVITY_LIGHT] = activityLight.value;
}
