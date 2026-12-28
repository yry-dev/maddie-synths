#include "web_module.h"
#include <EuclideanCore.h>  // Shared Euclidean sequencer core (also used by the firmware and the Rack module)

/*
	Euclidean web module: 8- or 16-step Euclidean rhythm sequencer with a
	probability gate.

	This glue file mirrors rack-plugins/src/mod1-euclidean.cpp. The pattern,
	the step counter, the probability test and the knob mapping live in
	sc::EuclideanCore and sc::euclideanMapParams; this file owns only the web
	module's I/O. When the Rack module's process() changes, change this file
	to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  HITS_CONTROL     -> Hits
		control 1  PROB_CONTROL     -> Probability
		control 2  LENGTH_CONTROL   -> Step length, a latch (0 is 8 steps, 1 is
		                               16 steps), as in the Rack module
		control 3  RESET_CONTROL    -> Reset step, a momentary button (the Rack
		                               module sets it up with configParam() but
		                               shows it as a VCVButton)
		input 0    F1_RESET_INPUT   -> Reset trigger: back to step 0
		input 1    F2_CLOCK_INPUT   -> Clock: one step on each rising edge
		input 2    F3_HITSCV_INPUT  -> Hits CV, 0..5 V adds to Hits
		output 0   F4_GATE_OUTPUT   -> Gate, a 10 ms pulse of 10 V on each hit
		light 0    STEP_LIGHT       -> On while the gate is high

	There are no settings: the Rack module has no right-click menu items.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (patterns from a formula in place of the firmware's tables). The
	web module adds these:

	- The probability gate draws from a small xorshift generator with a fixed
	  seed, not from Rack's random::uniform(). So each page load plays the same
	  random sequence. The firmware does the same in its own way: it calls
	  random() and never calls randomSeed(), so the hardware also replays one
	  sequence after each power-up. Only the source of the random numbers
	  differs; the probability test is the core's.
	- A web module has no "connected" state for a jack. The Rack module adds
	  the F3 CV only when a cable is in F3. Here F3 is 0 V when its source is
	  off, and pot + 0 V gives the same hit count as the pot alone, so the
	  result is the same.
	- wm_reset() also clears the triggers and the gate pulse. Rack's onReset()
	  resets only the step counter.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample, so a clock edge lands on the right sample.
	  The Reset step button acts once per block.
	- The Rack module tests F1 and the button with ||, so on a sample where F1
	  fires, Rack skips the button trigger and sees a press one sample later.
	  Here the button trigger runs once per block, before the first sample, so
	  F1 never hides a press. Both reset to step 0; the step can differ only if
	  a clock edge lands on that one sample.

	License:
	CC0 1.0 Universal for the engine: the original Euclidean firmware is by
	HAGIWO, published at note.com/solder_state/n/n42841e48c0ea, and HAGIWO
	dedicated it to the public domain. The notice lives at
	firmwares/hagiwo-mod1/mod1-euclidean/LICENSE.md. The wasm file built from
	this glue contains the engine, so the page shows that credit and license
	beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { HITS_CONTROL, PROB_CONTROL, LENGTH_CONTROL, RESET_CONTROL, CONTROLS_LEN };
enum InputId { F1_RESET_INPUT, F2_CLOCK_INPUT, F3_HITSCV_INPUT, INPUTS_LEN };
enum OutputId { F4_GATE_OUTPUT, OUTPUTS_LEN };
enum LightId { STEP_LIGHT, LIGHTS_LEN };

// Uniform random numbers in [0, 1), the stand-in for Rack's random::uniform().
// xorshift32 with a fixed seed: 24 random bits, as Rack's float uses.
uint32_t rngState = 0x2545F491u;

float randomUniform() {
	rngState ^= rngState << 13;
	rngState ^= rngState >> 17;
	rngState ^= rngState << 5;
	return (float) (rngState >> 8) * (1.f / 16777216.f);
}

sc::EuclideanCore euclid;
wm::SchmittTrigger resetTrigger;
wm::SchmittTrigger clockTrigger;
wm::BooleanTrigger resetBtnTrigger;
wm::PulseGenerator gatePulse;

// Defaults match the Rack module's config*() defaults: half the hits, always
// fire, 8 steps.
float controls[CONTROLS_LEN] = {0.5f, 1.f, 0.f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

// Rack's clamp(): fmax(fmin(x, hi), lo). It turns a NaN into hi, as the Rack
// module does with a NaN on F3.
float rackClamp(float x, float lo, float hi) {
	return fmaxf(fminf(x, hi), lo);
}

}  // namespace

void wm_init(float sampleRate) {
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

void wm_reset() {
	euclid.reset();
	resetTrigger.reset();
	clockTrigger.reset();
	resetBtnTrigger.reset();
	gatePulse.reset();
	lights[STEP_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	controls[i] = sc::clampf(v01, 0.f, 1.f);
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

	// RESET button: controls are constant across a block, so the edge test
	// runs once per block, before the first sample.
	bool buttonReset = resetBtnTrigger.process(controls[RESET_CONTROL] > 0.5f);

	bool gateHigh = false;
	for (int s = 0; s < n; s++) {
		// Reset step on a rising edge of F1 or of the RESET button. Same
		// thresholds as the Rack module's SchmittTrigger.
		if (resetTrigger.process(inputs[F1_RESET_INPUT][s], 0.1f, 1.f) || buttonReset) euclid.reset();
		buttonReset = false;

		// Clock: advance the sequencer on a rising edge of F2.
		const bool clockRose = clockTrigger.process(inputs[F2_CLOCK_INPUT][s], 0.1f, 1.f);

		// Hits: pot + F3 CV (0..5 V adds to the 0..1 pot value), as in the
		// Rack module (see the header comment on the connected state).
		const float hits01 = rackClamp(controls[HITS_CONTROL] + inputs[F3_HITSCV_INPUT][s] / 5.f, 0.f, 1.f);

		// Map controls to sequencer parameters via the shared core.
		const sc::EuclideanParams ep =
			sc::euclideanMapParams(hits01, controls[PROB_CONTROL], controls[LENGTH_CONTROL]);

		// Step the sequencer with a fresh random value for the probability gate.
		// Rack draws one on every sample, so this does too.
		if (euclid.step(clockRose, randomUniform(), ep)) gatePulse.trigger(0.01f);  // 10 ms, the firmware's triggerTime

		gateHigh = gatePulse.process(dt);
		outputs[F4_GATE_OUTPUT][s] = gateHigh ? 10.f : 0.f;
	}

	// The LED shows the gate, read at the end of the block.
	if (n > 0) lights[STEP_LIGHT] = gateHigh ? 1.f : 0.f;
}
