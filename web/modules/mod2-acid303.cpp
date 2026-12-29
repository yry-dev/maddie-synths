#include "web_module.h"
#include <Acid303Core.h>  // Shared Acid303 voice + sequencer (also used by the firmware and the Rack module)

/*
	Acid 303 web module: a 303-style acid bass voice played by a generative
	Turing-machine sequencer, with slides, accents, four scales and six
	waveforms.

	This glue file mirrors rack-plugins/src/mod2-acid303.cpp. The sequencer,
	the voice and the button gestures live in sc::Acid303Core and
	sc::Acid303Button; this file owns only the web module's I/O. When the Rack
	module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  TURING_CONTROL    -> Turing: a locked 8-step pattern (CCW),
		                                random at noon, a locked 16-step pattern
		                                (CW)
		control 1  DECAY_CONTROL     -> Decay + bite
		control 2  TRANSPOSE_CONTROL -> Transpose, -12..+12 semitones, and the
		                                free-run tempo (60..220 ms a step)
		control 3  BUTTON_CONTROL    -> Button: short press = next scale, double
		                                click = next waveform, hold longer than
		                                520 ms = regenerate the pattern
		setting 0  SCALE_SETTING     -> Scale (0 Minor, 1 Phrygian, 2 Dorian,
		                                3 Major). The button changes it, so the
		                                page reads it back.
		setting 1  WAVE_SETTING      -> Waveform (0 Saw, 1 Square, 2 Triangle,
		                                3 Pulse, 4 Supersaw, 5 Sine-ish). The
		                                button changes it too.
		input 0    CLOCK_INPUT       -> Clock: one step on each rising edge
		input 1    ACCENT_INPUT      -> Accent: above 1 V forces accents
		input 2    CV_INPUT          -> Transpose CV, 1 V/oct in whole
		                                semitones, summed with the knob
		output 0   AUDIO_OUTPUT      -> audio, +/-5 V
		light 0    STEP_LIGHT        -> The amp envelope: it pulses on each
		                                gated step

	controls[] holds each control in the Rack param's own range (all four are
	0..1), so the copy of process() reads controls[X_CONTROL] where the Rack
	module reads params[X_PARAM].getValue(). The JSON shows Transpose as
	-12..+12 semitones, the Rack param's display range; the page scales that
	to 0..1 before it reaches the glue.

	Randomness: the core keeps its own xorshift32 generator with a fixed seed,
	and core.reset() reseeds it, as in the Rack module. So each page load
	plays the same patterns. This glue passes no random numbers.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the xorshift generator, no swing, CV summed as semitones). The
	web module adds these:

	- A web module has no "connected" state for a jack. The Rack module
	  free-runs only while IN1 has no cable. Here the core may always
	  free-run: it starts an internal step only when IN1 has had no rising
	  edge for 1.5 s. So a running clock on IN1 drives the steps, as in Rack,
	  and the voice free-runs at once when IN1 is off. The two differ only
	  when a clock on IN1 stops or runs slower than one edge in 1.5 s: Rack
	  then holds the last step, and the web module free-runs.
	- The scale and the waveform are also settings, so a reader can see them
	  and set them from the Settings card. The Rack module has no menu item
	  for them; it keeps them in the patch.
	- The settings do not persist. A web module has no saved state, so every
	  page load starts at the core's defaults (Minor, Supersaw).
	- The glue clamps the CV to +/-10 V before it converts it to semitones.
	  Inside +/-10 V this changes nothing, because the semitone clamp at +/-48
	  already holds from 5 V. A NaN on CV becomes +10 V (wm::clamp), so the
	  transpose goes to +48; in Rack the int conversion of a NaN is undefined.
	- A NaN on a knob puts that knob back to its default. Rack never holds a
	  NaN param, and a NaN Turing value would reach an int conversion in the
	  core.
	- wm_reset() also clears the clock trigger, the button decoder and the
	  LED. Rack's onReset() resets only the core.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample, so a clock edge lands on the right sample.
	  The button decoder runs every sample, as in Rack, so its 350 ms and
	  520 ms limits keep their length; a press or a release lands on the
	  first sample of a block.

	License:
	CC0 1.0 Universal for the engine: the original firmware is MOD303
	"ACIDWALK303" from the modulove MOD2 firmware collection
	(github.com/modulove/MOD2, Firmware/mod303), forked and refactored for
	maddie synths and dedicated to the public domain. The notice lives at
	firmwares/hagiwo-mod2/mod2-acid303/LICENSE.md. The wasm file built from
	this glue contains the engine, so the page shows that credit and license
	beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { TURING_CONTROL, DECAY_CONTROL, TRANSPOSE_CONTROL, BUTTON_CONTROL, CONTROLS_LEN };
enum SettingId { SCALE_SETTING, WAVE_SETTING, SETTINGS_LEN };
enum InputId { CLOCK_INPUT, ACCENT_INPUT, CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { STEP_LIGHT, LIGHTS_LEN };

sc::Acid303Core core;
wm::SchmittTrigger clockTrigger;
wm::SmoothLight stepLight;

// Single-button gesture decoder, shared with the firmware and the Rack module.
sc::Acid303Button button;

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 0.5f, 0.5f, 0.f};
float controls[CONTROLS_LEN] = {0.5f, 0.5f, 0.5f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

int clampi(int x, int lo, int hi) {
	return x < lo ? lo : (x > hi ? hi : x);
}

// Rack's rescale(x, xMin, xMax, yMin, yMax), in the same float order.
float rescale(float x, float xMin, float xMax, float yMin, float yMax) {
	return yMin + (x - xMin) / (xMax - xMin) * (yMax - yMin);
}

}  // namespace

void wm_init(float sampleRate) {
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

void wm_reset() {
	core.reset();
	clockTrigger.reset();
	button = sc::Acid303Button();
	stepLight.reset();
	lights[STEP_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core (see the header comment).
	if (isnan(v01)) {
		controls[i] = CONTROL_DEFAULT[i];
		return;
	}
	controls[i] = sc::clampf(v01, 0.f, 1.f);
}

// The scale and the waveform. The Rack module keeps them in the patch, not in
// a menu (see the header comment).
void wm_set_setting(int i, int v) {
	if (i == SCALE_SETTING) core.scaleMode = clampi(v, 0, 3);
	else if (i == WAVE_SETTING) core.waveMode = clampi(v, 0, 5);
}

int wm_get_setting(int i) {
	if (i == SCALE_SETTING) return core.scaleMode;
	if (i == WAVE_SETTING) return core.waveMode;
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

	const bool buttonDown = controls[BUTTON_CONTROL] > 0.5f;

	for (int s = 0; s < n; s++) {
		// Short press = next scale, double click = next waveform, long hold =
		// regenerate (sc::Acid303Button, the firmware's handleButton). It
		// counts time, so it runs every sample, as in Rack.
		button.update(dt, buttonDown, core);

		// Controls
		core.setTuring(controls[TURING_CONTROL]);
		core.decay01 = controls[DECAY_CONTROL];

		// Transpose: POT3 maps 0..1 -> -12..+12 semitones, plus CV as 1V/Oct.
		// The CV clamp keeps a NaN or a huge voltage out of the int conversion
		// (see the header comment).
		const int potSemis = (int) roundf(rescale(controls[TRANSPOSE_CONTROL], 0.f, 1.f, -12.f, 12.f));
		const int cvSemis = (int) roundf(wm::clamp(inputs[CV_INPUT][s], -10.f, 10.f) * 12.f);
		core.setTranspose(clampi(potSemis + cvSemis, -48, 48));

		core.accentHold = inputs[ACCENT_INPUT][s] > 1.f;

		// Free-run fallback: the core steps on its own only after 1.5 s with no
		// clock edge (see the header comment on the connected state). Internal
		// tempo from the TRANSPOSE knob (60..220 ms), matching the firmware's
		// no-clock demo mode.
		core.freeRun = true;
		core.internalInterval = rescale(controls[TRANSPOSE_CONTROL], 0.f, 1.f, 0.060f, 0.220f);

		// External clock edge advances the sequence. Same thresholds as the
		// Rack module's SchmittTrigger.
		if (clockTrigger.process(inputs[CLOCK_INPUT][s], 0.1f, 1.f)) core.clock();

		const float out = core.process(dt);
		outputs[AUDIO_OUTPUT][s] = out * 5.f;  // -1..1 -> +/-5 V
		stepLight.setBrightnessSmooth(core.lightLevel(), dt);
	}

	lights[STEP_LIGHT] = stepLight.value;
}
