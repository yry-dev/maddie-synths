#include "web_module.h"
#include <FluxCore.h>  // Shared Flux voice (also used by the firmware and the Rack module)

/*
	Flux web module: a seven-mode voice that runs from tuned resonance
	through noise to chaos. Modal and Karplus ring and pluck, White, Pink and
	S&H are noise, Quantum follows a Lorenz attractor, and Drone is a slowly
	changing harmonic texture.

	This glue file mirrors rack-plugins/src/mod2-flux.cpp. All seven modes,
	their self-running timers and the output stage live in sc::FluxCore; this
	file owns only the web module's I/O. When the Rack module's process()
	changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  FREQ_CONTROL     -> Frequency: 32 Hz up 5 octaves, before CV
		control 1  RATE_CONTROL     -> Rate: auto-trigger speed, chaos rate
		control 2  CHAR_CONTROL     -> Character: per-mode timbre, brightness or
		                               slew
		control 3  TRIG_CONTROL     -> Button: a short press steps the mode, a
		                               hold of 0.4 s excites or plucks
		setting 0                   -> Mode (0 Modal .. 6 Drone). The button
		                               changes it, so the page reads it back.
		input 0    TRIG_INPUT       -> Trigger: excites or plucks on each rising
		                               edge
		input 1    IN2_INPUT        -> unused; it keeps its index so that input 2
		                               is CV, as in the Rack module's InputId
		                               enum. The JSON leaves it out.
		input 2    CV_INPUT         -> 1 V/oct pitch, added to FREQ
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    TRIG_LIGHT       -> blinks for 50 ms on each excite or pluck,
		                               from the clock, the button or the core's
		                               own timer

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue(). MODE_CONTROL is the Rack module's MODE_PARAM.
	It has no panel widget, so the page sets it only through setting 0, and
	wm_set_control() ignores its index.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (CV is 1 V/oct pitch, not the character pot; the mode is also a
	menu setting). The web module adds these:

	- The mode does not persist. A web module has no saved state, so every
	  page load starts in Modal.
	- wm_reset() also clears the trigger, the button timer and the LED.
	  Rack's onReset() resets the voice, and Rack resets the mode param to
	  Modal; wm_reset() does that too.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. So the button
	  is down or up for whole blocks. The button timer still counts sample by
	  sample, as in the Rack module, so a hold excites 0.4 s after the block
	  where the button went down. The jacks are read sample by sample, so a
	  trigger lands on the right sample.

	License:
	CC0 1.0 Universal for the engine: the original Flux firmware is by
	HAGIWO, who dedicated it to the public domain. The notice lives at
	firmwares/hagiwo-mod2/mod2-flux/LICENSE.md. The repo records no page for
	this firmware, so the page links to HAGIWO's blog. The wasm file built from
	this glue contains the engine, so the page shows that credit and license
	beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { FREQ_CONTROL, RATE_CONTROL, CHAR_CONTROL, TRIG_CONTROL, MODE_CONTROL, CONTROLS_LEN };
enum SettingId { MODE_SETTING, SETTINGS_LEN };
enum InputId { TRIG_INPUT, IN2_INPUT, CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { TRIG_LIGHT, LIGHTS_LEN };

sc::FluxCore core;
wm::SchmittTrigger gateTrigger;
wm::PulseGenerator ledPulse;
wm::SmoothLight trigLight;

// Short and long press on the one panel button (the firmware's behavior).
float btnHeld = 0.f;
bool btnPrev = false;
bool longFired = false;
constexpr float kLongPress = 0.4f;  // seconds

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 0.5f, 0.5f, 0.f, 0.f};
float controls[CONTROLS_LEN] = {0.5f, 0.5f, 0.5f, 0.f, 0.f};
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
	ledPulse.reset();
	btnHeld = 0.f;
	btnPrev = false;
	longFired = false;
	trigLight.reset();
	lights[TRIG_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i > TRIG_CONTROL) return;
	// A NaN would pass sc::clampf and reach the core: a NaN frequency stays
	// in the Karplus delay and the resonator phases for good. Rack never
	// holds a NaN param, so a NaN puts the control back to its default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

void wm_set_setting(int i, int v) {
	if (i == MODE_SETTING) controls[MODE_CONTROL] = (float) clampi(v, 0, sc::kFluxNumModes - 1);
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
		// A short press changes the mode param below, so the core sees the new
		// mode on the next sample, as in the Rack module.
		core.setMode((uint8_t) roundf(controls[MODE_CONTROL]));

		// Pitch: the knob sets 0..5 "volts", CV adds 1 V/oct on top. f = 32 *
		// 2^level. wm::clamp turns a NaN on CV into 2000 Hz, as Rack's clamp
		// does, so the voice recovers when the CV is a number again.
		const float level = controls[FREQ_CONTROL] * 5.f + inputs[CV_INPUT][s];
		const float freq = wm::clamp(32.f * powf(2.f, level), 32.f, 2000.f);
		core.setParams(freq, controls[RATE_CONTROL], controls[CHAR_CONTROL]);

		// One button: a short press steps the mode, a long press excites or
		// plucks. The same per-sample timer as the Rack module.
		bool buttonTrig = false;
		if (btn) {
			btnHeld += dt;
			if (!longFired && btnHeld >= kLongPress) {
				buttonTrig = true;
				longFired = true;
			}
		}
		else {
			if (btnPrev && !longFired) {
				// Released before the long press: step the mode.
				const int m = (int) roundf(controls[MODE_CONTROL]);
				controls[MODE_CONTROL] = (float) ((m + 1) % sc::kFluxNumModes);
			}
			btnHeld = 0.f;
			longFired = false;
		}
		btnPrev = btn;

		// Fire on an IN1 rising edge or a long button press. Same thresholds
		// as the Rack module's SchmittTrigger.
		const bool gate = gateTrigger.process(inputs[TRIG_INPUT][s], 0.1f, 1.f);
		if (gate || buttonTrig) core.trigger();

		// One sample from the shared core: audio in -1..+1 -> +/-5 V. The core
		// flags each excite or pluck, its own timer's too, for the LED.
		const float audio = core.process(dt);
		if (core.consumeFired()) ledPulse.trigger(0.05f);
		outputs[AUDIO_OUTPUT][s] = audio * 5.f;

		trigLight.setBrightnessSmooth(ledPulse.process(dt) ? 1.f : 0.f, dt);
	}

	lights[TRIG_LIGHT] = trigLight.value;
}
