#include "web_module.h"
#include <FmDrumCore.h>  // Shared FM-drum voice (also used by the firmware and the Rack module)

/*
	FM Drum web module: a two-operator FM drum, with three knobs that the
	button pages between two modes and an accent input.

	This glue file mirrors rack-plugins/src/mod2-fm-drum.cpp. The FM voice,
	its envelopes and its soft clip live in sc::FmDrumCore; this file owns only
	the web module's I/O. When the Rack module's process() changes, change
	this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  KNOB1_CONTROL    -> Pitch, 30..1200 Hz (Mode 0) or decay
		                               rate, 0.5..10 (Mode 1)
		control 1  KNOB2_CONTROL    -> Operator ratio, 0.5..8 (Mode 0) or
		                               ratio envelope, 0..1 (Mode 1)
		control 2  KNOB3_CONTROL    -> Modulation index, 1..10, in both modes
		control 3  MODE_CONTROL     -> Button: switch Mode 0 / Mode 1
		setting 0                   -> Mode (0 or 1). The button changes it,
		                               so the page reads it back.
		input 0    TRIG_INPUT       -> Trigger: one strike on each rising edge
		input 1    ACCENT_INPUT     -> Accent: above 1 V at the strike, the
		                               strike is 6 dB softer
		input 2    INDEX_CV_INPUT   -> Modulation index CV, 1 V adds 1 to the
		                               index
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    MODE_LIGHT       -> On in Mode 1

	Knobs 1 and 2 each keep two values, one per mode. After a mode change a
	knob does nothing until it comes within 0.02 of the value it keeps for
	the new mode, or crosses that value between two reads ("pickup"). So a
	mode change never makes the sound jump, and a jump past the kept value
	(Page Up, a fast drag) still takes over. The page does not move the
	knobs, as Rack does not. DualKnob below is the Rack module's pickup:
	control handling, not synthesis, so it stays out of the core. It differs
	from the firmware's mod2::checkPickup as the Rack module's does; the Rack
	module's header lists the differences. The two that matter most: the
	threshold is 0.02, not 0.05, and the firmware also pages the mod index
	knob (one kept index per mode), while the Rack module keeps one index
	knob for both modes. The web module also starts the pickup's last knob
	value as NaN after wm_reset(), as the Rack module does after a reset.

	The knobs, the CV and the accent are read only at the moment of a strike,
	as in the Rack module, so a change is heard on the next strike. The
	button is not a trigger.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (no knob is inverted). The web module adds these:

	- The web module shows the labeled panel only.
	- The mode and the four kept values do not persist. A web module has no
	  saved state, so every page load starts at the Rack module's defaults.
	- wm_reset() also clears the triggers. Rack's onReset() resets the voice,
	  the mode and the kept values; wm_reset() does that too.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. So the knobs
	  feed the pickup once per block, not once per sample. The crossing test
	  makes this safe: a knob that moves past the kept value within one block
	  still takes over. The jacks are
	  still read sample by sample, so a trigger lands on the right sample.

	License:
	CC0 1.0 Universal for the engine: the original FM Drum firmware is by
	HAGIWO, who dedicated it to the public domain. The notice lives at
	firmwares/hagiwo-mod2/mod2-fm-drum/LICENSE.md. The repo records no page for
	this firmware, so the page links to HAGIWO's blog. The wasm file built from
	this glue contains the engine, so the page shows that credit and license
	beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { KNOB1_CONTROL, KNOB2_CONTROL, KNOB3_CONTROL, MODE_CONTROL, CONTROLS_LEN };
enum SettingId { MODE_SETTING, SETTINGS_LEN };
enum InputId { TRIG_INPUT, ACCENT_INPUT, INDEX_CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { MODE_LIGHT, LIGHTS_LEN };

// One knob that keeps two values (Mode 0 = a, Mode 1 = b) and uses pickup, so
// a mode change never makes the value jump. The same as the Rack module's
// DualKnob.
struct DualKnob {
	float a, b;          // kept value per mode
	float target = 0.f;  // value to pick up after a mode change
	bool picked = true;  // true once the knob has reached the active value
	// Knob position at the previous update(). It starts as NaN, so the first
	// update() after a start or a reset cannot report a crossing: every
	// comparison with NaN is false. Without this, a Mode and a knob value set
	// before the first block could look like a jump past the kept value.
	float last = NAN;

	DualKnob(float a0 = 0.5f, float b0 = 0.5f) : a(a0), b(b0) {}

	// Arm pickup for the mode just switched to.
	void arm(bool mode1) {
		picked = false;
		target = mode1 ? b : a;
	}

	// Feed the live knob position; keep it for the active mode once picked up.
	// The knob picks up when it is within 0.02 of the target, or when it has
	// crossed the target since the previous update (a jump past it).
	void update(float knob, bool mode1) {
		const float prev = last;
		last = knob;
		if (!picked) {
			const bool isNear = fabsf(knob - target) <= 0.02f;
			const bool hasCrossed = (prev <= target && knob > target) || (prev >= target && knob < target);
			if (isNear || hasCrossed) picked = true;
			else return;  // hold the kept values until the knob reaches them
		}
		if (mode1) b = knob;
		else a = knob;
	}
};

sc::FmDrumCore voice;
wm::SchmittTrigger gateTrigger;
wm::BooleanTrigger modeButton;

bool mode1 = false;           // false = Mode 0, true = Mode 1
DualKnob knob1{0.15f, 0.5f};  // pitch / decay
DualKnob knob2{0.2f, 0.f};    // op ratio / ratio env

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.15f, 0.2f, 0.3f, 0.f};
float controls[CONTROLS_LEN] = {0.15f, 0.2f, 0.3f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

// The Rack module's setMode(), used by the button and by the setting.
void setMode(bool m) {
	if (m == mode1) return;
	mode1 = m;
	knob1.arm(mode1);
	knob2.arm(mode1);
}

// Sample the knobs, the CV and the accent, and start a new strike (the Rack
// module's strike(), the firmware's onTrigger()).
void strike(float cv, float accent) {
	const float f0 = 30.f + 1170.f * knob1.a;     // 30..1200 Hz (Pitch)
	const float opRatio = 0.5f + 7.5f * knob2.a;  // 0.5..8 (Op ratio)
	const float modIndex = wm::clamp(1.f + 9.f * controls[KNOB3_CONTROL] + cv, 1.f, 10.f);
	const float decayRate = 0.5f + 9.5f * knob1.b;  // 0.5..10 (Decay)
	const float ratioEnv = knob2.b;                 // 0..1 (Ratio env)
	const float accentLevel = accent > 1.f ? 0.5f : 1.f;

	voice.setParams(f0, opRatio, modIndex, decayRate, ratioEnv, sc::kFmDrumIndexEnv, accentLevel);
	voice.strike();
}

}  // namespace

void wm_init(float sampleRate) {
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

void wm_reset() {
	voice.reset();
	mode1 = false;
	knob1 = DualKnob{0.15f, 0.5f};
	knob2 = DualKnob{0.2f, 0.f};
	gateTrigger.reset();
	modeButton.reset();
	lights[MODE_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

// The Rack module's right-click Mode menu: its setter calls setMode().
void wm_set_setting(int i, int v) {
	if (i == MODE_SETTING) setMode(v == 1);
}

int wm_get_setting(int i) {
	if (i == MODE_SETTING) return mode1 ? 1 : 0;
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

	// The button switches the mode, and the paged knobs arm their pickup.
	// Controls are constant across a block, so this runs once per block.
	if (modeButton.process(controls[MODE_CONTROL] > 0.5f)) setMode(!mode1);

	knob1.update(controls[KNOB1_CONTROL], mode1);
	knob2.update(controls[KNOB2_CONTROL], mode1);
	lights[MODE_LIGHT] = mode1 ? 1.f : 0.f;

	for (int s = 0; s < n; s++) {
		// Fire on an IN1 rising edge (the button switches the mode; it is not
		// a trigger). Same thresholds as the Rack module's SchmittTrigger.
		if (gateTrigger.process(inputs[TRIG_INPUT][s], 0.1f, 1.f))
			strike(inputs[INDEX_CV_INPUT][s], inputs[ACCENT_INPUT][s]);

		// One sample from the shared core: audio in -1..1.
		const sc::FmDrumFrame f = voice.process(dt);
		outputs[AUDIO_OUTPUT][s] = f.audio * 5.f;  // -1..1 -> +/-5 V
	}
}
