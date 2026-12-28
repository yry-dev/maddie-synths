#include "web_module.h"
#include <LfoCore.h>  // Shared LFO core (also used by the firmware and the Rack module)

/*
	LFO web module: six-waveform low-frequency oscillator with CV over rate,
	wave and level.

	This glue file mirrors rack-plugins/src/mod1-lfo.cpp. The waveforms, the
	wave select and the rate mapping live in sc::LfoCore, sc::lfoSelectWave and
	sc::lfoMapFreq; this file owns only the web module's I/O. When the Rack
	module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  RATE_CONTROL     -> Rate
		control 1  WAVE_CONTROL     -> Waveform (sine/tri/squ/saw/rsaw/DC)
		control 2  LEVEL_CONTROL    -> Level
		control 3  RANGE_CONTROL    -> Frequency range, a latch (0 is 1x, 1 is
		                               10x), as in the Rack module: a param,
		                               not a menu setting
		input 0    F1_INPUT         -> Frequency CV, 0..5 V adds to Rate
		input 1    F2_INPUT         -> Waveform CV, 0..5 V adds to Waveform
		input 2    F3_INPUT         -> Level CV, 0..5 V adds to Level
		output 0   F4_OUTPUT        -> LFO, +/-5 V
		light 0    LED_LIGHT        -> Follows the LFO output

	There are no settings: the Rack module has no right-click menu items.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (closed-form waveforms in place of the firmware's tables, a
	bipolar output). The web module adds these:

	- The frequency range does not persist. A web module has no saved state, so
	  every page load starts at 1x. The firmware keeps the range in EEPROM.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The CV jacks
	  are still read sample by sample.

	License:
	CC0 1.0 Universal for the engine: the original LFO firmware is by HAGIWO,
	from the MOD1 firmware collection (github.com/modulove/MOD1), and HAGIWO
	dedicated it to the public domain. The notice lives at
	firmwares/hagiwo-mod1/mod1-lfo/LICENSE.md. The wasm file built from this
	glue contains the engine, so the page shows that credit and license beside
	the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { RATE_CONTROL, WAVE_CONTROL, LEVEL_CONTROL, RANGE_CONTROL, CONTROLS_LEN };
enum InputId { F1_INPUT, F2_INPUT, F3_INPUT, INPUTS_LEN };
enum OutputId { F4_OUTPUT, OUTPUTS_LEN };
enum LightId { LED_LIGHT, LIGHTS_LEN };

sc::LfoCore lfo;

// Defaults match the Rack module's config*() defaults: rate centered, sine,
// full level, 1x range.
float controls[CONTROLS_LEN] = {0.5f, 0.f, 1.f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

// Rack's clamp(): fmax(fmin(x, hi), lo). It turns a NaN into hi, where
// sc::clampf would pass the NaN on into the core's phase for good.
float rackClamp(float x, float lo, float hi) {
	return fmaxf(fminf(x, hi), lo);
}

}  // namespace

void wm_init(float sampleRate) {
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

void wm_reset() {
	lfo.reset();
	lights[LED_LIGHT] = 0.f;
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

	// RANGE latch: mirrors the firmware's EEPROM-stored freqRange (1 or 10).
	const int freqRange = (controls[RANGE_CONTROL] > 0.5f) ? 10 : 1;

	float out = 0.f;
	for (int s = 0; s < n; s++) {
		// Sum pot (0..1) + CV (0..5 V scaled to 0..1), clamped to 0..1, as in
		// the Rack module (the firmware's addClamp1023(pot_adc, cv_adc) / 1023).
		const float rate01 = rackClamp(controls[RATE_CONTROL] + inputs[F1_INPUT][s] / 5.f, 0.f, 1.f);
		const float waveNorm = rackClamp(controls[WAVE_CONTROL] + inputs[F2_INPUT][s] / 5.f, 0.f, 1.f);
		const float levelNorm = rackClamp(controls[LEVEL_CONTROL] + inputs[F3_INPUT][s] / 5.f, 0.f, 1.f);

		const uint8_t wave = sc::lfoSelectWave(waveNorm);
		const float freq = sc::lfoMapFreq(rate01, freqRange);

		float ledPhase = 0.f;
		out = lfo.process(dt, freq, wave, levelNorm, ledPhase);

		// Bipolar +/-5 V output (the firmware's 0..255 PWM centered at 127).
		outputs[F4_OUTPUT][s] = out * 5.f;
	}

	// LED brightness follows the LFO output (0 = off, 1 = full), read at the
	// end of the block.
	if (n > 0) lights[LED_LIGHT] = (out + 1.f) * 0.5f;
}
