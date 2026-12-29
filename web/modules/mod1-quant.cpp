#include "web_module.h"
#include <QuantCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Quant web module: a note quantizer. It snaps the pitch CV on F1 down to
	the nearest note of one of 30 scales and chords, sends it out of F3 as
	1 V/oct, and fires a 10 ms trigger on F4 at each note change.

	This glue file mirrors rack-plugins/src/mod1-quant.cpp. The 256 Hz control
	clock, the pitch tracker, the scale tables, the scale selection and the
	quantizing live in sc::QuantCore and sc::quantSelectScale; this file owns
	only the web module's I/O. When the Rack module's process() changes,
	change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  TUNE_CONTROL     -> Tune (transpose), 0..1, sums with F1:
		                               the full knob is 5 V, 60 semitones
		control 1  BANK_CONTROL     -> Scale bank, 0..2 (modes and
		                               chromatic / scales / chords)
		control 2  SCALE_CONTROL    -> Scale, 0..1, which of the ten in the bank
		input 0    F1_INPUT         -> Pitch CV, 1 V/oct, 0..5 V
		output 0   F3_OUTPUT        -> Quantized pitch, 1 V/oct, 0..59/12 V
	                               (about 4.92 V; the JSON range is 0..5 V)
		output 1   F4_OUTPUT        -> Note-change trigger, 10 V for 10 ms
		light 0    LED_LIGHT        -> Flashes on each note change

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	There are no settings: the Rack module has no right-click menu items.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too. The web module adds these:

	- The Rack tooltip of the Scale knob names the scale that Bank and Scale
	  select (QuantScaleQuantity). The page reads only the JSON, so it shows
	  the plain 0..1 value of the knob.
	- wm_reset() also clears the note pulse and the LED. The Rack module's
	  onReset() resets only the core.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jack is
	  still read sample by sample.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	Apache License 2.0 for the engine: the original Quant firmware is the
	`quant` sketch by Sean Luke (sean@cs.gmu.edu) in the GRAINS project
	(github.com/eclab/grains), Copyright 2023 Sean Luke. The notice and its
	list of changes live at firmwares/hagiwo-mod1/mod1-quant/LICENSE.md. The
	wasm file built from this glue contains the engine, so the page shows that
	credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { TUNE_CONTROL, BANK_CONTROL, SCALE_CONTROL, CONTROLS_LEN };
enum InputId { F1_INPUT, INPUTS_LEN };
enum OutputId { F3_OUTPUT, F4_OUTPUT, OUTPUTS_LEN };
enum LightId { LED_LIGHT, LIGHTS_LEN };

sc::QuantCore core;
wm::PulseGenerator notePulse;
wm::SmoothLight led;

// Defaults match the Rack module's config*() defaults. wm_set_control() puts
// a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.f, 0.f, 0.f};
float controls[CONTROLS_LEN] = {0.f, 0.f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float sampleRate) {
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

// The Rack module's constructor and onReset() both call core.reset().
void wm_reset() {
	core.reset();
	notePulse.reset();
	led.reset();
	lights[LED_LIGHT] = 0.f;
}

// The page sends each control as 0..1. Bank is 0..2 in the Rack module.
void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	if (isnan(v01)) {
		controls[i] = CONTROL_DEFAULT[i];
		return;
	}
	const float v = sc::clampf(v01, 0.f, 1.f);
	controls[i] = (i == BANK_CONTROL) ? roundf(v * 2.f) : v;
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

	// The controls change once per block, so pick the scale once.
	const uint8_t scale = sc::quantSelectScale(controls[BANK_CONTROL] / 2.f, controls[SCALE_CONTROL]);

	for (int s = 0; s < n; s++) {
		// Pitch CV sums into Tune in ADC counts, as in the Rack module: full
		// scale is 5 V, the engine's five-octave span. wm::clamp turns a NaN
		// into the top of the range, as Rack's clamp() does.
		const float sum01 = controls[TUNE_CONTROL] + inputs[F1_INPUT][s] / 5.f;
		const uint16_t adc = (uint16_t)wm::clamp(sum01 * 1023.f, 0.f, 1023.f);

		if (core.step(dt, adc, scale))
			notePulse.trigger(0.01f);  // 10 ms, the firmware's trigger width

		const bool pulseHigh = notePulse.process(dt);

		outputs[F3_OUTPUT][s] = core.volts();
		outputs[F4_OUTPUT][s] = pulseHigh ? 10.f : 0.f;

		// Same flash level the firmware writes to the LED (200/255).
		led.setBrightnessSmooth(pulseHigh ? 0.78f : 0.f, dt);
	}

	if (n > 0) lights[LED_LIGHT] = led.value;
}
