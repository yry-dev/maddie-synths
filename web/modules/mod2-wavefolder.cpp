#include "web_module.h"
#include <WavefolderCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Wavefolder web module: the audio input is driven into a fold curve, so
	the wave turns back at the rails one or more times. The button changes
	the curve: Reflect, Sine or Cascade.

	This glue file mirrors rack-plugins/src/mod2-wavefolder.cpp. The fold
	curves, the 4x oversampling, the level compensation and the smoothing live
	in sc::WavefolderCore; this file owns only the web module's I/O. When the
	Rack module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  FOLD_CONTROL     -> Fold amount, a gain of 1x to 20x
		control 1  SYMM_CONTROL     -> Symmetry, a DC offset of -0.5 to +0.5
		                               added before the gain
		control 2  MIX_CONTROL      -> Wet/dry mix
		control 3  MODE_CONTROL     -> Fold curve, a momentary button:
		                               Reflect, Sine, Cascade
		input 0    BYPASS_INPUT     -> Bypass gate: above 1 V, the dry input
		                               goes to the output
		input 1    AUDIO_INPUT      -> audio in, +/-5 V (the CV jack)
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    FOLD_LIGHT       -> Follows the fold density

	There are no settings. The Rack module's right-click menu has only the
	panel style (labeled or hardware panel), which does not change the sound.

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the third knob is Mix; the tone low-pass stays wide open; the
	button acts when it goes down). The web module adds these:

	- The fold curve does not persist. A web module has no saved state, so
	  every page load starts at Reflect. The Rack module keeps the curve in
	  the patch.
	- The web module shows the labeled panel only.
	- wm_reset() also clears the button trigger and the LED.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The curve button acts on the first sample
	  of a block. The core smooths each knob over about 5 ms, so a step once
	  per block makes no zipper noise.

	License:
	CC0 1.0 Universal for the engine: the Wavefolder firmware is a maddie
	synths original by Madelyn Yeary, dedicated to the public domain. The
	notice lives at firmwares/hagiwo-mod2/mod2-wavefolder/LICENSE.md. The wasm
	file built from this glue contains the engine, so the page shows that
	credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { FOLD_CONTROL, SYMM_CONTROL, MIX_CONTROL, MODE_CONTROL, CONTROLS_LEN };
enum InputId { BYPASS_INPUT, AUDIO_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { FOLD_LIGHT, LIGHTS_LEN };

sc::WavefolderCore core;
sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
wm::BooleanTrigger modeButton;

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.3f, 0.5f, 1.f, 0.f};
float controls[CONTROLS_LEN] = {0.3f, 0.5f, 1.f, 0.f};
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
	// The Rack module's onReset(). The tone low-pass stays wide open, as in
	// the Rack module's constructor.
	inputDc.reset();
	core.mode = sc::WAVEFOLDER_REFLECT;
	core.toneHz = sc::wavefolderToneHz(1.f);
	core.reset();

	modeButton.reset();
	lights[FOLD_LIGHT] = 0.f;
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

	// Curve button: controls are constant across a block, so the edge test
	// runs once per block.
	if (modeButton.process(controls[MODE_CONTROL] > 0.5f))
		core.setMode((core.mode + 1) % sc::WAVEFOLDER_MODE_COUNT);

	// Same pot mappings as the firmware.
	core.foldGain = sc::wavefolderFoldGain(controls[FOLD_CONTROL]);
	core.offset = sc::wavefolderOffset(controls[SYMM_CONTROL]);
	core.wet = controls[MIX_CONTROL];

	for (int s = 0; s < n; s++) {
		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT][s] / 5.f, dt);
		float out = core.process(in, dt);

		// IN2 bypass gate: above 1 V the dry input passes (firmware behavior).
		if (inputs[BYPASS_INPUT][s] > 1.f) out = in;

		outputs[AUDIO_OUTPUT][s] = wm::clamp(out, -1.f, 1.f) * 5.f;
	}

	// The LED follows the fold density, as on the hardware.
	lights[FOLD_LIGHT] = core.ledLevel();
}
