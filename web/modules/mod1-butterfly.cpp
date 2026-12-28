#include "web_module.h"
#include <LorenzCore.h>  // Shared Lorenz core (also used by the firmware and the Rack module)

/*
	Butterfly web module: Lorenz attractor, three chaotic CV outputs.

	This glue file mirrors rack-plugins/src/mod1-butterfly.cpp. The Lorenz
	system and the knob mapping live in sc::LorenzCore and sc::lorenzMapParams;
	this file owns only the web module's I/O and its clock. When the Rack
	module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  POT1   -> Sigma (also picks one of 3 integration step sizes)
		control 1  POT2   -> Rho
		control 2  POT3   -> Beta
		control 3  BUTTON -> Slow mode, a latch (0 off, 1 on), as in the Rack
		                     module: a param, not a menu setting
		input 0    F1     -> Trigger: resets the attractor on a rising edge
		output 0   F2     -> X axis, +/-5 V
		output 1   F3     -> Y axis, +/-5 V
		output 2   F4     -> Z axis, 0..10 V
		light 0           -> Blinks at the integration step rate

	There are no settings: the Rack module has no right-click menu items.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the emulated 2 kHz loop, the sub-stepped integration). The web
	module adds these:

	- Slow mode does not persist. A web module has no saved state, so every
	  page load starts with slow mode off.
	- wm_reset() also clears the F1 trigger state and the LED blink state.
	  Rack's onReset() resets only the attractor.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample. The F1 jack is still read sample by sample, so a reset
	  lands on the right sample.

	License:
	MIT License for the engine: the core comes from
	firmwares/hagiwo-mod1/mod1-butterfly, which is forked from the mod1-lorenz
	sketch by Robert Heel (rob-scape) in his MIT-licensed hgw-mod1-firmwares
	(github.com/rob-scape/hgw-mod1-firmwares). The notice lives at
	firmwares/hagiwo-mod1/mod1-butterfly/LICENSE.md. The wasm file built from
	this glue contains that core, so the page shows that credit and license
	beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { SIGMA_CONTROL, RHO_CONTROL, BETA_CONTROL, SLOW_CONTROL, CONTROLS_LEN };
enum InputId { F1_INPUT, INPUTS_LEN };
enum OutputId { F2_OUTPUT, F3_OUTPUT, F4_OUTPUT, OUTPUTS_LEN };
enum LightId { STEP_LIGHT, LIGHTS_LEN };

// Emulated Arduino loop rate, the same constant as the Rack module. It sets
// how fast the attractor moves for a given step size.
constexpr float LOOP_HZ = 2000.f;
// Largest internal Euler step, the same as the Rack module, so the integration
// stays stable at every sample rate.
constexpr float MAX_DT = 0.004f;

sc::LorenzCore lorenz;
wm::SchmittTrigger resetTrigger;

// Defaults match the Rack module's configParam defaults: knobs centered,
// slow mode off.
float controls[CONTROLS_LEN] = {0.5f, 0.5f, 0.5f, 0.f};
float sampleTime = 1.f / 48000.f;

// LED blink state, as in the Rack module.
float blinkPhase = 0.f;
bool ledOn = false;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

int clampi(int x, int lo, int hi) {
	return x < lo ? lo : (x > hi ? hi : x);
}

}  // namespace

void wm_init(float sampleRate) {
	sampleTime = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

void wm_reset() {
	lorenz.reset();
	resetTrigger.reset();
	blinkPhase = 0.f;
	ledOn = false;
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

	// Controls are constant across a block, so the parameter mapping, the
	// sub-step count and the blink period are too. The Rack module computes
	// them per sample from the same values.
	const bool slow = controls[SLOW_CONTROL] > 0.5f;
	const sc::LorenzParams lp =
		sc::lorenzMapParams(controls[SIGMA_CONTROL], controls[RHO_CONTROL], controls[BETA_CONTROL], slow);

	// Advance simulation time for each sample, emulating LOOP_HZ steps of lp.dt
	// per second. Sub-step at a fixed internal dt for numeric stability.
	const float simDelta = lp.dt * LOOP_HZ * sampleTime;
	const int steps = clampi((int) ceilf(simDelta / MAX_DT), 1, 64);
	const float dt = simDelta / steps;

	// LED blinks at the step rate (firmware: faster step -> faster blink). This
	// is Rack's rescale(fwDt * 1e6, 50, 10000, 500, 50), then clamp.
	const float blinkMs = sc::clampf(sc::mapf(lp.dt * 1e6f, 50.f, 10000.f, 500.f, 50.f), 50.f, 500.f);

	for (int s = 0; s < n; s++) {
		// F1: reset the attractor on a rising edge. Same thresholds as the Rack
		// module's SchmittTrigger.
		if (resetTrigger.process(inputs[F1_INPUT][s], 0.1f, 1.f)) lorenz.reset();

		for (int i = 0; i < steps; i++) lorenz.step(lp.sigma, lp.rho, lp.beta, dt);

		// Scale to Rack voltages. x/y are bipolar (~+/-30) -> +/-5 V. z is
		// unipolar (~0..50) -> 0..10 V. Same source ranges as the firmware.
		outputs[F2_OUTPUT][s] = sc::clampf(lorenz.x / 30.f * 5.f, -5.f, 5.f);
		outputs[F3_OUTPUT][s] = sc::clampf(lorenz.y / 30.f * 5.f, -5.f, 5.f);
		outputs[F4_OUTPUT][s] = sc::clampf(lorenz.z / 50.f * 10.f, 0.f, 10.f);

		blinkPhase += sampleTime;
		if (blinkPhase >= blinkMs * 1e-3f) {
			blinkPhase = 0.f;
			ledOn = !ledOn;
		}
	}

	lights[STEP_LIGHT] = ledOn ? 1.f : 0.f;
}
