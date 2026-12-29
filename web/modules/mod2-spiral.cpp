#include "web_module.h"
#include <SpiralCore.h>  // Shared Spiral synthesis (also used by the firmware and the Rack module)

/*
	Spiral web module: Shepard tones and other sound illusions in nine modes,
	from an endless rise to a Risset rhythm.

	This glue file mirrors rack-plugins/src/mod2-spiral.cpp. Synthesis lives in
	sc::SpiralCore; this file owns only the web module's I/O. When the Rack
	module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  FREQ_CONTROL     -> Window center, 0..5 octaves above 32 Hz
		control 1  SPEED_CONTROL    -> Sweep speed
		control 2  WIDTH_CONTROL    -> Window width, pitch class (Tritone
		                               explorer), spread (Euler spiral) or
		                               tempo (Risset rhythm)
		control 3  BTN_CONTROL      -> Button: tap for the next mode, hold
		                               0.4 s to flip the direction
		setting 0                   -> Mode (0..8)
		setting 1                   -> Direction (0 Down, 1 Up)
		input 0    IN1_INPUT        -> unused, as in the Rack module; the JSON
		                               leaves it out
		input 1    IN2_INPUT        -> unused, as in the Rack module; the JSON
		                               leaves it out
		input 2    CV_INPUT         -> 1 V/oct, added to the window center
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    DIR_LIGHT        -> on while the direction is Up

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue(). MODE_CONTROL and DIR_CONTROL are the Rack
	module's MODE_PARAM and DIR_PARAM. They have no panel widget, so the page
	reaches them only as the two settings, and wm_set_control ignores them.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (CV is 1 V/oct on the window center, not POT3's A2 line). The web
	module adds these:

	- The two settings do not persist. A web module has no saved state, so every
	  page load starts at the Rack module's defaults.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample. The button is still timed sample by sample, so a long
	  press flips the direction on the same sample as in Rack. A tap shorter
	  than one block still counts: the bench holds each press for one block.
	- wm_reset() also clears the button timing. Rack's onReset() resets the
	  params and the core only.
	- A NaN on a knob puts that knob back to its default, and a NaN on CV
	  counts as 0 V. Rack never holds a NaN param. The Rack module does not
	  clamp its CV, and a NaN there would stay in the core's window and sweep
	  for good.

	License:
	CC0 1.0 Universal for the engine: the original Spiral 4Ever firmware is by
	HAGIWO, who dedicated it to the public domain. The notice lives at
	firmwares/hagiwo-mod2/mod2-spiral/LICENSE.md. The repo records no page for
	this firmware, so the page links to HAGIWO's blog. The wasm file built from
	this glue contains the engine, so the page shows that credit and license
	beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { FREQ_CONTROL, SPEED_CONTROL, WIDTH_CONTROL, BTN_CONTROL, MODE_CONTROL, DIR_CONTROL, CONTROLS_LEN };
enum SettingId { MODE_SETTING, DIR_SETTING, SETTINGS_LEN };
enum InputId { IN1_INPUT, IN2_INPUT, CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { DIR_LIGHT, LIGHTS_LEN };

// The same constants as the Rack module.
constexpr int NUM_MODES = 9;
constexpr float LONG_PRESS = 0.4f;  // seconds

sc::SpiralCore core;

// Short and long press on the single panel button, the Rack module's fields.
float btnHeld = 0.f;
bool btnPrev = false;
bool longFired = false;

// Defaults match the Rack module's config*() defaults: mode 0 (Shepard
// rising), direction Up.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 0.4f, 0.4f, 0.f, 0.f, 1.f};
float controls[CONTROLS_LEN] = {0.5f, 0.4f, 0.4f, 0.f, 0.f, 1.f};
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

// Rack's reset puts every param back to its default, then calls onReset(),
// which resets the core. The mode and the direction are params there, so they
// go back to their defaults here too.
void wm_reset() {
	core.reset();
	controls[MODE_CONTROL] = CONTROL_DEFAULT[MODE_CONTROL];
	controls[DIR_CONTROL] = CONTROL_DEFAULT[DIR_CONTROL];
	btnHeld = 0.f;
	btnPrev = false;
	longFired = false;
	lights[DIR_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	// MODE_CONTROL and DIR_CONTROL have no panel widget; the settings set them.
	if (i < 0 || i >= MODE_CONTROL) return;
	// A NaN would pass sc::clampf and reach the core, where it stays in the
	// window or the sweep for good. Rack never holds a NaN param.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

void wm_set_setting(int i, int v) {
	if (i == MODE_SETTING) controls[MODE_CONTROL] = (float) clampi(v, 0, NUM_MODES - 1);
	else if (i == DIR_SETTING) controls[DIR_CONTROL] = (float) clampi(v, 0, 1);
}

int wm_get_setting(int i) {
	if (i == MODE_SETTING) return (int) roundf(controls[MODE_CONTROL]);
	if (i == DIR_SETTING) return (int) roundf(controls[DIR_CONTROL]);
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

	const bool btn = controls[BTN_CONTROL] > 0.5f;

	for (int s = 0; s < n; s++) {
		// Single button: a short press cycles the mode, a long press flips the
		// direction. The button is constant across a block, but the hold time
		// counts per sample, as in the Rack module.
		if (btn) {
			btnHeld += dt;
			if (!longFired && btnHeld >= LONG_PRESS) {
				controls[DIR_CONTROL] = controls[DIR_CONTROL] > 0.5f ? 0.f : 1.f;
				longFired = true;
			}
		}
		else {
			if (btnPrev && !longFired) {
				const int m = (int) roundf(controls[MODE_CONTROL]);
				controls[MODE_CONTROL] = (float) ((m + 1) % NUM_MODES);
			}
			btnHeld = 0.f;
			longFired = false;
		}
		btnPrev = btn;

		core.setMode((int) roundf(controls[MODE_CONTROL]));
		core.setDirection(controls[DIR_CONTROL] > 0.5f);

		// FREQ spans 0..5 octaves; CV adds 1 V/oct on top. A NaN on CV counts
		// as 0 V (see the header comment).
		const float cv = inputs[CV_INPUT][s];
		const float centerOct = controls[FREQ_CONTROL] * 5.f + (isnan(cv) ? 0.f : cv);
		core.setParams(centerOct, controls[SPEED_CONTROL], controls[WIDTH_CONTROL]);

		// One sample from the shared core: audio in -1..+1 -> +/-5 V.
		outputs[AUDIO_OUTPUT][s] = core.process(dt) * 5.f;
	}

	// LED: lit while the direction is Up.
	lights[DIR_LIGHT] = core.directionUp ? 1.f : 0.f;
}
