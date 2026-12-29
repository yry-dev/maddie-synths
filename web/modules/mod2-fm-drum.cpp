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
		control 2  KNOB3_CONTROL    -> Modulation index, 1..10, one value per
		                               mode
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

	All three knobs keep two values, one per mode. After a mode change a knob
	does nothing until it takes over the value that the new mode keeps
	("pickup"), so a mode change never makes the sound jump. The page does
	not move the knobs, as Rack does not. Pickup and DualKnob below are the
	Rack module's pickup: control handling, not synthesis, so they stay out
	of the core. The rule is a copy of the firmware's mod2::checkPickup, with
	its window of 0.05. A waiting knob takes over on the first reading that
	meets one of these tests:
	- the last reading was below (kept value - 0.05) and this reading is at or
	  above it;
	- the last reading was above (kept value + 0.05) and this reading is at or
	  below it;
	- this reading is less than 0.05 from the kept value.
	Each kept value has its own last reading. It starts at 0, also after
	wm_reset(), and it changes only on a reading that does not take over. A
	mode change does not change it. So a knob can take over on the first
	reading after a mode change, if it moved past the new kept value since
	that value's last pickup. The firmware does the same. A jump past the
	whole window (Page Up, a fast drag) crosses its near edge, so it takes
	over too.

	The Rack module keeps two pickup differences from the firmware on
	purpose:
	- Both indexes persist. The firmware writes only the Mode 0 index to flash
	  and copies it to Mode 1 at boot. The Rack patch saves both, because a
	  copy of the firmware would throw away a value that the user set. The
	  web module saves nothing (see below), so here this difference has no
	  effect.
	- The CV is outside the pickup. On the hardware, POT3 and the CV jack share
	  pin A2, so the CV takes part in the pickup. Here, as in Rack, the CV is a
	  separate input that adds to the index after the knob. CV in the pickup
	  would freeze the CV while a pickup waits.

	The knobs, the CV and the accent are read only at the moment of a strike,
	as in the Rack module, so a change is heard on the next strike. The
	button is not a trigger.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (no knob is inverted). The web module adds these:

	- The web module shows the labeled panel only.
	- The mode and the six kept values do not persist. A web module has no
	  saved state, so every page load starts at the Rack module's defaults.
	- wm_reset() also clears the triggers. Rack's onReset() resets the voice,
	  the mode and the kept values; wm_reset() does that too.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. So the knobs
	  feed the pickup once per block, not once per sample. The edge tests
	  make this safe: a knob that moves across the window within one block
	  still takes over. The jacks are still read sample by sample, so a
	  trigger lands on the right sample.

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

// One kept value with its pickup: a copy of the firmware's mod2::PickupParam
// (Mod2Common), with the value kept as the knob position. The Rack module's
// Pickup is the same.
struct Pickup {
	float value;         // kept value, as a knob position 0..1
	float target = 0.f;  // value to pick up after a mode change
	bool active = false; // true while the pickup waits
	float last = 0.f;    // last knob reading while the pickup waited

	Pickup(float v) : value(v) {}
};

// The firmware's PICKUP_THRESHOLD.
constexpr float kPickupThreshold = 0.05f;

// A copy of the firmware's mod2::checkPickup (Mod2Common). Mod2Common
// includes Arduino.h, so the web module cannot include it. Returns true when
// the knob may set the value.
bool checkPickup(Pickup& p, float knob, float threshold) {
	if (!p.active) return true;
	const bool fromBelow = (p.last < p.target - threshold) && (knob >= p.target - threshold);
	const bool fromAbove = (p.last > p.target + threshold) && (knob <= p.target + threshold);
	if (fromBelow || fromAbove || fabsf(knob - p.target) < threshold) {
		p.active = false;
		return true;
	}
	p.last = knob;
	return false;
}

// One knob that keeps two values (Mode 0 = a, Mode 1 = b), each with its own
// pickup, so a mode change never makes the value jump. The same as the Rack
// module's DualKnob.
struct DualKnob {
	Pickup a, b;

	DualKnob(float a0 = 0.5f, float b0 = 0.5f) : a(a0), b(b0) {}

	// Arm the pickup of the mode just switched to. As in the firmware, this
	// sets only the target and the active flag; the last reading stays.
	void arm(bool mode1) {
		Pickup& p = mode1 ? b : a;
		p.target = p.value;
		p.active = true;
	}

	// Feed the live knob position. The active mode's value follows the knob
	// once its pickup takes over.
	void update(float knob, bool mode1) {
		Pickup& p = mode1 ? b : a;
		if (checkPickup(p, knob, kPickupThreshold)) p.value = knob;
	}
};

sc::FmDrumCore core;
wm::SchmittTrigger gateTrigger;
wm::BooleanTrigger modeButton;

bool mode1 = false;           // false = Mode 0, true = Mode 1
DualKnob knob1{0.15f, 0.5f};  // pitch / decay
DualKnob knob2{0.2f, 0.f};    // op ratio / ratio env
DualKnob knob3{0.3f, 0.3f};   // mod index / mod index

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
	knob3.arm(mode1);
}

// Sample the knobs, the CV and the accent, and start a new strike (the Rack
// module's strike(), the firmware's onTrigger()).
void strike(float cv, float accent) {
	// The knob ranges live in the core. Mode 0 holds Pitch and Op ratio (knob*.a),
	// Mode 1 holds Decay and Ratio env (knob*.b). Each mode keeps its own index
	// (knob3), and the strike uses the index of the active mode.
	const float index = mode1 ? knob3.b.value : knob3.a.value;
	const sc::FmDrumParams p = sc::fmDrumMapParams(
		knob1.a.value, knob2.a.value, index, knob1.b.value, knob2.b.value, cv);
	const float accentLevel = sc::drumAccentGain(sc::drumAccentHigh(accent));

	core.setParams(p.f0, p.opRatio, p.modIndex, p.decayRate, p.ratioEnv, sc::kFmDrumIndexEnv, accentLevel);
	core.strike();
}

}  // namespace

void wm_init(float sampleRate) {
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

void wm_reset() {
	core.reset();
	mode1 = false;
	knob1 = DualKnob{0.15f, 0.5f};
	knob2 = DualKnob{0.2f, 0.f};
	knob3 = DualKnob{0.3f, 0.3f};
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
	knob3.update(controls[KNOB3_CONTROL], mode1);
	lights[MODE_LIGHT] = mode1 ? 1.f : 0.f;

	for (int s = 0; s < n; s++) {
		// Fire on an IN1 rising edge (the button switches the mode; it is not
		// a trigger). Same thresholds as the Rack module's SchmittTrigger.
		if (gateTrigger.process(inputs[TRIG_INPUT][s], 0.1f, 1.f))
			strike(inputs[INDEX_CV_INPUT][s], inputs[ACCENT_INPUT][s]);

		// One sample from the shared core: audio in -1..1.
		const sc::FmDrumFrame f = core.process(dt);
		outputs[AUDIO_OUTPUT][s] = f.audio * 5.f;  // -1..1 -> +/-5 V
	}
}
