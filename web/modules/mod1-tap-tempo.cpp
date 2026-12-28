#include "web_module.h"
#include <TapTempoCore.h>  // Shared tap-tempo timing core (also used by the firmware and the Rack module)

/*
	Tap Tempo web module: a master clock set by taps on the button, with a 4x
	output, a multiply output and two divide outputs.

	This glue file mirrors rack-plugins/src/mod1-tap-tempo.cpp. The tap
	history, the tempo, the output phases and the rate knobs live in
	sc::TapTempoCore and sc::tapTempoFactorFromPot; this file owns only the
	web module's I/O. When the Rack module's process() changes, change this
	file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  MULT_CONTROL     -> F2 multiply rate (1, 2, 3, 4, 8, 16x)
		control 1  DIV1_CONTROL     -> F3 divide rate (1, 2, 3, 4, 8, 16)
		control 2  DIV2_CONTROL     -> F4 divide rate (1, 2, 3, 4, 8, 16)
		control 3  TAP_CONTROL      -> Tap tempo, a momentary button
		output 0   F1_OUTPUT        -> 4x clock, a 1 ms pulse of 10 V
		output 1   F2_OUTPUT        -> Multiply clock, a 1 ms pulse of 10 V
		output 2   F3_OUTPUT        -> Divide clock, a 1 ms pulse of 10 V
		output 3   F4_OUTPUT        -> Divide clock, a 1 ms pulse of 10 V
		light 0    BEAT_LIGHT       -> A 40 ms blink on each master beat

	There are no inputs, as on the hardware and in the Rack module: all four
	jacks are outputs. There are no settings: the Rack module has no
	right-click menu items.

	The core starts at the firmware's default period of 0.5 s (120 BPM), so
	the outputs run as soon as the bench starts. Four taps on the button set
	a new tempo: the average of the last three intervals.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (1 ms pulses in place of the firmware's 5 ms, a 40 ms LED blink
	in place of 10 ms). The web module adds these:

	- wm_reset() also clears the button state and the pulses. Rack's
	  onReset() resets only the core.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. A tap acts on
	  the first sample of a block, so the bench measures tap times in whole
	  blocks. The tempo can differ from the tapped tempo by up to one block
	  per interval.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	CC0 1.0 Universal for the engine: the original Tap Tempo Clock firmware is
	by HAGIWO, published at note.com/solder_state/n/nc05d8e8fd311, and HAGIWO
	dedicated it to the public domain. The notice lives at
	firmwares/hagiwo-mod1/mod1-tap-tempo/LICENSE.md. The wasm file built from
	this glue contains the engine, so the page shows that credit and license
	beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { MULT_CONTROL, DIV1_CONTROL, DIV2_CONTROL, TAP_CONTROL, CONTROLS_LEN };
enum OutputId { F1_OUTPUT, F2_OUTPUT, F3_OUTPUT, F4_OUTPUT, OUTPUTS_LEN };
enum LightId { BEAT_LIGHT, LIGHTS_LEN };

// Timing state lives in the shared core (the same defaults as the firmware).
sc::TapTempoCore clockCore;

wm::BooleanTrigger tapButton;

// A fixed 1 ms pulse on each output, as in the Rack module.
wm::PulseGenerator pulseF1, pulseF2, pulseF3, pulseF4;
wm::PulseGenerator beatPulse;  // LED blink on the master beat

// Defaults match the Rack module's config*() defaults: every rate at 1.
// wm_set_control() puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.f, 0.f, 0.f, 0.f};
float controls[CONTROLS_LEN] = {0.f, 0.f, 0.f, 0.f};
float dt = 1.f / 48000.f;

float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float sampleRate) {
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

void wm_reset() {
	clockCore.reset();
	tapButton.reset();
	pulseF1.reset();
	pulseF2.reset();
	pulseF3.reset();
	pulseF4.reset();
	beatPulse.reset();
	lights[BEAT_LIGHT] = 0.f;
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

// No inputs (see the header comment).
float* wm_input(int) {
	return nullptr;
}

float* wm_output(int i) {
	return (i >= 0 && i < OUTPUTS_LEN) ? outputs[i] : nullptr;
}

float wm_light(int i) {
	return (i >= 0 && i < LIGHTS_LEN) ? lights[i] : 0.f;
}

void wm_process(int n) {
	if (n > WM_BLOCK) n = WM_BLOCK;

	// Tap source: the panel button. The edge test runs once per block, and
	// the tap acts on the first sample.
	bool tapEdge = tapButton.process(controls[TAP_CONTROL] > 0.5f);

	bool beatHigh = false;
	for (int s = 0; s < n; s++) {
		// Advance the shared engine; the knobs are in the same 0..1 domain as
		// the firmware's adc/1023.
		const sc::TapTempoEdges e = clockCore.process(
			dt, tapEdge, controls[MULT_CONTROL], controls[DIV1_CONTROL], controls[DIV2_CONTROL]);
		tapEdge = false;

		// Turn each edge into a 1 ms pulse of 10 V.
		if (e.f1) pulseF1.trigger(1e-3f);
		if (e.f2) pulseF2.trigger(1e-3f);
		if (e.f3) pulseF3.trigger(1e-3f);
		if (e.f4) pulseF4.trigger(1e-3f);

		outputs[F1_OUTPUT][s] = pulseF1.process(dt) ? 10.f : 0.f;
		outputs[F2_OUTPUT][s] = pulseF2.process(dt) ? 10.f : 0.f;
		outputs[F3_OUTPUT][s] = pulseF3.process(dt) ? 10.f : 0.f;
		outputs[F4_OUTPUT][s] = pulseF4.process(dt) ? 10.f : 0.f;

		// The LED blinks for 40 ms on each master beat.
		if (e.beat) beatPulse.trigger(0.04f);
		beatHigh = beatPulse.process(dt);
	}

	// The LED shows the blink, read at the end of the block.
	if (n > 0) lights[BEAT_LIGHT] = beatHigh ? 1.f : 0.f;
}
