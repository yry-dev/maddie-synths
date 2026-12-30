#include "web_module.h"
#include <FlangerCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Flanger web module: one delay tap that sweeps from 0.2 to 12 ms, with
	feedback of either sign, for the audio on the CV jack.

	This glue file mirrors rack-plugins/src/mod2-flanger.cpp. The delay line,
	the sweep, the envelope follower and the feedback loop live in
	sc::FlangerCore; this file owns only the web module's I/O and the delay
	memory. When the Rack module's process() changes, change this file to
	match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  RATE_CONTROL     -> LFO rate: 0.02 Hz at 0 to 5 Hz at 1
		                               (exponential). Below 0.03 the sweep
		                               is manual: the Feedback knob sets the
		                               tap by hand.
		control 1  FEEDBACK_CONTROL -> Feedback: negative to the left of the
		                               center, positive to the right, none
		                               near the center. In manual mode it
		                               sets the sweep position, and the
		                               feedback keeps its last value.
		control 2  MIX_CONTROL      -> Wet/dry mix
		control 3  SHAPE_CONTROL    -> Sweep shape, a momentary button:
		                               triangle, sine, envelope follower
		setting 0  Shape            -> The same shape. The button changes it,
		                               so the page reads it back, and the
		                               reader can also pick a shape from the
		                               list.
		setting 1  Depth            -> Sweep depth, 0 to 100 % in steps of
		                               10 %. The Rack module's menu slider.
		input 0    RETRIG_INPUT     -> LFO retrigger: a rising edge starts
		                               the sweep again from its long end
		input 1    BYPASS_INPUT     -> Bypass gate: above 1 V, the output is
		                               the dry input
		input 2    AUDIO_INPUT      -> audio in, +/-5 V (the CV jack)
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    SWEEP_LIGHT      -> Follows the sweep position

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Delay memory: the core reads and writes a caller-owned int16 buffer. The
	firmware gives it a static array for its one rate, and the Rack module a
	std::vector that it sizes again on each sample-rate change. The wasm has
	no heap, so here the buffer is a static array sized for 192 kHz (7.7 KB),
	and wm_init() gives the core only the part that the page's rate needs.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the third knob is Mix; the button acts when it goes down; the
	LED does not blink the shape's number; the knobs are not smoothed). The
	web module adds these:

	- The shape is also a setting. In the Rack module the shape is button
	  state only, and the panel does not show it. Here the button and the
	  setting change the same core.shape, so the page shows the active shape
	  and the reader can pick one directly.
	- Depth is a setting with eleven steps. In the Rack module it is a
	  continuous slider in the context menu (on the hardware, BUTTON + POT2).
	  A web module setting is an integer choice, so the depth moves in steps
	  of 10 %. The default, 70 %, is the Rack default.
	- The shape and the depth do not persist. A web module has no saved
	  state, so every page load starts at Triangle and 70 %. The Rack module
	  keeps the shape in the patch.
	- The web module shows the labeled panel only.
	- wm_reset() also clears the triggers and the LED, and sets the depth
	  back to 70 %.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The Shape button acts on the first sample
	  of a block.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	CC0 1.0 Universal for the engine: the Flanger firmware is a maddie synths
	original by Madelyn Yeary, dedicated to the public domain. The notice
	lives at firmwares/hagiwo-mod2/mod2-flanger/LICENSE.md. The wasm file
	built from this glue contains the engine, so the page shows that credit
	and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { RATE_CONTROL, FEEDBACK_CONTROL, MIX_CONTROL, SHAPE_CONTROL, CONTROLS_LEN };
enum InputId { RETRIG_INPUT, BYPASS_INPUT, AUDIO_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { SWEEP_LIGHT, LIGHTS_LEN };
enum SettingId { SHAPE_SETTING, DEPTH_SETTING, SETTINGS_LEN };

// The depth setting's steps: 0 .. DEPTH_STEPS, each 1 / DEPTH_STEPS.
constexpr int DEPTH_STEPS = 10;
constexpr int DEPTH_DEFAULT_STEP = 7;  // 0.7, the Rack module's DEPTH_PARAM default

// The delay memory must be static: the wasm stack is 64 KB and it has no
// heap. Sized as sc::flangerArenaSamples() is, for the highest rate a browser
// is likely to run.
constexpr float MAX_SAMPLE_RATE = 192000.f;
constexpr uint32_t ARENA_MAX = (uint32_t)(sc::kFlangerBufferSec * MAX_SAMPLE_RATE) + 16;
int16_t arena[ARENA_MAX];
uint32_t arenaLen = (uint32_t)(sc::kFlangerBufferSec * 48000.f) + 16;

sc::FlangerCore core;
sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
wm::SchmittTrigger retrigTrigger;
wm::BooleanTrigger shapeButton;
int depthStep = DEPTH_DEFAULT_STEP;

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.4f, 0.5f, 0.5f, 0.f};
float controls[CONTROLS_LEN] = {0.4f, 0.5f, 0.5f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float sampleRate) {
	const float fs = sampleRate > 0.f ? sampleRate : 48000.f;
	dt = 1.f / fs;
	// The Rack module's updateArena(): the tap is set in milliseconds, so
	// the buffer length follows the rate.
	const uint32_t n = sc::flangerArenaSamples(fs);
	arenaLen = n < ARENA_MAX ? n : ARENA_MAX;
	wm_reset();
}

void wm_reset() {
	// The Rack module's onReset(), and its DEPTH_PARAM default. init() also
	// binds the buffer, so the core is ready even if the page resets it
	// before wm_init().
	inputDc.reset();
	core.init(arena, arenaLen);
	core.shape = sc::FLANGER_TRI;
	depthStep = DEPTH_DEFAULT_STEP;

	retrigTrigger.reset();
	shapeButton.reset();
	lights[SWEEP_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

// The shape setting and the button share core.shape, as the Rack module's
// dataFromJson() and its button do.
void wm_set_setting(int i, int v) {
	if (i == SHAPE_SETTING && v >= 0 && v < sc::FLANGER_SHAPE_COUNT) core.shape = (uint8_t) v;
	if (i == DEPTH_SETTING && v >= 0 && v <= DEPTH_STEPS) depthStep = v;
}

int wm_get_setting(int i) {
	if (i == SHAPE_SETTING) return core.shape;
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
	// The core has no buffer until wm_init() or wm_reset() binds one.
	if (!core.line.buf) return;

	// Shape button: controls are constant across a block, so the edge test
	// runs once per block.
	if (shapeButton.process(controls[SHAPE_CONTROL] > 0.5f))
		core.shape = (core.shape + 1) % sc::FLANGER_SHAPE_COUNT;

	// Same pot mappings as the firmware, including manual mode: with Rate
	// fully counterclockwise, the Feedback knob sweeps by hand and the
	// feedback amount freezes at its last value.
	const float ratePot = controls[RATE_CONTROL];
	const float fbPot = controls[FEEDBACK_CONTROL];
	core.manual = sc::flangerManual(ratePot);
	core.rateHz = sc::flangerRateHz(ratePot);
	if (core.manual)
		core.manualPos = fbPot;
	else
		core.feedback = sc::flangerFeedback(fbPot);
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

	// The LED follows the sweep, as on the hardware.
	lights[SWEEP_LIGHT] = core.ledLevel();
}
