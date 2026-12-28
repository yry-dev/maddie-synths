#include "web_module.h"
#include <ClavesCore.h>  // Shared Claves voice (also used by the firmware and the Rack module)

/*
	Claves web module: a tunable claves or woodblock strike, a sine-triangle
	morph under an exponential decay, with 1 V/oct pitch.

	This glue file mirrors rack-plugins/src/mod2-claves.cpp. The strike, the
	waveform and the envelope live in sc::ClavesCore; this file owns only the
	web module's I/O. When the Rack module's process() changes, change this
	file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  DECAY_CONTROL    -> Decay rate, 1..10
		control 1  WAVE_CONTROL     -> Waveform, 0 sine .. 1 triangle
		control 2  PITCH_CONTROL    -> Pitch, 0..5 V on top of 50 Hz
		control 3  TRIG_CONTROL     -> Manual trigger, a momentary button
		input 0    TRIG_INPUT       -> Trigger: one strike on each rising edge
		input 1    IN2_INPUT        -> unused, as in the Rack module; the JSON
		                               leaves it out
		input 2    CV_INPUT         -> 1 V/oct pitch, added to the Pitch knob
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    ENV_LIGHT        -> The strike's envelope

	There are no settings. The Rack module's right-click menu has only the
	panel style (labeled or hardware panel), which does not change the sound.

	The knobs and the CV are read only at the moment of a strike, as in the
	Rack module, so a change is heard on the next strike.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (CV is non-inverted 1 V/oct; the knob and the CV add). The web
	module adds these:

	- The web module shows the labeled panel only.
	- wm_reset() also clears the triggers and the LED. Rack's onReset() resets
	  only the voice.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample, so a trigger lands on the right sample. The
	  Manual trigger button acts on the first sample of a block.

	License:
	CC0 1.0 Universal for the engine: the original Claves firmware is by
	HAGIWO, who dedicated it to the public domain. The notice lives at
	firmwares/hagiwo-mod2/mod2-claves/LICENSE.md. The repo records no page for
	this firmware, so the page links to HAGIWO's blog. The wasm file built from
	this glue contains the engine, so the page shows that credit and license
	beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { DECAY_CONTROL, WAVE_CONTROL, PITCH_CONTROL, TRIG_CONTROL, CONTROLS_LEN };
enum InputId { TRIG_INPUT, IN2_INPUT, CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { ENV_LIGHT, LIGHTS_LEN };

sc::ClavesCore voice;
wm::SchmittTrigger gateTrigger;
wm::BooleanTrigger buttonTrigger;
wm::SmoothLight envLight;

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.3f, 0.8f, 0.7f, 0.f};
float controls[CONTROLS_LEN] = {0.3f, 0.8f, 0.7f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

// Sample the knobs and the CV and start a new strike (the Rack module's
// strike(), the firmware's onTrigger()).
void strike(float cv) {
	const float decayRate = 1.f + 9.f * controls[DECAY_CONTROL];
	const float waveMorph = controls[WAVE_CONTROL];

	// Pitch: the knob sets 0..5 "volts", CV adds 1 V/oct on top. f = 50 * 2^level.
	const float level = controls[PITCH_CONTROL] * 5.f + cv;
	const float freq = wm::clamp(50.f * powf(2.f, level), 1.f, 1500.f);

	voice.strike(decayRate, waveMorph, freq);
}

}  // namespace

void wm_init(float sampleRate) {
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

void wm_reset() {
	voice.reset();
	gateTrigger.reset();
	buttonTrigger.reset();
	envLight.reset();
	lights[ENV_LIGHT] = 0.f;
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

	// Manual trigger button: controls are constant across a block, so the
	// edge test runs once per block and fires on the first sample.
	bool button = buttonTrigger.process(controls[TRIG_CONTROL] > 0.5f);

	for (int s = 0; s < n; s++) {
		// Fire on an IN1 rising edge or a button press. Same thresholds as the
		// Rack module's SchmittTrigger.
		const bool gate = gateTrigger.process(inputs[TRIG_INPUT][s], 0.1f, 1.f);
		if (gate || button) strike(inputs[CV_INPUT][s]);
		button = false;

		// One sample from the shared core: audio in -1..1, envelope in 0..1.
		const sc::ClavesFrame f = voice.process(dt);
		outputs[AUDIO_OUTPUT][s] = f.audio * 5.f;  // -1..1 -> +/-5 V
		envLight.setBrightnessSmooth(f.env, dt);
	}

	lights[ENV_LIGHT] = envLight.value;
}
