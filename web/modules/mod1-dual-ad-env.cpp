#include "web_module.h"
#include <DualADEnvCore.h>  // Shared AD-envelope core (also used by the firmware and the Rack module)

/*
	Dual ENV web module: two attack-decay envelopes that share the Attack,
	Release and Variation knobs, each with its own trigger input.

	This glue file mirrors rack-plugins/src/mod1-dual-ad-env.cpp. The
	envelope, the time mapping and the variation formula live in
	sc::DualADEnvCore, sc::adEnvMapTime, sc::adEnvVarScale and
	sc::adEnvApplyVariation; this file owns only the web module's I/O. When
	the Rack module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  ATTACK_CONTROL   -> Attack time
		control 1  RELEASE_CONTROL  -> Release time
		control 2  VARY_CONTROL     -> Timing variation
		control 3  TRIG1_CONTROL    -> Trigger Env 1, a momentary button
		input 0    F1_INPUT         -> Trigger 1: starts envelope 1 on a rising
		                               edge
		input 1    F3_INPUT         -> Trigger 2: starts envelope 2 on a rising
		                               edge
		output 0   F2_OUTPUT        -> Envelope 1, 0..10 V
		output 1   F4_OUTPUT        -> Envelope 2, 0..10 V
		light 0    ENV1_LIGHT       -> Follows envelope 1

	There are no settings: the Rack module has no right-click menu items.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (closed-form curves and a 33-point time table in place of the
	firmware's tables). The web module adds these:

	- The timing variation draws from a small xorshift generator with a fixed
	  seed, not from Rack's random::uniform(). So each page load plays the
	  same sequence of variations. The firmware does the same in its own way:
	  it calls random() and never calls randomSeed(), so the hardware also
	  replays one sequence after each power-up. Only the source of the random
	  numbers differs; the variation formula is the core's. As in the Rack
	  module, each trigger draws two numbers (attack, then release), and
	  envelope 1 draws before envelope 2.
	- wm_reset() also clears the triggers and the button state. Rack's
	  onReset() resets only the two envelopes.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample, so a trigger lands on the right sample. The
	  Trigger Env 1 button acts on the first sample of a block.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	MIT License for the engine: the original Dual AD firmware is by Robert
	Heel (rob-scape), from hgw-mod1-firmwares
	(github.com/rob-scape/hgw-mod1-firmwares), Copyright (c) 2025 Robert Heel,
	Copyright (c) 2026 Madelyn Yeary. The notice lives at
	firmwares/hagiwo-mod1/mod1-dual-ad-env/LICENSE.md. The wasm file built
	from this glue contains the engine, so the page shows that credit and
	license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { ATTACK_CONTROL, RELEASE_CONTROL, VARY_CONTROL, TRIG1_CONTROL, CONTROLS_LEN };
enum InputId { F1_INPUT, F3_INPUT, INPUTS_LEN };
enum OutputId { F2_OUTPUT, F4_OUTPUT, OUTPUTS_LEN };
enum LightId { ENV1_LIGHT, LIGHTS_LEN };

// Uniform random numbers in [0, 1), the stand-in for Rack's random::uniform().
// xorshift32 with a fixed seed: 24 random bits, as Rack's float uses.
uint32_t rngState = 0x2545F491u;

float randomUniform() {
	rngState ^= rngState << 13;
	rngState ^= rngState >> 17;
	rngState ^= rngState << 5;
	return (float) (rngState >> 8) * (1.f / 16777216.f);
}

sc::DualADEnvCore env1;
sc::DualADEnvCore env2;
wm::SchmittTrigger trig1In;
wm::SchmittTrigger trig2In;
wm::BooleanTrigger trig1Button;

// Defaults match the Rack module's config*() defaults: a short attack, a
// medium release, no variation. wm_set_control() puts a control back to its
// default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.1f, 0.3f, 0.f, 0.f};
float controls[CONTROLS_LEN] = {0.1f, 0.3f, 0.f, 0.f};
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
	env1.reset();
	env2.reset();
	trig1In.reset();
	trig2In.reset();
	trig1Button.reset();
	lights[ENV1_LIGHT] = 0.f;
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

	// Knobs (0..1, the same domain as the firmware's adc/1023) are constant
	// across a block, so map them once.
	const float atkPot = controls[ATTACK_CONTROL];
	const float relPot = controls[RELEASE_CONTROL];
	const float varPot = controls[VARY_CONTROL];

	// Convert to time in seconds via the shared mapping.
	const float baseAtk = sc::adEnvMapTime(atkPot);
	const float baseRel = sc::adEnvMapTime(relPot);

	// Variation amounts: the same formula as the firmware.
	const float atkVarAmount = varPot * sc::adEnvVarScale(atkPot);
	const float relVarAmount = varPot * sc::adEnvVarScale(relPot);

	// Trigger Env 1 button: the edge test runs once per block, and the press
	// acts on the first sample.
	bool trig1Btn = trig1Button.process(controls[TRIG1_CONTROL] > 0.5f);

	float out1 = 0.f;
	for (int s = 0; s < n; s++) {
		// Trigger 1: jack or front-panel button.
		const bool trig1Jack = trig1In.process(inputs[F1_INPUT][s], 0.1f, 1.f);
		if (trig1Jack || trig1Btn) {
			const float devAtk = randomUniform() * 2.f - 1.f;
			const float devRel = randomUniform() * 2.f - 1.f;
			env1.trigger(sc::adEnvApplyVariation(baseAtk, devAtk, atkVarAmount),
			             sc::adEnvApplyVariation(baseRel, devRel, relVarAmount));
		}
		trig1Btn = false;

		// Trigger 2: jack only.
		if (trig2In.process(inputs[F3_INPUT][s], 0.1f, 1.f)) {
			const float devAtk = randomUniform() * 2.f - 1.f;
			const float devRel = randomUniform() * 2.f - 1.f;
			env2.trigger(sc::adEnvApplyVariation(baseAtk, devAtk, atkVarAmount),
			             sc::adEnvApplyVariation(baseRel, devRel, relVarAmount));
		}

		// Advance both envelopes by one sample.
		out1 = env1.process(dt);
		const float out2 = env2.process(dt);

		// Scale 0..1 to 0..10 V.
		outputs[F2_OUTPUT][s] = out1 * 10.f;
		outputs[F4_OUTPUT][s] = out2 * 10.f;
	}

	// The LED follows envelope 1, read at the end of the block.
	if (n > 0) lights[ENV1_LIGHT] = out1;
}
