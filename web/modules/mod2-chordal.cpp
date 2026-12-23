#include "web_module.h"
#include <ChordalCore.h>  // Shared Chordal engine (also used by the firmware and the Rack module)

/*
	Chordal web module: four-note chording oscillator, sine cross-faded against
	a square, saw or triangle.

	This glue file mirrors rack-plugins/src/mod2-chordal.cpp. Synthesis lives in
	sc::ChordalCore; this file owns only the web module's I/O. When the Rack
	module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  CHORD  -> Chord select (24 voicings, snapped)
		control 1  MIX    -> Mix (0 = all sine, 1 = all square/saw/tri)
		control 2  PITCH  -> Root pitch, C0 up ~5 octaves
		control 3  WAVE   -> Button: second waveform Square -> Saw -> Triangle
		setting 0         -> Second waveform (0 Square, 1 Saw, 2 Triangle)
		setting 1         -> Inversion 0..7
		input 0    IN1    -> Trigger: steps the inversion 0..7, wrapping
		input 1    IN2    -> unused; it keeps its index so that input 2 is CV,
		                     as in the Rack module's InputId enum
		input 2    CV     -> 1 V/oct root pitch, summed with PITCH
		output 0   OUT    -> audio, +/-5 V
		light 0           -> Wave-mode LED (1/3, 2/3, full)

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (inversion is a setting, the wave mode is a setting and a button,
	no chord-select debounce, CV is non-inverted 1 V/oct, IN2 has no jack).
	The web module adds these:

	- The two settings do not persist. A web module has no saved state, so every
	  page load starts at the Rack module's defaults.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample. Jack inputs are still read sample by sample, so a trigger
	  on IN1 lands on the right sample.

	License:
	Apache License 2.0 for the engine: the original Chordal firmware is
	Copyright 2023 Sean Luke (sean@cs.gmu.edu), from the GRAINS project
	(github.com/eclab/grains), Apache 2.0. The notice lives at
	firmwares/hagiwo-mod2/mod2-chordal/LICENSE.md, and the "Deliberate changes
	from the original" list in the sketch header is the notice of changes. The
	wasm file built from this glue contains the engine, so the page shows that
	credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { CHORD_CONTROL, MIX_CONTROL, PITCH_CONTROL, WAVE_CONTROL, CONTROLS_LEN };
enum SettingId { WAVE_SETTING, INVERSION_SETTING, SETTINGS_LEN };
enum InputId { INVERSION_INPUT, IN2_INPUT, CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { WAVE_LIGHT, LIGHTS_LEN };

// Root-pitch range, the same constants as the Rack module (the firmware's A2
// mapping: C0 up ~5 octaves).
constexpr float ROOT_MIN_HZ = 32.703f;
constexpr float VOCT_SPAN = 8.3f * (33.0f / 55.0f);

sc::ChordalCore voice;
wm::SchmittTrigger inversionTrigger;
wm::BooleanTrigger waveButton;

// Defaults match the Rack module's configParam defaults: a major triad,
// half-mixed, two octaves up.
float controls[CONTROLS_LEN] = {15.f, 0.5f, 0.4f, 0.f};
int waveMode = sc::kChordalSquare;
int inversion = 0;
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
	voice.reset();
	inversionTrigger.reset();
	waveButton.reset();
	waveMode = sc::kChordalSquare;
	inversion = 0;
	lights[WAVE_LIGHT] = 0.f;
}

// The chord control is 0..23 in the Rack module (configSwitch with snap). The
// interface passes every control as 0..1, so the glue scales it here; the JSON
// file marks the control as 24 snapped steps so the page shows chord names.
void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	const float v = sc::clampf(v01, 0.f, 1.f);
	controls[i] = (i == CHORD_CONTROL) ? v * (sc::kChordalNumChords - 1) : v;
}

void wm_set_setting(int i, int v) {
	if (i == WAVE_SETTING) waveMode = clampi(v, 0, sc::kChordalWaveCount - 1);
	else if (i == INVERSION_SETTING) inversion = clampi(v, 0, sc::kChordalNumInversions - 1);
}

int wm_get_setting(int i) {
	if (i == WAVE_SETTING) return waveMode;
	if (i == INVERSION_SETTING) return inversion;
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

	// Button cycles the second waveform (firmware: short press). Controls are
	// constant across a block, so the edge test runs once per block.
	if (waveButton.process(controls[WAVE_CONTROL] > 0.5f))
		waveMode = (waveMode + 1) % sc::kChordalWaveCount;

	voice.chord = (uint8_t) clampi((int) roundf(controls[CHORD_CONTROL]), 0, sc::kChordalNumChords - 1);
	voice.mix = controls[MIX_CONTROL];
	voice.wave = (uint8_t) waveMode;
	const float knobOct = controls[PITCH_CONTROL] * VOCT_SPAN;

	for (int s = 0; s < n; s++) {
		// IN1 steps the inversion, wrapping at 8 (firmware: same jack). Same
		// thresholds as the Rack module's SchmittTrigger.
		if (inversionTrigger.process(inputs[INVERSION_INPUT][s], 0.1f, 1.f))
			inversion = (inversion + 1) % sc::kChordalNumInversions;
		voice.inversion = (uint8_t) inversion;

		// Root pitch: knob gives C0 up ~5 octaves, CV adds true 1 V/oct. The
		// CV changes per sample, so this exp2f runs per sample, as in Rack.
		const float oct = knobOct + inputs[CV_INPUT][s];
		float freq = sc::clampf(ROOT_MIN_HZ * exp2f(oct), 1.f, 20000.f);
		// A NaN on CV would pass through sc::clampf and stay in the core's
		// phases for good. Rack's clamp is fmax(fmin(x, hi), lo), which turns
		// NaN into the top of the range; do the same, so the voice recovers
		// when the CV is a number again.
		if (!sc::isFiniteF(freq)) freq = 20000.f;
		voice.rootFreq = freq;

		// One sample from the shared core: audio in -1..+1 -> +/-5 V.
		outputs[AUDIO_OUTPUT][s] = voice.process(dt) * 5.f;
	}

	// LED tracks the wave mode, like the firmware (1/3, 2/3, full).
	lights[WAVE_LIGHT] = (waveMode + 1) / (float) sc::kChordalWaveCount;
}
