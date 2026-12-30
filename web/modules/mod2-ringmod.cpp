#include "web_module.h"
#include <RingModCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Ring Mod web module: the audio input is multiplied by an internal carrier
	oscillator. The button changes the carrier mode: Fixed (the knob sets the
	frequency), Track (the carrier follows the input's pitch) or S&H (each
	IN1 trigger picks a random frequency).

	This glue file mirrors rack-plugins/src/mod2-ringmod.cpp. The carrier,
	the pitch tracker and the AM blend live in sc::RingModCore; this file
	owns only the web module's I/O. When the Rack module's process()
	changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  FREQ_CONTROL     -> Carrier frequency, 0.5 Hz at 0 to 5 kHz
		                               at 1 (exponential). In Track mode, the
		                               carrier/pitch ratio, 0.25 to 4.
		control 1  SHAPE_CONTROL    -> Carrier shape: sine, triangle, square
		control 2  MIX_CONTROL      -> Wet/dry mix
		control 3  MODE_CONTROL     -> Carrier mode, a momentary button:
		                               Fixed, Track, S&H
		input 0    SYNC_INPUT       -> Hard sync: each rising edge restarts the
		                               carrier. In S&H mode it also picks a new
		                               random frequency.
		input 1    OCTAVE_INPUT     -> Octave-drop gate: above 1 V, the carrier
		                               falls one octave
		input 2    AUDIO_INPUT      -> audio in, +/-5 V (the CV jack)
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    CARRIER_LIGHT    -> Follows the carrier: it blinks at a
		                               slow carrier and looks steady at an
		                               audio-rate one
		setting 0  AM blend         -> 0%, 25%, 50%, 75% or 100%: how much dry
		                               signal leaks through the multiply. 0% is
		                               a pure ring modulator, 100% is AM.

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the third knob is Mix; the AM blend is a menu item; the button
	acts when it goes down; the LED does not blink the mode's number). The web
	module adds these:

	- The AM blend is a setting with five steps. The Rack module's
	  right-click menu has a slider that can stop anywhere from 0% to 100%,
	  and a web module setting is a choice from a list.
	- The mode does not persist. A web module has no saved state, so every
	  page load starts in Fixed mode. The Rack module keeps the mode in the
	  patch.
	- The web module shows the labeled panel only.
	- wm_reset() also clears the triggers and the LED. Like the Rack
	  module's onReset(), it does not change the AM blend.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The mode button acts on the first sample
	  of a block. The core glides the carrier frequency, so a knob step does
	  not click; a shape or mix step lands at the start of a block.

	License:
	CC0 1.0 Universal for the engine: the Ring Mod firmware is a maddie
	synths original by Madelyn Yeary, dedicated to the public domain. The
	notice lives at firmwares/hagiwo-mod2/mod2-ringmod/LICENSE.md. The wasm
	file built from this glue contains the engine, so the page shows that
	credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { FREQ_CONTROL, SHAPE_CONTROL, MIX_CONTROL, MODE_CONTROL, CONTROLS_LEN };
enum InputId { SYNC_INPUT, OCTAVE_INPUT, AUDIO_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { CARRIER_LIGHT, LIGHTS_LEN };
enum SettingId { BLEND_SETTING, SETTINGS_LEN };

sc::RingModCore core;
sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
wm::SchmittTrigger syncTrigger;
wm::BooleanTrigger modeButton;

// The AM blend steps: setting value v gives a blend of v / BLEND_STEPS.
constexpr int BLEND_STEPS = 4;
int blendStep = 0;  // the Rack param's default, 0 (pure ring mod)

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.55f, 0.f, 1.f, 0.f};
float controls[CONTROLS_LEN] = {0.55f, 0.f, 1.f, 0.f};
float sampleRate = 48000.f;
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float sr) {
	sampleRate = sr > 0.f ? sr : 48000.f;
	dt = 1.f / sampleRate;
	wm_reset();
}

void wm_reset() {
	// The Rack module's onReset().
	inputDc.reset();
	core.reset();
	core.mode = sc::RINGMOD_FIXED;

	syncTrigger.reset();
	modeButton.reset();
	lights[CARRIER_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

void wm_set_setting(int i, int v) {
	if (i == BLEND_SETTING && v >= 0 && v <= BLEND_STEPS) blendStep = v;
}

int wm_get_setting(int i) {
	return i == BLEND_SETTING ? blendStep : 0;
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

	// Mode button: controls are constant across a block, so the edge test
	// runs once per block.
	if (modeButton.process(controls[MODE_CONTROL] > 0.5f))
		core.mode = (core.mode + 1) % sc::RINGMOD_MODE_COUNT;

	// Same pot mappings as the firmware.
	const float freqPot = controls[FREQ_CONTROL];
	core.carrierHz = sc::ringModCarrierHz(freqPot);
	core.trackRatio = sc::ringModTrackRatio(freqPot);
	core.shape = controls[SHAPE_CONTROL];
	core.amBlend = (float)blendStep / (float)BLEND_STEPS;
	core.wet = controls[MIX_CONTROL];

	for (int s = 0; s < n; s++) {
		// IN1: hard-sync the carrier (S&H mode: new random frequency). Same
		// thresholds as the Rack module's SchmittTrigger.
		if (syncTrigger.process(inputs[SYNC_INPUT][s], 0.1f, 1.f))
			core.trigger();

		// Track-mode pitch search: runs every ~50 ms once the decimated
		// buffer fills (the firmware calls this from loop()); no-op otherwise.
		core.analyzePitch(sampleRate);

		core.octaveDrop = inputs[OCTAVE_INPUT][s] > 1.f;

		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT][s] / 5.f, dt);
		const float out = core.process(in, dt);
		outputs[AUDIO_OUTPUT][s] = wm::clamp(out, -1.f, 1.f) * 5.f;
	}

	// The LED follows the carrier, as on the hardware.
	lights[CARRIER_LIGHT] = core.ledLevel();
}
