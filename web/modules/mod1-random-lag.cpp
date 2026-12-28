#include "web_module.h"
#include <RandomLagCore.h>  // Shared walk + lag core (also used by the firmware and the Rack module)

/*
	Rnd + Lag web module: a slow random walk on F4, and on F2 a lagged copy of
	it that trails behind.

	This glue file mirrors rack-plugins/src/mod1-random-lag.cpp. The walk, its
	random number generator, the gravity pull, the lag follower and the knob
	mapping live in sc::RandomLagCore and sc::randomLagMapParams; this file
	owns only the web module's I/O. When the Rack module's process() changes,
	change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  RATE_CONTROL     -> Rate (step speed)
		control 1  BIAS_CONTROL     -> Bias (output offset)
		control 2  CHAOS_CONTROL    -> Chaos (step size)
		control 3  GRAV_CONTROL     -> Gravity mode, a latch (0 is the random
		                               walk, 1 pulls the walk back to 0), as in
		                               the Rack module
		input 0    F1_INPUT         -> Lag-amount CV, 0..10 V: 0 V lets F2
		                               drift from F4, 10 V makes it follow
		                               closely
		input 1    F3_INPUT         -> Chaos depth CV, 0..5 V adds to Chaos
		output 0   F2_OUTPUT        -> Lagged walk, 0..10 V
		output 1   F4_OUTPUT        -> Main walk, 0..10 V
		light 0    WALK_LIGHT       -> Follows the main walk

	There are no settings: the Rack module has no right-click menu items.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too. The web module adds these:

	- Random numbers: the core has its own xorshift generator with a fixed
	  seed, and the Rack module and the firmware use it as it is. So the web
	  module plays the same walk as the Rack module at the same sample rate.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	MIT License for the engine: the original Random Walk + Lag firmware is
	the mod1_randomwalk sketch by Robert Heel (rob-scape) for the HAGIWO MOD1,
	from hgw-mod1-firmwares (github.com/rob-scape/hgw-mod1-firmwares),
	Copyright (c) 2025 Robert Heel, Copyright (c) 2026 Madelyn Yeary. The
	notice lives at
	firmwares/hagiwo-mod1/mod1-random-lag/LICENSE.md. The wasm file built from
	this glue contains the engine, so the page shows that credit and license
	beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { RATE_CONTROL, BIAS_CONTROL, CHAOS_CONTROL, GRAV_CONTROL, CONTROLS_LEN };
enum InputId { F1_INPUT, F3_INPUT, INPUTS_LEN };
enum OutputId { F2_OUTPUT, F4_OUTPUT, OUTPUTS_LEN };
enum LightId { WALK_LIGHT, LIGHTS_LEN };

sc::RandomLagCore voice;

// Defaults match the Rack module's config*() defaults: a slow rate, no
// offset, medium chaos, gravity off. wm_set_control() puts a control back to
// its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.3f, 0.5f, 0.5f, 0.f};
float controls[CONTROLS_LEN] = {0.3f, 0.5f, 0.5f, 0.f};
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
	voice.reset();
	lights[WALK_LIGHT] = 0.f;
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

	// Gravity mode from the latch.
	voice.gravityMode = controls[GRAV_CONTROL] > 0.5f;

	float walk01 = 0.f;
	for (int s = 0; s < n; s++) {
		// F1 lag-amount CV: 0..10 V -> the core's lagCV 0..1. wm::clamp turns
		// a NaN into the top of the range, as Rack's clamp() does.
		const float lagCV = wm::clamp(inputs[F1_INPUT][s] / 10.f, 0.f, 1.f);

		// F3 chaos CV: 0..5 V -> 0..1, added to the Chaos knob in the core.
		const float cv3 = wm::clamp(inputs[F3_INPUT][s] / 5.f, 0.f, 1.f);

		const sc::RandomLagParams rp = sc::randomLagMapParams(
			controls[RATE_CONTROL], controls[BIAS_CONTROL], controls[CHAOS_CONTROL], lagCV, cv3);

		// Advance one sample. The firmware has no reset trigger, so the walk
		// runs freely.
		voice.process(dt, /*trigRose=*/false, rp);

		// Scale the 0..1 outputs to 0..10 V.
		walk01 = voice.walkOut(rp.bias);
		outputs[F4_OUTPUT][s] = walk01 * 10.f;
		outputs[F2_OUTPUT][s] = voice.laggedOut(rp.bias) * 10.f;
	}

	// The LED follows the main walk, read at the end of the block.
	if (n > 0) lights[WALK_LIGHT] = walk01;
}
