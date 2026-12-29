#include "web_module.h"
#include <EgCore.h>  // Shared EG core (also used by the firmware and the Rack module)

/*
	Envelope web module: attack-release envelope with an inverted output and
	an end-of-cycle gate.

	This glue file mirrors rack-plugins/src/mod1-eg.cpp. The envelope, the
	end-of-cycle pulse and the knob mapping live in sc::EgCore and
	sc::egMapParams; this file owns only the web module's I/O. When the Rack
	module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  ATTACK_CONTROL   -> Attack time
		control 1  RELEASE_CONTROL  -> Release time
		control 2  LEVEL_CONTROL    -> Output level
		control 3  TRIG_CONTROL     -> Manual trigger, a momentary button
		input 0    F1_INPUT         -> Trigger: starts the envelope on a rising
		                               edge
		output 0   F2_OUTPUT        -> End-of-cycle gate, a 10 ms pulse of 10 V
		output 1   F3_OUTPUT        -> Inverted envelope, 10 V - envelope
		output 2   F4_OUTPUT        -> Envelope, 0..10 V
		light 0    ENV_LIGHT        -> Follows the envelope

	There are no settings: the Rack module has no right-click menu items.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (closed-form curve and a 33-point time table in place of the
	firmware's tables). The web module adds these:

	- wm_reset() also clears the F1 trigger and the button state. Rack's
	  onReset() resets only the envelope.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The F1 jack is
	  still read sample by sample, so a trigger lands on the right sample. The
	  Manual trigger button acts on the first sample of a block.

	License:
	CC0 1.0 Universal for the engine: the original EG firmware is by HAGIWO,
	published at note.com/solder_state/n/n7499f01be846, and HAGIWO dedicated it
	to the public domain. The notice lives at
	firmwares/hagiwo-mod1/mod1-eg/LICENSE.md. The wasm file built from this
	glue contains the engine, so the page shows that credit and license beside
	the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { ATTACK_CONTROL, RELEASE_CONTROL, LEVEL_CONTROL, TRIG_CONTROL, CONTROLS_LEN };
enum InputId { F1_INPUT, INPUTS_LEN };
enum OutputId { F2_OUTPUT, F3_OUTPUT, F4_OUTPUT, OUTPUTS_LEN };
enum LightId { ENV_LIGHT, LIGHTS_LEN };

sc::EgCore core;
wm::SchmittTrigger inTrig;
wm::BooleanTrigger btnTrig;

// Defaults match the Rack module's config*() defaults: attack and release
// centered, full level.
float controls[CONTROLS_LEN] = {0.5f, 0.5f, 1.f, 0.f};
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
	inTrig.reset();
	btnTrig.reset();
	lights[ENV_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	controls[i] = sc::clampf(v01, 0.f, 1.f);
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

	// Map pots (0..1) to envelope parameters via the shared core. Controls are
	// constant across a block, so this runs once per block; the Rack module
	// runs it per sample on the same values.
	const sc::EgParams ep =
		sc::egMapParams(controls[ATTACK_CONTROL], controls[RELEASE_CONTROL], controls[LEVEL_CONTROL]);

	// Manual trigger button: the edge test runs once per block, and a press
	// fires on the first sample.
	bool button = btnTrig.process(controls[TRIG_CONTROL] > 0.5f);

	float env = 0.f;
	for (int s = 0; s < n; s++) {
		// Fire on a rising edge at F1 (above 1 V) or a button press. Same
		// thresholds as the Rack module's SchmittTrigger.
		const bool gate = inTrig.process(inputs[F1_INPUT][s], 0.1f, 1.f);
		if (gate || button) core.trigger();
		button = false;

		// Advance the envelope by one sample.
		env = core.process(dt, ep);

		// Scale to Rack voltages. EG: 0..1 -> 0..10 V. Inverted EG: mirrored.
		outputs[F4_OUTPUT][s] = env * 10.f;
		outputs[F3_OUTPUT][s] = (1.f - env) * 10.f;
		outputs[F2_OUTPUT][s] = core.eoc ? 10.f : 0.f;
	}

	// LED brightness tracks the envelope level, read at the end of the block.
	if (n > 0) lights[ENV_LIGHT] = env;
}
