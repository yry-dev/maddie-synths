#include "web_module.h"
#include <HihatCore.h>  // Shared Hi-hat voice (also used by the firmware and the Rack module)

/*
	Hihat web module: a hi-hat of band-pass filtered blue or white noise
	under an exponential decay, with an accent input.

	This glue file mirrors rack-plugins/src/mod2-hihat.cpp. The noise, the
	band-pass filter, the decay and the fades live in sc::HihatCore; this file
	owns only the web module's I/O. When the Rack module's process() changes,
	change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  DECAY_CONTROL    -> Decay time
		control 1  CURVE_CONTROL    -> Decay curve
		control 2  FREQ_CONTROL     -> Band-pass centre, 100..16000 Hz
		control 3  TRIG_CONTROL     -> Button: a short press strikes; a press
		                               held for 0.4 s switches the noise type
		                               and does not strike
		setting 0                   -> Noise type (0 Blue, 1 White). The
		                               button can change it, so the page reads
		                               it back.
		input 0    TRIG_INPUT       -> Trigger: one strike on each rising edge
		input 1    ACCENT_INPUT     -> Accent: high at the strike makes it
		                               6 dB softer
		input 2    CV_INPUT         -> Band-pass centre CV: 0..5 V adds the
		                               whole range to the knob
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    ENV_LIGHT        -> The strike's envelope

	The Rack module keeps the noise type in a param with no panel widget
	(NOISE_PARAM), set by the long press and by its right-click menu. Here it
	is the setting above, held in controls[NOISE_CONTROL] so that the copy of
	process() reads it where the Rack module reads the param.

	The knobs, the CV, the accent and the noise type are read only at the
	moment of a strike, as in the Rack module, so a change is heard on the
	next strike.

	Noise: the core keeps its own xorshift32 generator with a fixed seed, and
	does not reseed it on a strike, as in the Rack module and the firmware. So
	each page load plays the same noise. This glue passes no random numbers.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the Freq knob and the CV are not inverted, and they add). The
	web module adds these:

	- The web module shows the labeled panel only.
	- The noise type does not persist. A web module has no saved state, so
	  every page load starts on Blue.
	- wm_reset() also clears the triggers, the button timer and the LED.
	  Rack's onReset() resets the voice and the accent gain, and Rack resets
	  the noise param to Blue; wm_reset() does that too.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. So the button
	  is down or up for whole blocks: a short press strikes on the first
	  sample of the block after the release. The jacks are still read sample
	  by sample, so a trigger lands on the right sample.

	License:
	CC0 1.0 Universal for the engine: the original HiHat firmware is by
	HAGIWO, who dedicated it to the public domain. The notice lives at
	firmwares/hagiwo-mod2/mod2-hihat/LICENSE.md. The repo records no page for
	this firmware, so the page links to HAGIWO's blog. The wasm file built from
	this glue contains the engine, so the page shows that credit and license
	beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { DECAY_CONTROL, CURVE_CONTROL, FREQ_CONTROL, TRIG_CONTROL, NOISE_CONTROL, CONTROLS_LEN };
enum SettingId { NOISE_SETTING, SETTINGS_LEN };
enum InputId { TRIG_INPUT, ACCENT_INPUT, CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { ENV_LIGHT, LIGHTS_LEN };

sc::HihatCore voice;
wm::SchmittTrigger gateTrigger;
wm::SchmittTrigger accentTrigger;
wm::SmoothLight envLight;
float accentGain = 1.f;  // captured at the strike (1.0 or 0.5)

// Short and long press on the one panel button (the firmware's behavior).
float btnHeld = 0.f;
bool btnPrev = false;
bool longFired = false;
constexpr float kLongPress = 0.4f;  // seconds

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 0.5f, 0.5f, 0.f, 0.f};
float controls[CONTROLS_LEN] = {0.5f, 0.5f, 0.5f, 0.f, 0.f};
float sampleRate = 48000.f;
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

// Sample the knobs, the CV and the accent, and start a new strike (the Rack
// module's strike(), the firmware's buildVoice() on a trigger).
void strike(float cv, float accent) {
	const float decayBase = 0.1f + 9.0f * controls[DECAY_CONTROL];
	const float decayCurve = 0.2f + 5.0f * controls[CURVE_CONTROL];

	// Frequency: knob 100..16000 Hz, CV (0..5 V) adds on top, not inverted.
	const float freqNorm = wm::clamp(controls[FREQ_CONTROL] + cv / 5.f, 0.f, 1.f);
	const float fc = 100.f + 15900.f * freqNorm;

	const sc::HihatNoiseMode mode = controls[NOISE_CONTROL] > 0.5f ? sc::kHihatWhite : sc::kHihatBlue;

	// Accent: IN2 high lowers the volume by 6 dB (captured at the strike).
	accentGain = (accentTrigger.s == wm::SchmittTrigger::HIGH || accent > 1.f) ? 0.5f : 1.f;

	voice.strike(decayBase, decayCurve, fc, mode, sampleRate);
}

int clampi(int x, int lo, int hi) {
	return x < lo ? lo : (x > hi ? hi : x);
}

}  // namespace

void wm_init(float sr) {
	sampleRate = sr > 0.f ? sr : 48000.f;
	dt = 1.f / sampleRate;
	wm_reset();
}

void wm_reset() {
	voice.reset();
	accentGain = 1.f;
	controls[NOISE_CONTROL] = 0.f;
	gateTrigger.reset();
	accentTrigger.reset();
	btnHeld = 0.f;
	btnPrev = false;
	longFired = false;
	envLight.reset();
	lights[ENV_LIGHT] = 0.f;
}

// Only the four panel controls. NOISE_CONTROL has no panel widget; only the
// setting and the long press change it.
void wm_set_control(int i, float v01) {
	if (i < 0 || i > TRIG_CONTROL) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

void wm_set_setting(int i, int v) {
	if (i == NOISE_SETTING) controls[NOISE_CONTROL] = (float) clampi(v, 0, 1);
}

int wm_get_setting(int i) {
	if (i == NOISE_SETTING) return (int) roundf(controls[NOISE_CONTROL]);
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

	// The button is down or up for the whole block (see the header comment).
	const bool btn = controls[TRIG_CONTROL] > 0.5f;

	for (int s = 0; s < n; s++) {
		// Track the accent gate level so strike() can read it.
		accentTrigger.process(inputs[ACCENT_INPUT][s], 0.1f, 1.f);

		// One button: a short press strikes, a long press switches the noise
		// type. The same per-sample timer as the Rack module.
		bool buttonStrike = false;
		if (btn) {
			btnHeld += dt;
			if (!longFired && btnHeld >= kLongPress) {
				controls[NOISE_CONTROL] = controls[NOISE_CONTROL] > 0.5f ? 0.f : 1.f;
				longFired = true;
			}
		}
		else {
			if (btnPrev && !longFired) buttonStrike = true;  // released before long
			btnHeld = 0.f;
			longFired = false;
		}
		btnPrev = btn;

		// Fire on an IN1 rising edge or a short button press. Same thresholds
		// as the Rack module's SchmittTrigger.
		const bool gate = gateTrigger.process(inputs[TRIG_INPUT][s], 0.1f, 1.f);
		if (gate || buttonStrike) strike(inputs[CV_INPUT][s], inputs[ACCENT_INPUT][s]);

		// One sample from the shared core: audio in -1..1, envelope in 0..1.
		const sc::HihatFrame f = voice.process(dt);
		outputs[AUDIO_OUTPUT][s] = f.audio * accentGain * 5.f;  // -1..1 -> +/-5 V
		envLight.setBrightnessSmooth(f.env, dt);
	}

	lights[ENV_LIGHT] = envLight.value;
}
