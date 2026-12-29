#include "web_module.h"
#include <SquareVcoCore.h>  // Shared square-wave VCO (also used by the firmware and the Rack module)

/*
	Square VCO web module: square-wave oscillator with sine vibrato, 1 V/oct
	pitch and a chiptune button.

	This glue file mirrors rack-plugins/src/mod2-square-vco.cpp. The oscillator,
	the vibrato LFO, the chiptune octave toggle and the knob mappings
	(sc::squareVcoTune, sc::squareVcoOctaveIdx, sc::squareVcoVibDepth) live in
	SquareVcoCore.h; this file owns only the web module's I/O. When the Rack
	module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  TUNE_CONTROL      -> Fine tune, 1.0..2.0x
		control 1  OCTAVE_CONTROL    -> Octave, 1..32x in 6 steps
		control 2  VIB_DEPTH_CONTROL -> Vibrato depth, 0..5 %
		control 3  CHIPTUNE_CONTROL  -> Button: chiptune mode on and off
		input 0    IN1_INPUT         -> Octave CV, added to the Octave knob
		                                (10 V is the full knob turn)
		input 1    IN2_INPUT         -> Vibrato depth CV, added to the Vibrato
		                                depth knob (10 V is the full knob turn)
		input 2    CV_INPUT          -> 1 V/oct pitch
		output 0   AUDIO_OUTPUT      -> audio, +/-5 V
		light 0    CHIPTUNE_LIGHT    -> Chiptune mode on

	controls[] holds each control in the Rack param's own range (0..1 for
	every one), so the copy of process() reads controls[X_CONTROL] where the
	Rack module reads params[X_PARAM].getValue().

	There are no settings. The Rack module's right-click menu has only the
	panel style (labeled or hardware panel), which does not change the sound.
	The chiptune mode is not a setting either: the Rack module does not save
	it, so neither does the web module.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (standard 1 V/oct pitch, a Vibrato depth knob where the firmware
	fixes the depth at 2 %, the IN1 and IN2 CVs). The web module adds these:

	- The web module shows the labeled panel only.
	- wm_reset() also clears the button state. Rack's onReset() resets the
	  core and turns the chiptune mode off.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The three CV
	  jacks are still read sample by sample.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default.
	- A NaN on the CV jack reads as 0 V. In the Rack module a NaN there
	  stays in the core's phase, and the output sticks at -5 V until reset.
	  A NaN on IN1 or IN2 behaves as in Rack: clamp() turns it into the top
	  of the knob range.

	License:
	CC0 1.0 Universal for the engine: the original Square VCO firmware is by
	HAGIWO, who dedicated it to the public domain. The notice lives at
	firmwares/hagiwo-mod2/mod2-square-vco/LICENSE.md, which links the
	firmware's page on note.com. The wasm file built from this glue contains
	the engine, so the page shows that credit and license beside the web
	module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { TUNE_CONTROL, OCTAVE_CONTROL, VIB_DEPTH_CONTROL, CHIPTUNE_CONTROL, CONTROLS_LEN };
enum InputId { IN1_INPUT, IN2_INPUT, CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { CHIPTUNE_LIGHT, LIGHTS_LEN };

sc::SquareVcoCore core;
wm::BooleanTrigger chiptuneButton;

// Defaults match the Rack module's config*() defaults: tune and octave fully
// counterclockwise, vibrato depth 0.4 (2 %, the firmware's fixed depth).
// wm_set_control() puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.f, 0.f, 0.4f, 0.f};
float controls[CONTROLS_LEN] = {0.f, 0.f, 0.4f, 0.f};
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
	core.chiptuneOn = false;
	chiptuneButton.reset();
	lights[CHIPTUNE_LIGHT] = 0.f;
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

	// Chiptune toggle on a button press. Controls are constant across a
	// block, so the edge test runs once per block.
	if (chiptuneButton.process(controls[CHIPTUNE_CONTROL] > 0.5f)) core.chiptuneOn = !core.chiptuneOn;

	// Fine tune: knob 0..1 -> factor 1.0..2.0.
	core.freqFactor = sc::squareVcoTune(controls[TUNE_CONTROL]);

	const float octKnob = controls[OCTAVE_CONTROL];
	const float vibKnob = controls[VIB_DEPTH_CONTROL];

	for (int s = 0; s < n; s++) {
		// Octave: knob + IN1 CV (+/-5 V -> +/-0.5 of the knob), through the
		// firmware's six thresholds.
		const float octCv = inputs[IN1_INPUT][s] / 10.f;
		core.octaveIndex = sc::squareVcoOctaveIdx(wm::clamp(octKnob + octCv, 0.f, 1.f));

		// Vibrato depth: knob + IN2 CV, in the same way.
		const float vibCv = inputs[IN2_INPUT][s] / 10.f;
		core.vibDepth = sc::squareVcoVibDepth(wm::clamp(vibKnob + vibCv, 0.f, 1.f));

		// 1 V/oct pitch: standard non-inverted (cvMult = 2^volts), as in the
		// Rack module. The core clamps the frequency with sc::clampf, which
		// lets a NaN through, so a NaN here reads as 0 V (see the header).
		const float cv = inputs[CV_INPUT][s];
		core.cvMult = powf(2.f, isnan(cv) ? 0.f : cv);

		// One sample from the shared core: audio in -1..+1 -> +/-5 V.
		outputs[AUDIO_OUTPUT][s] = core.process(dt) * 5.f;
	}

	lights[CHIPTUNE_LIGHT] = core.chiptuneOn ? 1.f : 0.f;
}
