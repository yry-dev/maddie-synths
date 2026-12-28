#include "web_module.h"
#include <VcoCore.h>  // Shared VCO voice (also used by the firmware and the Rack module)

/*
	VCO web module: six-waveform oscillator (sine, triangle, square, saw and
	two FM shapes) with 1 V/oct pitch and an octave button.

	This glue file mirrors rack-plugins/src/mod2-vco.cpp. Synthesis and the
	wave select live in sc::VcoCore and sc::vcoWaveSelect; this file owns only
	the web module's I/O. When the Rack module's process() changes, change this
	file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  WAVE_CONTROL     -> Waveform (6 zones)
		control 1  TUNE_CONTROL     -> Coarse tune, 320..410 Hz
		control 2  FM_CONTROL       -> POT3: pitch offset, -4.98..0 oct, in
		                               the plain waves; FM depth, 0..4 rad,
		                               in the FM waves (sc::vcoPot3)
		control 3  OCT_CONTROL      -> Button: octave shift 0 -> +1 -> +2 -> +3
		input 0    IN1_INPUT        -> unused, as in the Rack module; the JSON
		                               leaves it out
		input 1    IN2_INPUT        -> unused, as in the Rack module; the JSON
		                               leaves it out
		input 2    CV_INPUT         -> 1 V/oct pitch
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    OCT_LIGHT        -> Octave shift (0, 1/3, 2/3, full)

	There are no settings. The Rack module's right-click menu has only the
	panel style (labeled or hardware panel), which does not change the sound.
	The octave shift is not a setting either: the Rack module does not save it,
	so neither does the web module.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (CV is non-inverted 1 V/oct and is pitch in every wave, POT3's
	pitch span leaves out the firmware's TUNE_CAL). The web module adds
	these:

	- The web module shows the labeled panel only.
	- wm_reset() also clears the button state. Rack's onReset() resets the
	  voice and the octave shift.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The CV jack is
	  still read sample by sample.

	License:
	CC0 1.0 Universal for the engine: the original VCO firmware is by HAGIWO,
	who dedicated it to the public domain. The notice lives at
	firmwares/hagiwo-mod2/mod2-vco/LICENSE.md. The repo records no page for
	this firmware, so the page links to HAGIWO's blog. The wasm file built from
	this glue contains the engine, so the page shows that credit and license
	beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { WAVE_CONTROL, TUNE_CONTROL, FM_CONTROL, OCT_CONTROL, CONTROLS_LEN };
enum InputId { IN1_INPUT, IN2_INPUT, CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { OCT_LIGHT, LIGHTS_LEN };

// Base tuning range, the same constants as the Rack module (the firmware's A1
// pot range, 320..410 Hz).
constexpr float TUNE_MIN_HZ = 320.0f;
constexpr float TUNE_RANGE_HZ = 90.0f;

sc::VcoCore core;
wm::BooleanTrigger octButton;
int octShift = 0;

// Defaults match the Rack module's config*() defaults: sine, tune centered,
// POT3 fully clockwise (no pitch offset; 4 rad in the FM waves).
float controls[CONTROLS_LEN] = {0.f, 0.5f, 1.f, 0.f};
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
	octShift = 0;
	octButton.reset();
	lights[OCT_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	controls[i] = sc::clampf(v01, 0.f, 1.f);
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

	// Octave button: cycle 0 -> 1 -> 2 -> 3 (the firmware's button logic).
	// Controls are constant across a block, so the edge test runs once per
	// block.
	if (octButton.process(controls[OCT_CONTROL] > 0.5f)) octShift = (octShift + 1) & 3;

	// Wave select: the same 6 ADC thresholds as the firmware's A0 pot.
	core.waveIndex = sc::vcoWaveSelect(controls[WAVE_CONTROL]);

	// POT3: pitch offset in the plain waves, FM depth in the FM waves. The
	// rule lives in the core, as in the Rack module and the firmware.
	const sc::VcoPot3 pot3 = sc::vcoPot3(core.waveIndex, controls[FM_CONTROL]);
	core.fmAmount = pot3.fmRad;

	// Base frequency from the TUNE knob (the firmware's A1 range, 320..410 Hz).
	const float baseFreq = TUNE_MIN_HZ + TUNE_RANGE_HZ * controls[TUNE_CONTROL];

	for (int s = 0; s < n; s++) {
		// 1 V/oct: standard non-inverted, as in the Rack module. The CV
		// changes per sample, so the exponent runs per sample, as in Rack.
		const float cv = inputs[CV_INPUT][s];
		// Rack's clamp() is fmax(fmin(x, hi), lo), which turns a NaN into the
		// top of the range; fmaxf(fminf()) does the same, so a NaN on CV does
		// not stay in the core's phase.
		core.freq = fmaxf(fminf(baseFreq * powf(2.0f, octShift + pot3.pitchOct + cv), 20000.0f), 1.0f);

		// One sample from the shared core: audio in -1..+1 -> +/-5 V.
		outputs[AUDIO_OUTPUT][s] = core.process(dt) * 5.0f;
	}

	// OCT light: brightness tracks the octave shift (0..3 -> 0..1).
	lights[OCT_LIGHT] = octShift / 3.0f;
}
