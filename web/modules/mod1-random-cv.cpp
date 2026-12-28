#include "web_module.h"
#include <RandomCvCore.h>  // Shared random CV sequencer core (also used by the firmware and the Rack module)

/*
	Random CV web module: a loop of random CV steps with a probability gate,
	one step on each clock edge.

	This glue file mirrors rack-plugins/src/mod1-random-cv.cpp. The pattern,
	the random number generator, the step counter and the gate test live in
	sc::RandomCvCore and sc::randomCvMapParams; this file owns only the web
	module's I/O. When the Rack module's process() changes, change this file
	to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  STEPS_CONTROL    -> Steps (3, 4, 5, 8, 16, 32)
		control 1  LEVEL_CONTROL    -> CV level
		control 2  PROB_CONTROL     -> Gate probability
		control 3  RESEED_CONTROL   -> Reseed pattern, a momentary button
		input 0    CLOCK_INPUT      -> Clock: one step on each rising edge
		input 1    RESEED_INPUT     -> Reseed trigger: a new pattern on each
		                               rising edge
		output 0   CV_OUTPUT        -> CV, 0..10 V
		output 1   GATE_OUTPUT      -> Gate, a 2 ms pulse of 10 V
		light 0    CV_LIGHT         -> Follows the CV

	There are no settings: the Rack module has no right-click menu items.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too. The web module adds these:

	- Random numbers: the core has its own xorshift generator, and the Rack
	  module seeds it with the fixed value 0xDEADBEEF at start and on reset.
	  The web module does the same, so it plays the same patterns as the Rack
	  module. The firmware seeds it from analog noise instead.
	- wm_reset() also clears the triggers, the button state and the gate
	  pulse. Rack's onReset() only seeds the core.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample, so a clock edge lands on the right sample.
	  The Reseed pattern button acts on the first sample of a block.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	CC0 1.0 Universal for the engine: the original Random CV firmware is by
	HAGIWO, published at note.com/solder_state/n/nd2af5f03a9c7, and HAGIWO
	dedicated it to the public domain. The notice lives at
	firmwares/hagiwo-mod1/mod1-random-cv/LICENSE.md. The wasm file built from
	this glue contains the engine, so the page shows that credit and license
	beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { STEPS_CONTROL, LEVEL_CONTROL, PROB_CONTROL, RESEED_CONTROL, CONTROLS_LEN };
enum InputId { CLOCK_INPUT, RESEED_INPUT, INPUTS_LEN };
enum OutputId { CV_OUTPUT, GATE_OUTPUT, OUTPUTS_LEN };
enum LightId { CV_LIGHT, LIGHTS_LEN };

sc::RandomCvCore voice;
wm::SchmittTrigger clockTrig;
wm::SchmittTrigger reseedInputTrig;
wm::BooleanTrigger reseedParamTrig;
wm::PulseGenerator gatePulse;

// Defaults match the Rack module's config*() defaults: 5 steps (knob 0.5),
// full level, half the gates. wm_set_control() puts a control back to its default when
// it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 1.f, 0.5f, 0.f};
float controls[CONTROLS_LEN] = {0.5f, 1.f, 0.5f, 0.f};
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
	voice.seed(0xDEADBEEFu);
	clockTrig.reset();
	reseedInputTrig.reset();
	reseedParamTrig.reset();
	gatePulse.reset();
	lights[CV_LIGHT] = 0.f;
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

	// The knobs are constant across a block, so map them once.
	const sc::RandomCvParams p =
		sc::randomCvMapParams(controls[STEPS_CONTROL], controls[LEVEL_CONTROL], controls[PROB_CONTROL]);

	// Reseed pattern button: the edge test runs once per block, and the press
	// acts on the first sample, after the F2 test, as in the Rack module.
	bool buttonReseed = reseedParamTrig.process(controls[RESEED_CONTROL] > 0.5f);

	float cv = 0.f;
	for (int s = 0; s < n; s++) {
		// Reseed: rising edge on F2 or a press of the button.
		if (reseedInputTrig.process(inputs[RESEED_INPUT][s], 0.1f, 1.f)) voice.randomize();
		if (buttonReseed) voice.randomize();
		buttonReseed = false;

		// Clock: advance the sequencer on a rising edge.
		const bool clockRose = clockTrig.process(inputs[CLOCK_INPUT][s], 0.1f, 1.f);
		const sc::RandomCvFrame frame = voice.step(clockRose, p);

		// Gate: a 2 ms pulse on steps that fire.
		if (clockRose && frame.gate) gatePulse.trigger(2e-3f);

		outputs[CV_OUTPUT][s] = frame.cv * 10.f;
		outputs[GATE_OUTPUT][s] = gatePulse.process(dt) ? 10.f : 0.f;
		cv = frame.cv;
	}

	// The LED follows the CV, read at the end of the block.
	if (n > 0) lights[CV_LIGHT] = cv;
}
