#include "web_module.h"
#include <ByteCore.h>  // Shared bytebeat engine (also used by the firmware and the Rack module)

/*
	Byte web module: a bytebeat emitter. Sixteen integer formulas over a
	free-running counter make 8-bit music.

	This glue file mirrors rack-plugins/src/mod2-byte.cpp. The sixteen
	formulas, the rate divider and the level stage live in sc::ByteCore; this
	file owns only the web module's I/O. When the Rack module's process()
	changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  PITCH_CONTROL    -> Pitch scaling, 16 steps (step 8 at the
		                               middle is upstream's default)
		control 1  LEVEL_CONTROL    -> Level, 32 steps (16 is unity)
		control 2  BYTE_CONTROL     -> Which of the sixteen formulas
		control 3  BTN_CONTROL      -> Button: a tap cycles the base rate, a hold
		                               of 0.5 s restarts the formula
		setting 0                   -> Base rate (0 = 8000 Hz, 1 = 11025 Hz,
		                               2 = 16384 Hz, 3 = 22050 Hz). The button
		                               changes it, so the page reads it back.
		input 0    RESET_INPUT      -> Reset: a rising edge restarts the formula
		input 1    AUX_INPUT        -> The auxiliary variable x, 0..10 V
		input 2    CV_INPUT         -> Added to BYTE: 10 V sweeps all sixteen
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    LEVEL_LIGHT      -> Size of the output, smoothed

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue(). The Rack module keeps the base rate in a param
	with no panel widget (RATE_PARAM), so controls[] keeps it too, at index
	RATE_CONTROL. The page reaches it only through setting 0.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (IN2 is a continuous input for x, CV sums with the BYTE knob).
	The web module adds these:

	- The base rate does not persist. A web module has no saved state, so every
	  page load starts at the Rack module's default, 16384 Hz.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample. The button logic still runs sample by sample, so a hold
	  restarts the formula after 0.5 s to the sample, as in the Rack module.
	  The jacks are read sample by sample too.
	- A NaN on a knob puts that knob back to its default. Rack never holds a
	  NaN param, and a NaN would reach a float-to-int conversion in the core.
	- A NaN on CV selects formula 0, and a NaN on IN2 sets x to 0. The Rack
	  module gives the same result, but by way of the core's (int) cast of a
	  NaN, which is undefined in C and gives 0 on x86 and on ARM. The glue
	  does not depend on that cast.

	License:
	Apache License 2.0 for the engine: the original Byte firmware is Copyright
	2024 Sean Luke (sean@cs.gmu.edu), from the GRAINS project
	(github.com/eclab/grains), Apache 2.0. The notice lives at
	firmwares/hagiwo-mod2/mod2-byte/LICENSE.md, and the "Deliberate changes
	from the original" list in the sketch header is the notice of changes. The
	wasm file built from this glue contains the engine, so the page shows that
	credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { PITCH_CONTROL, LEVEL_CONTROL, BYTE_CONTROL, BTN_CONTROL, RATE_CONTROL, CONTROLS_LEN };
enum SettingId { RATE_SETTING, SETTINGS_LEN };
enum InputId { RESET_INPUT, AUX_INPUT, CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { LEVEL_LIGHT, LIGHTS_LEN };

// Seconds the button must stay down to restart, as in the Rack module and the
// firmware.
constexpr float LONG_PRESS = 0.5f;

sc::ByteCore core;
wm::SchmittTrigger resetTrigger;
wm::SmoothLight levelLight;

// Short and long press detection on the one panel button (the Rack module's
// btnHeld, btnPrev and longFired).
float btnHeld = 0.f;
bool btnPrev = false;
bool longFired = false;

// Defaults match the Rack module's config*() defaults. wm_set_control() puts
// a knob back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 0.5f, 0.f, 0.f, (float) sc::kByteDefaultRate};
float controls[CONTROLS_LEN] = {0.5f, 0.5f, 0.f, 0.f, (float) sc::kByteDefaultRate};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

int clampi(int x, int lo, int hi) {
	return x < lo ? lo : (x > hi ? hi : x);
}

// A NaN gives 0 before it reaches the core (see the header comment).
float zeroNan(float v) {
	return isnan(v) ? 0.f : v;
}

}  // namespace

void wm_init(float sampleRate) {
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

// The Rack module's onReset() resets the core. Rack's Initialize also puts
// every param back to its default, so the base rate goes back to 16384 Hz.
void wm_reset() {
	core.reset();
	resetTrigger.reset();
	levelLight.reset();
	btnHeld = 0.f;
	btnPrev = false;
	longFired = false;
	controls[RATE_CONTROL] = CONTROL_DEFAULT[RATE_CONTROL];
	lights[LEVEL_LIGHT] = 0.f;
}

// The page sends the three knobs and the button. RATE_CONTROL has no panel
// widget and is not in the JSON controls; the page sets it through setting 0.
void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN || i == RATE_CONTROL) return;
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

void wm_set_setting(int i, int v) {
	if (i == RATE_SETTING) controls[RATE_CONTROL] = (float) clampi(v, 0, sc::kByteNumRates - 1);
}

int wm_get_setting(int i) {
	if (i == RATE_SETTING) return (int) roundf(controls[RATE_CONTROL]);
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

	for (int s = 0; s < n; s++) {
		// One button: a short press cycles the base rate, a long press
		// restarts. This runs per sample, as in the Rack module, so that the
		// hold time counts to the sample.
		const bool btn = controls[BTN_CONTROL] > 0.5f;
		if (btn) {
			btnHeld += dt;
			if (!longFired && btnHeld >= LONG_PRESS) {
				core.restart();
				longFired = true;
			}
		}
		else {
			if (btnPrev && !longFired) {
				const int r = (int) roundf(controls[RATE_CONTROL]);
				controls[RATE_CONTROL] = (float) ((r + 1) % sc::kByteNumRates);
			}
			btnHeld = 0.f;
			longFired = false;
		}
		btnPrev = btn;

		core.setRateIndex((int) roundf(controls[RATE_CONTROL]));

		// Same thresholds as the Rack module's SchmittTrigger.
		if (resetTrigger.process(inputs[RESET_INPUT][s], 0.1f, 1.f)) core.restart();

		core.setPitch(controls[PITCH_CONTROL]);
		core.setLevel(controls[LEVEL_CONTROL]);
		// CV rides on top of the knob: 10 V sweeps the whole table, so a ramp
		// or a sequencer scans the sixteen formulas.
		core.setExpression(zeroNan(controls[BYTE_CONTROL] + inputs[CV_INPUT][s] / 10.f));
		core.setAux(zeroNan(inputs[AUX_INPUT][s] / 10.f));

		const sc::ByteFrame f = core.process(dt);
		outputs[AUDIO_OUTPUT][s] = f.audio * 5.f;  // -1..1 -> +/-5 V
		levelLight.setBrightnessSmooth(f.env, dt);
	}

	lights[LEVEL_LIGHT] = levelLight.value;
}
