#include "web_module.h"
#include <PhaserCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Phaser web module: a chain of 4, 6 or 8 allpass stages, swept by an LFO
	from 100 Hz to 4 kHz, with resonance, for the audio on the CV jack.

	This glue file mirrors rack-plugins/src/mod2-phaser.cpp. The allpass
	chain, the sweep and the feedback loop live in sc::PhaserCore; this file
	owns only the web module's I/O. When the Rack module's process()
	changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  RATE_CONTROL     -> LFO rate: 0.02 Hz at 0 to 8 Hz at 1
		                               (exponential). Below 0.03 the sweep
		                               is manual: the Resonance knob sets
		                               the sweep position by hand.
		control 1  FEEDBACK_CONTROL -> Resonance: feedback from 0 to 0.92.
		                               In manual mode it sets the sweep
		                               position, and the feedback keeps its
		                               last value.
		control 2  MIX_CONTROL      -> Wet/dry mix (50 % gives the deepest
		                               notches)
		control 3  STAGES_CONTROL   -> Stage count, a momentary button:
		                               4, 6, 8
		setting 0  Stages           -> The same stage count. The button
		                               changes it, so the page reads it back,
		                               and the reader can also pick a count
		                               from the list.
		setting 1  Depth            -> Sweep depth, 0 to 100 % in steps of
		                               10 %. The Rack module's menu slider.
		input 0    RETRIG_INPUT     -> LFO retrigger: a rising edge starts
		                               the sweep again from its center,
		                               going up
		input 1    BYPASS_INPUT     -> Bypass gate: above 1 V, the output is
		                               the dry input
		input 2    AUDIO_INPUT      -> audio in, +/-5 V (the CV jack)
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    LFO_LIGHT        -> Follows the LFO (in manual mode, the
		                               sweep position)

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the third knob is Mix; the button acts when it goes down; the
	LED does not blink the stage count; the knobs are not smoothed). The web
	module adds these:

	- The stage count is also a setting. In the Rack module it is button
	  state only, and the panel does not show it. Here the button and the
	  setting change the same core.stageSel, so the page shows the active
	  count and the reader can pick one directly.
	- Depth is a setting with eleven steps. In the Rack module it is a
	  continuous slider in the context menu (on the hardware, BUTTON + POT2).
	  A web module setting is an integer choice, so the depth moves in steps
	  of 10 %. The default, 80 %, is the Rack default.
	- The stage count and the depth do not persist. A web module has no
	  saved state, so every page load starts at 4 stages and 80 %. The Rack
	  module keeps the stage count in the patch.
	- The web module shows the labeled panel only.
	- wm_reset() also clears the triggers and the LED, and sets the depth
	  back to 80 %.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The Stages button acts on the first sample
	  of a block.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	CC0 1.0 Universal for the engine: the Phaser firmware is a maddie synths
	original by Madelyn Yeary, dedicated to the public domain. The notice
	lives at firmwares/hagiwo-mod2/mod2-phaser/LICENSE.md. The wasm file
	built from this glue contains the engine, so the page shows that credit
	and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { RATE_CONTROL, FEEDBACK_CONTROL, MIX_CONTROL, STAGES_CONTROL, CONTROLS_LEN };
enum InputId { RETRIG_INPUT, BYPASS_INPUT, AUDIO_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { LFO_LIGHT, LIGHTS_LEN };
enum SettingId { STAGES_SETTING, DEPTH_SETTING, SETTINGS_LEN };

// The depth setting's steps: 0 .. DEPTH_STEPS, each 1 / DEPTH_STEPS.
constexpr int DEPTH_STEPS = 10;
constexpr int DEPTH_DEFAULT_STEP = 8;  // 0.8, the Rack module's DEPTH_PARAM default

sc::PhaserCore core;
sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
wm::SchmittTrigger retrigTrigger;
wm::BooleanTrigger stagesButton;
int depthStep = DEPTH_DEFAULT_STEP;

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.4f, 0.f, 0.5f, 0.f};
float controls[CONTROLS_LEN] = {0.4f, 0.f, 0.5f, 0.f};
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
	// The Rack module's onReset(), and its DEPTH_PARAM default.
	inputDc.reset();
	core.reset();
	core.stageSel = sc::PHASER_4;
	depthStep = DEPTH_DEFAULT_STEP;

	retrigTrigger.reset();
	stagesButton.reset();
	lights[LFO_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

// The stage setting and the button share core.stageSel, as the Rack
// module's dataFromJson() and its button do.
void wm_set_setting(int i, int v) {
	if (i == STAGES_SETTING && v >= 0 && v < sc::PHASER_STAGES_COUNT) core.stageSel = (uint8_t) v;
	if (i == DEPTH_SETTING && v >= 0 && v <= DEPTH_STEPS) depthStep = v;
}

int wm_get_setting(int i) {
	if (i == STAGES_SETTING) return core.stageSel;
	if (i == DEPTH_SETTING) return depthStep;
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

	// Stages button: controls are constant across a block, so the edge test
	// runs once per block.
	if (stagesButton.process(controls[STAGES_CONTROL] > 0.5f))
		core.stageSel = (core.stageSel + 1) % sc::PHASER_STAGES_COUNT;

	// Same pot mappings as the firmware, including manual mode: with Rate
	// fully counterclockwise, the Resonance knob sweeps by hand and the
	// feedback amount freezes at its last value.
	const float ratePot = controls[RATE_CONTROL];
	const float fbPot = controls[FEEDBACK_CONTROL];
	core.manual = sc::phaserManual(ratePot);
	core.rateHz = sc::phaserRateHz(ratePot);
	if (core.manual)
		core.manualPos = fbPot;
	else
		core.feedback = sc::phaserFeedback(fbPot);
	core.depth = (float) depthStep / (float) DEPTH_STEPS;
	core.wet = controls[MIX_CONTROL];

	for (int s = 0; s < n; s++) {
		// IN1: restart the LFO sweep. Same thresholds as the Rack module's
		// SchmittTrigger.
		if (retrigTrigger.process(inputs[RETRIG_INPUT][s], 0.1f, 1.f)) core.retrigger();

		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT][s] / 5.f, dt);
		float out = core.process(in, dt);

		// IN2 bypass gate: >1 V passes the dry input (firmware behavior).
		if (inputs[BYPASS_INPUT][s] > 1.f)
			out = sc::audioIn(in);

		outputs[AUDIO_OUTPUT][s] = wm::clamp(out, -1.f, 1.f) * 5.f;
	}

	// The LED follows the LFO, as on the hardware.
	lights[LFO_LIGHT] = core.ledLevel();
}
