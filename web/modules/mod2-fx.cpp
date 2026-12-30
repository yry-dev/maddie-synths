#include "web_module.h"
#include <FxPlatformCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	FX web module: sixteen effects behind one panel, for the audio on the CV
	jack. The button or the Algorithm setting picks the effect.

	This glue file mirrors rack-plugins/src/mod2-fx.cpp. The sixteen effect
	cores, the knob mapping of each algorithm and the click-free switch live
	in sc::FxPlatformCore; this file owns only the web module's I/O and the
	shared memory arena. When the Rack module's process() changes, change
	this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  MAIN_CONTROL     -> Main parameter: time, rate, pitch,
		                               drive, fold or size, by algorithm
		control 1  CHAR_CONTROL     -> Character: feedback, depth, tone,
		                               bits, decay, timbre or grain, by
		                               algorithm
		control 2  MIX_CONTROL      -> Wet/dry mix
		control 3  ALGO_CONTROL     -> Next algorithm, a momentary button
		setting 0  Algorithm        -> The same algorithm. The button changes
		                               it, so the page reads it back, and the
		                               reader can also pick one from the list.
		setting 1  Sub-mode         -> The active algorithm's sub-mode (the
		                               Rack menu's "Next sub-mode"). Each
		                               algorithm has 1 to 5; a larger value
		                               wraps around.
		input 0    CLOCK_INPUT      -> Clock, tap or trigger, by algorithm.
		                               The clock rule lives in the core
		                               (see the Rack module's header).
		input 1    GATE_INPUT       -> Gate action, by algorithm: above 1 V
		input 2    AUDIO_INPUT      -> audio in, +/-5 V (the CV jack)
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    ACTIVITY_LIGHT   -> Follows the output level

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Memory: one int16 arena serves whichever algorithm runs. The firmware
	gives it a static array for its one rate, and the Rack module a
	std::vector that it sizes again on each sample-rate change. The wasm has
	no heap, so here the arena is a static array sized for 192 kHz
	(480,064 samples, 938 KB; the root Makefile gives this wasm 2 MB of
	memory), and wm_init() gives the core only the part that the page's rate
	needs: 2.5 s at every rate up to 192 kHz.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the third knob is Mix; the button acts when it goes down; the
	sub-mode is not on a long press; the LED does not blink the algorithm's
	number; IN1 and IN2 use voltage thresholds). The web module adds these:

	- The algorithm and the sub-mode are also settings. In the Rack module
	  the algorithm is a menu item and button state, and the sub-mode a menu
	  action. Here the button and the setting change the same algorithm, so
	  the page shows the active one and the reader can pick one directly.
	  The page reads back the algorithm that a switch goes to, at once, not
	  10 ms later when the fade-out ends.
	- The algorithm and the sub-modes do not persist. A web module has no
	  saved state, so every page load starts in Delay. The Rack module keeps
	  them in the patch.
	- The web module shows the labeled panel only.
	- wm_reset() also clears the triggers and the LED.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The button acts on the first sample of a
	  block.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default.

	License:
	CC0 1.0 Universal for the engine: the FX firmware is a maddie synths
	original by Madelyn Yeary, dedicated to the public domain. The notice
	lives at firmwares/hagiwo-mod2/mod2-fx/LICENSE.md. The wasm file built
	from this glue contains the engine, so the page shows that credit and
	license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { MAIN_CONTROL, CHAR_CONTROL, MIX_CONTROL, ALGO_CONTROL, CONTROLS_LEN };
enum InputId { CLOCK_INPUT, GATE_INPUT, AUDIO_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { ACTIVITY_LIGHT, LIGHTS_LEN };
enum SettingId { ALGO_SETTING, SUBMODE_SETTING, SETTINGS_LEN };

// The arena must be static: the wasm stack is 64 KB and it has no heap.
// Sized as sc::fxArenaSamples() is, for the highest rate a browser is likely
// to run.
constexpr float MAX_SAMPLE_RATE = 192000.f;
constexpr uint32_t ARENA_MAX = (uint32_t)(sc::kFxArenaSec * MAX_SAMPLE_RATE) + 64;
int16_t arena[ARENA_MAX];
uint32_t arenaLen = (uint32_t)(sc::kFxArenaSec * 48000.f) + 64;

sc::FxPlatformCore core;
sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
wm::SchmittTrigger clockTrigger;
wm::BooleanTrigger algoButton;

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 0.5f, 0.5f, 0.f};
float controls[CONTROLS_LEN] = {0.5f, 0.5f, 0.5f, 0.f};
float dt = 1.f / 48000.f;
float sampleRate = 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float rate) {
	sampleRate = rate > 0.f ? rate : 48000.f;
	dt = 1.f / sampleRate;
	// The Rack module's updateArena(): every time in the cores is set in
	// seconds, so the arena length follows the rate.
	const uint32_t n = sc::fxArenaSamples(sampleRate);
	arenaLen = n < ARENA_MAX ? n : ARENA_MAX;
	wm_reset();
}

void wm_reset() {
	// The Rack module's onReset(). init() binds the arena first, so the core
	// is ready even if the page resets it before wm_init().
	inputDc.reset();
	core.init(arena, arenaLen);
	core.reset();

	clockTrigger.reset();
	algoButton.reset();
	lights[ACTIVITY_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// Rack never holds a NaN param, so a NaN puts the control back to its
	// default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

// The Algorithm setting and the button share the core's algorithm, as the
// Rack module's menu and its button do. Both settings act on the algorithm
// that a switch goes to (pendingAlgo), which is the active one when no
// switch is under way.
void wm_set_setting(int i, int v) {
	if (i == ALGO_SETTING && v >= 0 && v < sc::FX_ALGO_COUNT) {
		core.requestAlgorithm((uint8_t) v);
	} else if (i == SUBMODE_SETTING && v >= 0) {
		const uint8_t a = core.pendingAlgo;
		if (a == core.algo)
			core.setMode((uint8_t) v);
		else  // initActive() gives the wavefolder its mode at the swap
			core.modeOf[a] = (uint8_t)(v % sc::fxModeCount(a));
	}
}

int wm_get_setting(int i) {
	if (i == ALGO_SETTING) return core.pendingAlgo;
	if (i == SUBMODE_SETTING) return core.modeOf[core.pendingAlgo];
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
	if (!core.arena) return;

	// ALGO button: next algorithm (click-free swap handled by the core).
	// Controls are constant across a block, so the edge test runs once per
	// block.
	if (algoButton.process(controls[ALGO_CONTROL] > 0.5f))
		core.nextAlgorithm();

	// Same control surface as the firmware.
	core.setControls(controls[MAIN_CONTROL], controls[CHAR_CONTROL], controls[MIX_CONTROL]);

	for (int s = 0; s < n; s++) {
		// IN1 rising edge -> clock / tap / trigger (per algorithm).
		if (clockTrigger.process(inputs[CLOCK_INPUT][s], 0.1f, 1.f))
			core.onClock();

		// IN2 level -> gate action (per algorithm).
		core.setGate(inputs[GATE_INPUT][s] > 1.f);

		// Control-rate hook (ring-mod pitch tracker; no-op otherwise).
		core.analyze(sampleRate);

		// +/-5 V -> -1..1 through the shared platform and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT][s] / 5.f, dt);
		const float out = core.process(in, dt);
		outputs[AUDIO_OUTPUT][s] = wm::clamp(out, -1.f, 1.f) * 5.f;
	}

	// LED = output activity, as on the hardware.
	lights[ACTIVITY_LIGHT] = core.ledLevel();
}
