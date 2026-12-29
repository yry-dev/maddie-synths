#include "web_module.h"
#include <MemoirCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Memoir web module: a 4 to 32 second CV and gate recorder. Record a take
	from F1 and F2 (each summed with its knob), then replay it on F3 and F4.

	This glue file mirrors rack-plugins/src/mod1-memoir.cpp. The buffer, the
	frame clock, the transport and the padding of a short take live in
	sc::MemoirCore; this file owns only the web module's I/O. When the Rack
	module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  CV_CONTROL       -> CV in offset, 0..5 V, added to F1
		control 1  GATE_CONTROL     -> Gate in offset, 0..5 V, added to F2
		control 2  LENGTH_CONTROL   -> Length: 0..7 for 4, 8 ... 32 seconds
		control 4  PLAY_CONTROL     -> Button: play the take from the start
		setting 0                   -> Record (0 Off, 1 Record now). Choose
		                               Record now to erase the take and start
		                               a new one. The glue sets it back to Off
		                               when it takes the press, so the page
		                               reads it back.
		input 0    F1_INPUT         -> CV to record, 0..5 V
		input 1    F2_INPUT         -> Gate to record (high above 2.93 V, low
		                               below 1.96 V, with the knob added)
		output 0   F3_OUTPUT        -> CV, 0..5 V
		output 1   F4_OUTPUT        -> Gate, 0 or 10 V
		light 0    LED_LIGHT        -> Blinks while it records, follows the
		                               CV while it plays, dark when idle

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Record: the Rack module keeps it in a param with no panel widget
	(REC_PARAM). Its right-click menu item sets the param to 1, and process()
	sets it back to 0 when it takes the press. Here the setting above does the
	same job: wm_set_setting() writes controls[REC_CONTROL], the copy of
	process() reads it and clears it, and wm_get_setting() reports it. So a
	reader reaches Record from the Settings card, and a stray click on the
	panel cannot erase the take, as in the Rack module.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (Play on the button, Record off the panel). The web module adds
	these:

	- The web module shows the labeled panel only.
	- The take does not persist. The Rack module saves it in the patch; a web
	  module has no saved state, so every page load starts with an empty take.
	- wm_reset() does what Rack's onReset() does (erase the take, reset the
	  transport and the gate) and also clears the triggers, the LED and the
	  Record setting.
	- The Record trigger starts low, not uninitialized. Rack's starts
	  uninitialized, but the Rack module runs for a long time before anyone
	  can open its menu. Here the page can send Record before the first
	  block, and an uninitialized trigger would then ignore it and leave the
	  setting stuck on Record now.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. So Record and
	  Play act on the first sample of a block. The core latches both until
	  the next frame (every 7.8 ms or more), so this moves nothing audible.
	  The jacks are still read sample by sample.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	Apache License 2.0 for the engine: the original Memoir firmware is by
	Sean Luke (sean@cs.gmu.edu), from the GRAINS project
	(github.com/eclab/grains), Copyright 2023 Sean Luke. The notice and the
	notice of changes live at firmwares/hagiwo-mod1/mod1-memoir/LICENSE.md
	and in the sketch header. The wasm file built from this glue contains the
	engine, so the page shows that credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { CV_CONTROL, GATE_CONTROL, LENGTH_CONTROL, REC_CONTROL, PLAY_CONTROL, CONTROLS_LEN };
enum SettingId { REC_SETTING, SETTINGS_LEN };
enum InputId { F1_INPUT, F2_INPUT, INPUTS_LEN };
enum OutputId { F3_OUTPUT, F4_OUTPUT, OUTPUTS_LEN };
enum LightId { LED_LIGHT, LIGHTS_LEN };

sc::MemoirCore core;
wm::BooleanTrigger recTrigger;
wm::BooleanTrigger playTrigger;
wm::SmoothLight ledLight;

// The gate track is read as a level with hysteresis, as in the Rack module.
bool gateIn = false;

// Defaults match the Rack module's config*() defaults. wm_set_control() puts
// a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.f, 0.f, 0.f, 0.f, 0.f};
float controls[CONTROLS_LEN] = {0.f, 0.f, 0.f, 0.f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float sampleRate) {
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

// Rack's onReset(): erase the take as well as the transport.
void wm_reset() {
	core.reset();
	core.erase();
	gateIn = false;
	controls[REC_CONTROL] = 0.f;
	// Start the Record trigger low, so a Record sent before the first block
	// still fires (see the header comment).
	recTrigger.reset();
	recTrigger.process(false);
	playTrigger.reset();
	ledLight.reset();
	lights[LED_LIGHT] = 0.f;
}

// The page sends each control as 0..1. Length is a Rack switch, 0..7 in
// whole steps, so round it: 3/7 * 7 in floats can come out just under 3.
void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN || i == REC_CONTROL) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	const float v = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
	controls[i] = (i == LENGTH_CONTROL) ? roundf(v * 7.f) : v;
}

void wm_set_setting(int i, int v) {
	if (i == REC_SETTING) controls[REC_CONTROL] = v ? 1.f : 0.f;
}

int wm_get_setting(int i) {
	return (i == REC_SETTING && controls[REC_CONTROL] > 0.5f) ? 1 : 0;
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

	// The controls hold for the whole block, so the triggers run once, before
	// the loop. Nothing releases Record, so the press is dropped back here
	// once it has been taken, as in the Rack module.
	if (recTrigger.process(controls[REC_CONTROL] > 0.5f)) {
		core.triggerRecord();
		controls[REC_CONTROL] = 0.f;
	}
	if (playTrigger.process(controls[PLAY_CONTROL] > 0.5f)) core.triggerPlay();

	core.setRate((uint8_t) controls[LENGTH_CONTROL] + 1);

	for (int s = 0; s < n; s++) {
		// Knob + jack, clamped: the firmware's addClamp1023(pot, cv) on a
		// 0..5 V scale. wm::clamp turns a NaN into the top of the range, as
		// Rack's clamp() does.
		const float cvIn = wm::clamp(controls[CV_CONTROL] + inputs[F1_INPUT][s] / 5.f, 0.f, 1.f);
		const float gateLevel = wm::clamp(controls[GATE_CONTROL] + inputs[F2_INPUT][s] / 5.f, 0.f, 1.f);
		// 600 and 400 of a 10-bit ADC, the firmware's thresholds.
		if (gateLevel > 600.f / 1023.f)
			gateIn = true;
		else if (gateLevel < 400.f / 1023.f)
			gateIn = false;

		const sc::MemoirFrame fr = core.process(dt, cvIn, gateIn);

		// The Rack module saves the take in the patch and a web module saves
		// nothing, but the request still has to be taken or it stays raised.
		core.takeStoreRequest();

		outputs[F3_OUTPUT][s] = fr.cv * 5.f;
		outputs[F4_OUTPUT][s] = fr.gate ? 10.f : 0.f;
		ledLight.setBrightnessSmooth(fr.led, dt);
	}

	lights[LED_LIGHT] = ledLight.value;
}
