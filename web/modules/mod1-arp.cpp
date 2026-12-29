#include "web_module.h"
#include <ArpCore.h>  // Shared arpeggiator engine (also used by the firmware and the Rack module)

/*
	Arp web module: a clocked arpeggiator. Each clock edge plays the next note
	of a chord (16 chords, 12 patterns, 4 inversions) as 1 V/oct pitch, with a
	gate that follows the clock.

	This glue file mirrors rack-plugins/src/mod1-arp.cpp. The chord tables, the
	twelve patterns, the inversion rule and the panel mapping live in
	sc::ArpCore and its sc::arp* helpers; this file owns only the web module's
	I/O. When the Rack module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  PITCH_CONTROL     -> Pitch: the root, 0-35 semitones
		control 1  CHORD_CONTROL     -> Chord, 16 positions
		control 2  STYLE_CONTROL     -> Style, 12 patterns
		control 3  INVERSION_CONTROL -> Inversion 0-3 (the Rack module's
		                                Inversion switch, 0..3)
		input 0    F1_CLOCK_INPUT    -> Clock; the arpeggio steps on a rising edge
		input 1    F2_PITCH_INPUT    -> Pitch CV, added to Pitch; 0-5 V spans the
		                                whole root range (not 1 V/oct)
		output 0   F3_PITCH_OUTPUT   -> Pitch, 1 V/oct, 0..59/12 V (about
	                                4.92 V; the JSON range is 0..5 V)
		output 1   F4_GATE_OUTPUT    -> Gate, 0 or 10 V: the clock, 2 ms late
		light 0    LED_LIGHT         -> Follows the pitch output, 0..1 for 0..5 V

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	There are no settings: the Rack module has no right-click menu items.

	The Rack module draws Inversion as a Trimpot on the button hole; the page
	draws a full-size knob there. The page has no small knob, and a snapped
	knob with four named positions does the same job.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too. The web module adds these:

	- wm_reset() also clears the clock Schmitt trigger. Rack's onReset()
	  resets only the core and the gate delay.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	Apache License 2.0 for the engine. The original Arp firmware is Copyright
	2025 Sean Luke (sean@cs.gmu.edu), from the GRAINS project
	(github.com/eclab/grains). Apache 2.0 requires the license notice to travel
	with the code, and modified files to carry a notice of changes. The notice
	lives at firmwares/hagiwo-mod1/mod1-arp/LICENSE.md; the divergence lists in
	the sketch header, the Rack module and this file are the notice of changes.
	The wasm file built from this glue contains the engine, so the page shows
	that credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { PITCH_CONTROL, CHORD_CONTROL, STYLE_CONTROL, INVERSION_CONTROL, CONTROLS_LEN };
enum InputId { F1_CLOCK_INPUT, F2_PITCH_INPUT, INPUTS_LEN };
enum OutputId { F3_PITCH_OUTPUT, F4_GATE_OUTPUT, OUTPUTS_LEN };
enum LightId { LED_LIGHT, LIGHTS_LEN };

sc::ArpCore core;
wm::SchmittTrigger clockTrigger;

// The gate trails the clock's rising edge so an envelope reads the new note
// rather than the one it replaced; it drops as soon as the clock does.
float gateDelayRemaining = 0.f;
bool gateArmed = false;
bool gateHigh = false;

// Defaults match the Rack module's config*() defaults: root 0, Maj add2, up,
// root position. wm_set_control() puts a control back to its default when it
// gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.f, 0.f, 0.f, 0.f};
float controls[CONTROLS_LEN] = {0.f, 0.f, 0.f, 0.f};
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
	clockTrigger.reset();
	gateArmed = false;
	gateHigh = false;
	gateDelayRemaining = 0.f;
	lights[LED_LIGHT] = 0.f;
}

// The page sends each control as 0..1. Inversion goes back to the Rack
// switch's 0..3, rounded to a whole position as Rack's snapped switch is.
void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
	if (i == INVERSION_CONTROL) controls[i] = roundf(controls[i] * 3.f);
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

	// The three selections are constant across a block.
	const uint8_t chord = sc::arpSelectChord(controls[CHORD_CONTROL]);
	const uint8_t style = sc::arpSelectStyle(controls[STYLE_CONTROL]);
	const uint8_t inversion = (uint8_t)controls[INVERSION_CONTROL];

	uint8_t root = 0;
	for (int s = 0; s < n; s++) {
		// Sum pot (0..1) + CV (0..5 V -> 0..1), clamped, as the Rack module
		// does. wm::clamp turns a NaN into the top of the range, as Rack's
		// clamp() does.
		const float pitch01 = wm::clamp(controls[PITCH_CONTROL] + inputs[F2_PITCH_INPUT][s] / 5.f, 0.f, 1.f);
		root = sc::arpRootSemitone(pitch01);

		// The same 0.1 V / 1 V thresholds as the Rack module.
		if (clockTrigger.process(inputs[F1_CLOCK_INPUT][s], 0.1f, 1.f)) {
			core.step(chord, style, inversion);
			gateDelayRemaining = sc::kArpGateDelaySec;
			gateArmed = true;
			gateHigh = false;
		}

		if (!clockTrigger.isHigh()) {
			gateArmed = false;
			gateHigh = false;
		}
		else if (gateArmed) {
			gateDelayRemaining -= dt;
			if (gateDelayRemaining <= 0.f) {
				gateArmed = false;
				gateHigh = true;
			}
		}

		// Written every sample, not only on the clock, so moving the pitch CV
		// transposes the note already sounding, as in the Rack module.
		outputs[F3_PITCH_OUTPUT][s] = (float)core.pitchSemitone(root) / 12.f;
		outputs[F4_GATE_OUTPUT][s] = gateHigh ? 10.f : 0.f;
	}

	// The LED follows the pitch output, read at the end of the block.
	if (n > 0) lights[LED_LIGHT] = core.pitchCv(root);
}
