#include "web_module.h"
#include <MotifCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Motif web module: a clocked melody of 16 notes. Each clock on F1 plays the
	next note on F3 as 1 V/oct pitch and fires a trigger on F4.

	This glue file mirrors rack-plugins/src/mod1-motif.cpp. The melody, its
	noise table and the knob mapping live in sc::MotifCore and
	sc::motifMapParams; this file owns only the web module's I/O and the edge
	detection. When the Rack module's process() changes, change this file to
	match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  VARIANCE_CONTROL -> Variance: how far the phrase pulls the
		                               melody off the pattern (16 steps)
		control 1  RANDOM_CONTROL   -> Random phrase (32 phrases)
		control 2  PATTERN_CONTROL  -> Pattern (32 shapes: the left half
		                               minor, the right half major)
		control 3  RESET_CONTROL    -> Reset to step 1, a momentary button
		input 0    CLOCK_INPUT      -> Clock: one step on each rising edge
		input 1    RESET_INPUT      -> Reset: back to step 1 on a rising edge
		output 0   PITCH_OUTPUT     -> Pitch, 1 V/oct, 0..41/12 V (about
		                               3.417 V)
		output 1   TRIGGER_OUTPUT   -> Trigger, 10 V for 10 ms on each note
		light 0    PITCH_LIGHT      -> Brightness follows the height of the
		                               note

	There are no settings: the Rack module has no right-click menu items.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too. The web module adds these:

	- wm_reset() also clears the triggers, the button state and the output
	  pulse.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample, so a note lands on the right sample. The
	  Reset button acts on the first sample of a block.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	Apache License 2.0 for the engine: the original Motif firmware is
	Copyright 2023 Sean Luke (sean@cs.gmu.edu), from the GRAINS project
	(github.com/eclab/grains). The notice lives at
	firmwares/hagiwo-mod1/mod1-motif/LICENSE.md, and the firmware header's
	"Deliberate changes from the original" list is the notice of changes. The
	wasm file built from this glue contains the engine, so the page shows that
	credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { VARIANCE_CONTROL, RANDOM_CONTROL, PATTERN_CONTROL, RESET_CONTROL, CONTROLS_LEN };
enum InputId { CLOCK_INPUT, RESET_INPUT, INPUTS_LEN };
enum OutputId { PITCH_OUTPUT, TRIGGER_OUTPUT, OUTPUTS_LEN };
enum LightId { PITCH_LIGHT, LIGHTS_LEN };

sc::MotifCore core;

wm::SchmittTrigger clockTrig;
wm::SchmittTrigger resetInputTrig;
wm::BooleanTrigger resetParamTrig;
wm::PulseGenerator triggerPulse;

// Defaults match the Rack module's config*() defaults: medium variance, the
// middle phrase, a minor pattern. wm_set_control() puts a control back to its
// default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 0.5f, 0.25f, 0.f};
float controls[CONTROLS_LEN] = {0.5f, 0.5f, 0.25f, 0.f};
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
	clockTrig.reset();
	resetInputTrig.reset();
	resetParamTrig.reset();
	triggerPulse.reset();
	lights[PITCH_LIGHT] = 0.f;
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

	const sc::MotifParams p =
		sc::motifMapParams(controls[VARIANCE_CONTROL], controls[RANDOM_CONTROL], controls[PATTERN_CONTROL]);

	// Reset button: the edge test runs once per block, and the press acts on
	// the first sample.
	bool btnPress = resetParamTrig.process(controls[RESET_CONTROL] > 0.5f);

	for (int s = 0; s < n; s++) {
		// Reset: a rising edge on F2 or a button press. As in the Rack module,
		// this only rewinds the position; the next clock derives the starting
		// note from the pattern again.
		if (resetInputTrig.process(inputs[RESET_INPUT][s], 0.1f, 1.f)) core.resetPosition();
		if (btnPress) core.resetPosition();
		btnPress = false;

		if (clockTrig.process(inputs[CLOCK_INPUT][s], 0.1f, 1.f)) {
			core.step(p);
			triggerPulse.trigger(10e-3f);
		}

		outputs[PITCH_OUTPUT][s] = sc::motifSemitoneToVolts(core.semitone);
		outputs[TRIGGER_OUTPUT][s] = triggerPulse.process(dt) ? 10.f : 0.f;
	}

	// The LED follows the height of the note, read at the end of the block.
	if (n > 0) lights[PITCH_LIGHT] = (float)core.semitone / (float)sc::kMotifSemitoneMax;
}
