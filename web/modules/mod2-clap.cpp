#include "web_module.h"
#include <ClapCore.h>  // Shared clap voice (also used by the firmware and the Rack module)

/*
	Clap web module: a TR-808-style hand clap, two 4 ms bursts of band-pass
	filtered noise 15 ms apart and then a decaying noise tail, with an accent
	input.

	This glue file mirrors rack-plugins/src/mod2-clap.cpp. The bursts, the
	tail, the noise and the band-pass filter live in sc::ClapCore; this file
	owns only the web module's I/O. When the Rack module's process() changes,
	change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  DECAY_CONTROL    -> Tail decay, 20..200 ms; the middle hole
		control 1  TONE_CONTROL     -> Band-pass Q, 0.5..4; the top hole
		                               (panel legend "Width")
		control 2  FREQ_CONTROL     -> Band-pass centre, 50..8000 Hz, linear
		                               in Hz; the bottom hole
		control 3  TRIG_CONTROL     -> Manual trigger, a momentary button
		input 0    TRIG_INPUT       -> Trigger: one clap on each rising edge
		input 1    IN2_INPUT        -> Accent: above 1 V at the strike, the
		                               clap is 6 dB softer
		input 2    CV_INPUT         -> Band-pass centre CV: 0..5 V adds the
		                               whole range to the knob
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    ENV_LIGHT        -> The clap's envelope

	There are no settings. The Rack module's right-click menu has only the
	panel style (labeled or hardware panel), which does not change the sound.

	The control indices follow the Rack module's param ids, not the holes:
	Decay is control 0 but sits in the middle hole, as in the Rack module.

	The knobs, the CV and the accent are read only at the moment of a strike,
	as in the Rack module, so a change is heard on the next clap.

	Noise: the core keeps its own xorshift32 generator with a fixed seed, and
	does not reseed it on a strike, as in the Rack module and the firmware. So
	each page load plays the same noise. This glue passes no random numbers.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the knob and the CV add; the Freq knob is not inverted). The web
	module adds these:

	- The web module shows the labeled panel only.
	- The page shows the knob values from 0 to 1 and names each range in the
	  control name. The Rack module shows the Decay and Freq knobs in ms and
	  Hz.
	- A web module has no "connected" state for a jack. The Rack module reads
	  CV with getNormalVoltage(0), so an empty jack is 0 V. Here CV is 0 V
	  when its source is off, so the result is the same.
	- wm_reset() also clears the triggers and the LED. Rack's onReset() resets
	  the voice and the accent level.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample, so a trigger lands on the right sample. The
	  Manual trigger button acts on the first sample of a block.

	License:
	CC0 1.0 Universal for the engine: the original Clap firmware is by HAGIWO,
	who dedicated it to the public domain. The notice lives at
	firmwares/hagiwo-mod2/mod2-clap/LICENSE.md. The repo records no page for
	this firmware, so the page links to HAGIWO's blog. The wasm file built from
	this glue contains the engine, so the page shows that credit and license
	beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { DECAY_CONTROL, TONE_CONTROL, FREQ_CONTROL, TRIG_CONTROL, CONTROLS_LEN };
enum InputId { TRIG_INPUT, IN2_INPUT, CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { ENV_LIGHT, LIGHTS_LEN };

sc::ClapCore core;
wm::SchmittTrigger gateTrigger;
wm::BooleanTrigger buttonTrigger;
wm::SmoothLight envLight;

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 0.5f, 0.18f, 0.f};
float controls[CONTROLS_LEN] = {0.5f, 0.5f, 0.18f, 0.f};
float sampleRate = 48000.f;
float dt = 1.f / 48000.f;
// Volume scale captured at the strike (accent via IN2).
float vol = 1.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

// Sample the knobs, the CV and the accent, and start a new strike (the Rack
// module's strike()).
void strike(float cv, float accent) {
	// POT2: decay 20..200 ms.
	const float decayMs = 20.f + 180.f * controls[DECAY_CONTROL];
	// POT1: Q 0.5..4.0.
	const float q = 0.5f + 3.5f * controls[TONE_CONTROL];
	// POT3 + CV: band-pass centre 50..8000 Hz. The knob is not inverted; CV
	// (0..5 V) adds over the same full range.
	const float freqKnob = controls[FREQ_CONTROL];
	const float freqCV = cv / 5.f;
	const float fc = wm::clamp(50.f + 7950.f * (freqKnob + freqCV), 50.f, 8000.f);

	// IN2 accent: above 1 V -> -6 dB (0.5x).
	vol = accent > 1.f ? 0.5f : 1.f;

	core.strike(decayMs, fc, q, sampleRate);
}

}  // namespace

void wm_init(float sr) {
	sampleRate = sr > 0.f ? sr : 48000.f;
	dt = 1.f / sampleRate;
	wm_reset();
}

void wm_reset() {
	core.reset();
	vol = 1.f;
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
		if (gate || button) strike(inputs[CV_INPUT][s], inputs[IN2_INPUT][s]);
		button = false;

		// One sample from the shared core: audio in -1..+1, envelope in 0..1.
		const sc::ClapFrame f = core.process(dt);
		outputs[AUDIO_OUTPUT][s] = f.audio * vol * 5.f;
		envLight.setBrightnessSmooth(f.env, dt);
	}

	lights[ENV_LIGHT] = envLight.value;
}
