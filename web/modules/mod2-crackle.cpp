#include "web_module.h"
#include <CrackleCore.h>  // Shared Crackle voice (also used by the firmware and the Rack module)

/*
	Crackle web module: random snaps, crackles and pops, like a worn record or
	an old radio between stations.

	This glue file mirrors rack-plugins/src/mod2-crackle.cpp. When crackles
	arrive, how long each one lasts and how loud it is all live in
	sc::CrackleCore; this file owns only the web module's I/O. When the Rack
	module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  DENSITY_CONTROL  -> Density, about 1 (left) to 128 (right)
		                               crackles per second
		control 1  GAIN_CONTROL     -> Gain: the volume and how much the
		                               crackles differ in volume
		control 2  LENGTH_CONTROL   -> Longest crackle, 0..15.6 ms
		control 3  TRIG_CONTROL     -> Button: a short press swaps the output
		                               mode; a press held for 0.4 s pops once
		setting 0                   -> Output mode (0 = analog crackles,
		                               1 = digital pops). The button changes
		                               it, so the page reads it back.
		input 0    TRIG_INPUT       -> Trigger: one crackle on each rising edge
		input 1    ACCENT_INPUT     -> Accent gate: above 1 V, every crackle is
		                               at full volume
		input 2    CV_INPUT         -> Density CV: +/-5 V spans the whole range
		                               on top of the knob
		output 0   AUDIO_OUTPUT     -> analog: +/-5 V audio; digital: 0..10 V
		                               pulses
		light 0    CRACKLE_LIGHT    -> On while a crackle sounds, then fades

	The Rack module keeps the output mode in a param with no panel widget
	(MODE_PARAM), set by the short press and by its right-click menu. Here it
	is the setting above, held in controls[MODE_CONTROL] so that the copy of
	process() reads it where the Rack module reads the param. All four panel
	controls are 0..1 in the Rack module, so wm_set_control() needs no scaling.

	Random numbers: the core keeps its own xorshift32 generator with a fixed
	seed, and core.reset() puts the seed back, as in the Rack module and the
	firmware. The Rack module calls no random:: function, so this glue needs
	no stand-in for it, and each page load plays the same crackles.

	The light uses Rack's setBrightnessSmooth() with lambda 25, as the Rack
	module does. wm::SmoothLight has lambda 30 only, so this file copies the
	Rack formula with 25.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (CV goes to DENSITY, not LENGTH). The web module adds these:

	- The web module shows the labeled panel only.
	- The output mode does not persist. A web module has no saved state, so
	  every page load starts on analog crackles.
	- wm_reset() also clears the trigger, the button timer and the light.
	  Rack's onReset() resets the core, and Rack puts the mode param back to
	  analog; wm_reset() does that too.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the light changes once per block too. So the button
	  is down or up for whole blocks: a short press swaps the mode on the first
	  sample of the block after the release. The jacks are still read sample
	  by sample, so a trigger lands on the right sample.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core. A NaN Length would make one
	  crackle last a second.

	License:
	Apache License 2.0 for the engine: the original Crackle firmware is
	Copyright 2024 Sean Luke (sean@cs.gmu.edu), from the GRAINS project
	(github.com/eclab/grains). The notice and the list of changes live at
	firmwares/hagiwo-mod2/mod2-crackle/LICENSE.md and in the firmware header.
	The wasm file built from this glue contains the engine, so the page shows
	that credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { DENSITY_CONTROL, GAIN_CONTROL, LENGTH_CONTROL, TRIG_CONTROL, MODE_CONTROL, CONTROLS_LEN };
enum SettingId { MODE_SETTING, SETTINGS_LEN };
enum InputId { TRIG_INPUT, ACCENT_INPUT, CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { CRACKLE_LIGHT, LIGHTS_LEN };

sc::CrackleCore core;
wm::SchmittTrigger gateTrigger;
float crackleLight = 0.f;  // the light's value between samples

// Short and long press on the one panel button (the firmware's behavior).
float btnHeld = 0.f;
bool btnPrev = false;
bool longFired = false;
constexpr float kLongPress = 0.4f;  // seconds

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 0.7f, 0.35f, 0.f, 0.f};
float controls[CONTROLS_LEN] = {0.5f, 0.7f, 0.35f, 0.f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

int clampi(int x, int lo, int hi) {
	return x < lo ? lo : (x > hi ? hi : x);
}

}  // namespace

void wm_init(float sampleRate) {
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

void wm_reset() {
	core.reset();
	controls[MODE_CONTROL] = 0.f;
	gateTrigger.reset();
	btnHeld = 0.f;
	btnPrev = false;
	longFired = false;
	crackleLight = 0.f;
	lights[CRACKLE_LIGHT] = 0.f;
}

// Only the four panel controls. MODE_CONTROL has no panel widget; only the
// setting and the short press change it.
void wm_set_control(int i, float v01) {
	if (i < 0 || i > TRIG_CONTROL) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

void wm_set_setting(int i, int v) {
	if (i == MODE_SETTING) controls[MODE_CONTROL] = (float) clampi(v, 0, 1);
}

int wm_get_setting(int i) {
	if (i == MODE_SETTING) return (int) roundf(controls[MODE_CONTROL]);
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

	// The button is down or up for the whole block (see the header comment).
	const bool btn = controls[TRIG_CONTROL] > 0.5f;

	for (int s = 0; s < n; s++) {
		// Read inside the loop: a short press changes the mode mid-block.
		const bool digital = controls[MODE_CONTROL] > 0.5f;
		core.setDigital(digital);

		// +/-5 V of CV sweeps the whole density range on top of the knob.
		// wm::clamp, like Rack's clamp(), turns a NaN on the jack into 1.
		const float density = wm::clamp(controls[DENSITY_CONTROL] + inputs[CV_INPUT][s] * 0.2f, 0.f, 1.f);
		core.setParams(density, controls[GAIN_CONTROL], controls[LENGTH_CONTROL]);

		// IN2 is a level gate on the hardware: above 1 V, as in the Rack module.
		core.setAccent(inputs[ACCENT_INPUT][s] > 1.f);

		// One button: a press held 0.4 s pops, a short press swaps the output
		// mode. The same per-sample timer as the Rack module.
		bool buttonTrig = false;
		if (btn) {
			btnHeld += dt;
			if (!longFired && btnHeld >= kLongPress) {
				buttonTrig = true;
				longFired = true;
			}
		}
		else {
			if (btnPrev && !longFired) controls[MODE_CONTROL] = digital ? 0.f : 1.f;
			btnHeld = 0.f;
			longFired = false;
		}
		btnPrev = btn;

		// Fire on an IN1 rising edge or a long press. Same thresholds as the
		// Rack module's SchmittTrigger.
		if (gateTrigger.process(inputs[TRIG_INPUT][s], 0.1f, 1.f) || buttonTrig) core.trigger();

		const sc::CrackleFrame f = core.process(dt);
		// Analog crackles are bipolar audio; digital pops keep upstream's
		// unipolar gate shape, so they read as 0..+10 V.
		outputs[AUDIO_OUTPUT][s] = digital ? f.audio * 10.f : f.audio * 5.f;
		// Rack's setBrightnessSmooth(f.env, dt, 25): a crackle lasts a few
		// milliseconds, so the light rises at once and fades slowly.
		if (f.env < crackleLight) crackleLight += (f.env - crackleLight) * 25.f * dt;
		else crackleLight = f.env;
	}

	lights[CRACKLE_LIGHT] = crackleLight;
}
