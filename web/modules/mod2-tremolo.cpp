#include "web_module.h"
#include <TremoloCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Tremolo web module: an LFO moves the level of the audio input. The LFO has
	four shapes and can follow a clock.

	This glue file mirrors rack-plugins/src/mod2-tremolo.cpp. The LFO, the
	gain and the smoothing live in sc::TremoloCore; this file owns only the
	web module's I/O. When the Rack module's process() changes, change this
	file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  RATE_CONTROL     -> LFO rate, 0.1..30 Hz; with a clock, a
		                               ratio of the clock rate (1/4 to 4x)
		control 1  DEPTH_CONTROL    -> Depth, 0 none .. 1 full chop
		control 2  MIX_CONTROL      -> Wet/dry mix
		control 3  SHAPE_CONTROL    -> Shape, a momentary button: Sine,
		                               Triangle, Square, Ramp
		input 0    CLOCK_INPUT      -> Clock: the LFO rate follows its period
		input 1    RESET_INPUT      -> LFO phase reset on each rising edge
		input 2    AUDIO_INPUT      -> audio in, +/-5 V (the CV jack)
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    LFO_LIGHT        -> Follows the LFO

	There are no settings. The Rack module's right-click menu has only the
	panel style (labeled or hardware panel), which does not change the sound.

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the third knob is Mix; no tap tempo). The web module adds these:

	- A web module has no "connected" state for a jack. The Rack module follows
	  the clock while a cable is in IN1. In the web module the clock is
	  present while the last tick is less than four clock periods old, the
	  firmware's test. Without it, the LFO would keep the clock rate after the
	  reader turns the clock source off.
	- When the clock is lost, the web module forgets the period. The firmware
	  keeps it, so its first tick after a pause measures the pause as a
	  period. The Rack module never loses the clock while the cable is in.
	- The first clock tick only starts the timer, as in the firmware. The Rack
	  module measures its first period from the moment the cable went in. A
	  web module has no such moment: the timer would run from the page load,
	  and the first period would be the time the reader took to turn the
	  clock on.
	- The LFO shape does not persist. A web module has no saved state, so every
	  page load starts at Sine. The Rack module keeps the shape in the patch.
	- The web module shows the labeled panel only.
	- wm_reset() also clears the triggers, the clock and the LED.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The Shape button acts on the first sample
	  of a block.

	License:
	CC0 1.0 Universal for the engine: the Tremolo firmware is a maddie synths
	original by Madelyn Yeary, dedicated to the public domain. The notice
	lives at firmwares/hagiwo-mod2/mod2-tremolo/LICENSE.md. The wasm file
	built from this glue contains the engine, so the page shows that credit
	and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { RATE_CONTROL, DEPTH_CONTROL, MIX_CONTROL, SHAPE_CONTROL, CONTROLS_LEN };
enum InputId { CLOCK_INPUT, RESET_INPUT, AUDIO_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { LFO_LIGHT, LIGHTS_LEN };

sc::TremoloCore core;
sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
wm::SchmittTrigger clockTrigger;
wm::SchmittTrigger resetTrigger;
wm::BooleanTrigger shapeButton;

// Same limits as the Rack module and the firmware.
constexpr float MIN_RATE_HZ = 0.1f;
constexpr float MAX_RATE_HZ = 30.f;
// The clock is gone when the last tick is this many periods old (firmware).
constexpr float CLOCK_LOST_PERIODS = 4.f;

bool clockSeen = false;   // a tick has come, so clockTimer measures a period
float clockTimer = 0.f;   // seconds since the last IN1 edge
float clockPeriod = 0.f;  // measured IN1 period (0 = no clock)

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 0.5f, 1.f, 0.f};
float controls[CONTROLS_LEN] = {0.5f, 0.5f, 1.f, 0.f};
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
	// The Rack module's onReset().
	inputDc.reset();
	core.reset();
	core.shape = sc::TREMOLO_SINE;

	clockTrigger.reset();
	resetTrigger.reset();
	shapeButton.reset();
	clockSeen = false;
	clockTimer = 0.f;
	clockPeriod = 0.f;
	lights[LFO_LIGHT] = 0.f;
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

	// Shape button: controls are constant across a block, so the edge test
	// runs once per block.
	if (shapeButton.process(controls[SHAPE_CONTROL] > 0.5f))
		core.shape = (core.shape + 1) % sc::TREMOLO_SHAPE_COUNT;

	const float rateKnob = controls[RATE_CONTROL];
	core.depth = sc::tremoloDepth(controls[DEPTH_CONTROL]);
	core.wet = controls[MIX_CONTROL];

	for (int s = 0; s < n; s++) {
		// IN2: LFO phase reset on the rising edge. Same thresholds as the Rack
		// module's SchmittTrigger.
		if (resetTrigger.process(inputs[RESET_INPUT][s], 0.1f, 1.f)) core.resetPhase();

		// IN1: measure the clock period. See the header comment for the two
		// rules that replace the Rack module's isConnected().
		const bool tick = clockTrigger.process(inputs[CLOCK_INPUT][s], 0.1f, 1.f);
		if (clockSeen) {
			clockTimer += dt;
			if (tick) {
				if (clockTimer < 1.f / MIN_RATE_HZ) clockPeriod = clockTimer;
				clockTimer = 0.f;
			} else if (clockTimer >= 1.f / MIN_RATE_HZ ||
			           (clockPeriod > 0.f && clockTimer >= clockPeriod * CLOCK_LOST_PERIODS)) {
				clockSeen = false;
				clockPeriod = 0.f;
			}
		} else if (tick) {
			clockSeen = true;
			clockTimer = 0.f;
		}

		// With a clock, the rate knob picks a ratio of the clock rate.
		if (clockPeriod > 0.f)
			core.rateHz = wm::clamp((1.f / clockPeriod) * sc::tremoloClockRatio(rateKnob), MIN_RATE_HZ, MAX_RATE_HZ);
		else
			core.rateHz = sc::tremoloRateHz(rateKnob);

		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT][s] / 5.f, dt);
		const float out = core.process(in, dt);
		outputs[AUDIO_OUTPUT][s] = wm::clamp(out, -1.f, 1.f) * 5.f;
	}

	// The LED follows the LFO, as on the hardware.
	lights[LFO_LIGHT] = core.ledLevel();
}
