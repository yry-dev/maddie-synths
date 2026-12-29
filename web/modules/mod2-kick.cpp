#include "web_module.h"
#include <KickCore.h>  // Shared Kick voice (also used by the firmware and the Rack module)

/*
	Kick web module: a sine kick drum with an exponential pitch sweep, a
	decay envelope and a soft clip, with three knobs that the button pages
	between two banks.

	This glue file mirrors rack-plugins/src/mod2-kick.cpp. The sweep, the
	envelope, the soft clip and the tail fade live in sc::KickCore; this file
	owns only the web module's I/O. When the Rack module's process() changes,
	change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  PITCHMULT_CONTROL -> Pitch mult, 0.5..2 (bank 1, top hole)
		control 1  SOFTCLIP_CONTROL  -> Soft clip, 0.5..10 (bank 1, middle hole)
		control 2  DECAY_CONTROL     -> Decay, 1..10 (bank 1, bottom hole)
		control 3  STARTFREQ_CONTROL -> Start frequency, 3..1026 Hz (bank 2, top
		                                hole)
		control 4  ENDFREQ_CONTROL   -> End frequency, 2..512 Hz (bank 2, middle
		                                hole)
		control 5  CURVE_CONTROL     -> Pitch envelope curve, 0.1..2 (bank 2,
		                                bottom hole)
		control 6  MODE_CONTROL      -> Button: switch the knob bank
		setting 0                    -> Knob bank (0 = bank 1, 1 = bank 2). The
		                                button changes it, so the page reads it
		                                back.
		input 0    TRIG_INPUT        -> Trigger: one strike on each rising edge
		input 1    ACCENT_INPUT      -> Accent: above 1 V at the strike, the
		                                level going into the soft clip halves
		input 2    CV_INPUT          -> CV: 0..5 V adds the whole range to the
		                                bottom knob of the bank: Decay in bank 1,
		                                Curve in bank 2. The other knob of the
		                                pair ignores it.
		output 0   AUDIO_OUTPUT      -> audio, +/-5 V
		light 0    ENV_LIGHT         -> The envelope in bank 1; fully on in
		                                bank 2

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue(). wm_set_control() scales the page's 0..1 value
	to that range.

	All six params drive the engine at every strike, as in the Rack module.
	The bank only picks which three the panel shows. In the JSON, each knob
	carries a "page" on setting 0, so two knobs share each hole and the page
	draws the one of the present bank. A hidden knob keeps its value, and
	shows it again when its bank comes back, as the Rack knob does when the
	Rack module rebinds it. There is no pickup, as in the Rack module.

	The CV jack (the fourth hole, "Env" on the panel) shares the bottom knob's
	pin on the hardware. As in the Rack module, the knob and the CV add, by the
	rule in sc::kickMapCv() (KickCore.h), and the sum stays inside the range of
	the parameter.

	The knobs, the CV and the accent are read only at the moment of a strike,
	as in the Rack module, so a change is heard on the next strike.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (six separate params with no pickup; the knob and the CV add). The
	web module adds these:

	- The web module shows the labeled panel only.
	- The bank is also a setting, so a reader can switch it from the Settings
	  card, by keyboard and before Start. The Rack module has no menu item for
	  it; it keeps the bank in the patch.
	- The bank and the six values do not persist. A web module has no saved
	  state, so every page load starts at the Rack module's defaults.
	- wm_reset() also clears the triggers and the LED. Like Rack's onReset(),
	  it resets the voice and keeps the bank.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample, so a trigger lands on the right sample.

	License:
	CC0 1.0 Universal for the engine: the original Kick firmware is by HAGIWO,
	who dedicated it to the public domain. The notice lives at
	firmwares/hagiwo-mod2/mod2-kick/LICENSE.md. The repo records no page for
	this firmware, so the page links to HAGIWO's blog. The wasm file built from
	this glue contains the engine, so the page shows that credit and license
	beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { PITCHMULT_CONTROL, SOFTCLIP_CONTROL, DECAY_CONTROL, STARTFREQ_CONTROL, ENDFREQ_CONTROL, CURVE_CONTROL, MODE_CONTROL, CONTROLS_LEN };
enum SettingId { BANK_SETTING, SETTINGS_LEN };
enum InputId { TRIG_INPUT, ACCENT_INPUT, CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { ENV_LIGHT, LIGHTS_LEN };

// The Rack params' ranges (configParam() in the Rack module). The button is
// 0..1.
constexpr float CONTROL_MIN[CONTROLS_LEN] = {0.5f, 0.5f, 1.0f, 3.0f, 2.0f, 0.1f, 0.f};
constexpr float CONTROL_MAX[CONTROLS_LEN] = {2.0f, 10.0f, 10.0f, 1026.0f, 512.0f, 2.0f, 1.f};

sc::KickCore core;
wm::SchmittTrigger gateTrigger;
wm::BooleanTrigger modeTrigger;
wm::SmoothLight envLight;

int mode = 0;  // 0 = bank PITCH/CLIP/DECAY, 1 = bank START/END/CURVE

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {1.f, 2.f, 5.f, 250.f, 50.f, 0.6f, 0.f};
float controls[CONTROLS_LEN] = {1.f, 2.f, 5.f, 250.f, 50.f, 0.6f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

// Sample the knobs, the CV and the accent and start a new strike (the Rack
// module's strike(), the firmware's onTrigger()).
void strike(float cv, float accent) {
	// The CV adds to the bottom knob of the current bank (KickCore.h). A jack
	// with its source off reads 0 V, as an empty Rack jack does.
	const sc::KickEnvParams env = sc::kickMapCv(controls[DECAY_CONTROL], controls[CURVE_CONTROL], mode, cv);

	core.setParams(
		controls[PITCHMULT_CONTROL],
		controls[SOFTCLIP_CONTROL],
		env.decay,
		controls[STARTFREQ_CONTROL],
		controls[ENDFREQ_CONTROL],
		env.curve);

	// Accent: IN2 high lowers the level by 50%, like the hardware.
	const float reduceLevel = sc::drumAccentGain(sc::drumAccentHigh(accent));
	core.strike(reduceLevel);
}

}  // namespace

void wm_init(float sampleRate) {
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

void wm_reset() {
	core.reset();
	gateTrigger.reset();
	modeTrigger.reset();
	envLight.reset();
	lights[ENV_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core; a NaN Pitch mult makes
	// a strike that never ends. Rack never holds a NaN param.
	if (isnan(v01)) {
		controls[i] = CONTROL_DEFAULT[i];
		return;
	}
	const float v = sc::clampf(v01, 0.f, 1.f);
	controls[i] = CONTROL_MIN[i] + v * (CONTROL_MAX[i] - CONTROL_MIN[i]);
}

// The knob bank. The Rack module keeps it in the patch, not in a menu (see
// the header comment).
void wm_set_setting(int i, int v) {
	if (i == BANK_SETTING) mode = v == 1 ? 1 : 0;
}

int wm_get_setting(int i) {
	if (i == BANK_SETTING) return mode;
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

	// The button pages the knob bank (the firmware's mode button). Controls
	// are constant across a block, so the edge test runs once per block.
	if (modeTrigger.process(controls[MODE_CONTROL] > 0.5f)) mode ^= 1;

	for (int s = 0; s < n; s++) {
		// Fire on an IN1 rising edge. Same thresholds as the Rack module's
		// SchmittTrigger.
		if (gateTrigger.process(inputs[TRIG_INPUT][s], 0.1f, 1.f)) strike(inputs[CV_INPUT][s], inputs[ACCENT_INPUT][s]);

		// One sample from the shared core: audio in -1..1, envelope in 0..1.
		const sc::KickFrame f = core.process(dt);
		outputs[AUDIO_OUTPUT][s] = f.audio * 5.f;  // -1..1 -> +/-5 V
		// LED: the envelope, fully on in bank 2 so the bank is visible.
		envLight.setBrightnessSmooth(mode ? 1.f : f.env, dt);
	}

	lights[ENV_LIGHT] = envLight.value;
}
