#include "web_module.h"
#include <StutterCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Stutter web module: a beat repeat. While the gate on IN2 is high, the last
	slice of the audio input repeats in divisions of the IN1 clock, or at a
	free length with no clock. The button changes the flavour: straight,
	decaying, pitch ramp up, pitch ramp down.

	This glue file mirrors rack-plugins/src/mod2-stutter.cpp. The recording
	buffer, the division clock, the grain window and the flavours live in
	sc::StutterCore; this file owns only the web module's I/O, the clock
	measurement and the buffer memory. When the Rack module's process()
	changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  LENGTH_CONTROL   -> Repeat length. With a clock: 1/8, 1/4,
		                               1/3, 1/2, 2/3, 1, 2 or 4 clock periods
		                               (cut to 1.3 s). With no clock: 20 ms
		                               at 0 to 1 s at 1 (exponential)
		control 1  BEHAV_CONTROL    -> Behavior amount. Decay: each repeat
		                               x1 at 0 to x0.5 at 1 (not below
		                               x0.05). Pitch: each repeat plays
		                               faster or slower by 0 % at 0 to 12 %
		                               at 1 (between x0.25 and x4)
		control 2  MIX_CONTROL      -> Wet/dry mix of the repeats
		control 3  MODE_CONTROL     -> Flavour, a momentary button: straight,
		                               decay, pitch up, pitch down
		setting 0  Flavour          -> The same flavour. The button changes
		                               it, so the page reads it back, and the
		                               reader can also pick one from the list.
		setting 1  Probability      -> The chance that each division repeats:
		                               100, 85, 50, 25 or 0 %. A division that
		                               does not repeat plays the dry input.
		                               The Rack module's menu.
		input 0    CLOCK_INPUT      -> Clock: the length knob picks a division
		                               of its period
		input 1    GATE_INPUT       -> Stutter gate: repeats while high (on
		                               at 1 V, off at 0.1 V)
		input 2    AUDIO_INPUT      -> audio in, +/-5 V (the CV jack)
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    REPEAT_LIGHT     -> Flashes on each repeat

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Buffer memory: the core records into a caller-owned int16 buffer of
	1.3 s. The firmware gives it a static array for its one rate, and the
	Rack module a std::vector that it sizes again on each sample-rate change.
	The wasm has no heap, so here the buffer is a static array sized for
	192 kHz (249,616 samples, 499 KB), and wm_init() gives the core only the
	part that the page's rate needs. The default 1 MB of wasm memory holds it.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the third knob is Mix; probability is a menu choice; no
	long-press latch; the button acts when it goes down; the LED does not
	blink the flavour's number). The web module adds these:

	- A web module has no "connected" state for a jack. The Rack module
	  follows the clock while a cable is in IN1. The web module uses the
	  firmware's rule: the clock counts while its last tick is less than four
	  periods and less than 1.3 s old, so the rule scales with the clock and
	  holds the bench clock at any tempo. A period of 1.3 s or more (below
	  46 BPM) is not a clock. As in the firmware, the first tick only starts
	  the count, and the period stays known after the clock stops, so the
	  first tick after a pause gives the old period again. Without this rule
	  the length would keep the clock division after the reader turns the
	  clock source off.
	- The flavour is also a setting. In the Rack module the flavour is
	  button state only, and the panel does not show it. Here the button and
	  the setting change the same core.mode, so the page shows the active
	  flavour and the reader can pick one directly.
	- The probability is a setting with the five values of the Rack module's
	  menu (on the hardware, BUTTON + POT2 sets any value).
	- The flavour and the probability do not persist. A web module has no
	  saved state, so every page load starts at Straight and 100 %. The Rack
	  module keeps both in the patch.
	- The web module shows the labeled panel only.
	- wm_reset() also clears the triggers, the clock and the LED.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The Flavour button acts on the first
	  sample of a block. The core smooths the length, the amount and the mix,
	  so a block step does not click.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	CC0 1.0 Universal for the engine: the Stutter firmware is a maddie synths
	original by Madelyn Yeary, dedicated to the public domain. The notice
	lives at firmwares/hagiwo-mod2/mod2-stutter/LICENSE.md. The wasm file
	built from this glue contains the engine, so the page shows that credit
	and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { LENGTH_CONTROL, BEHAV_CONTROL, MIX_CONTROL, MODE_CONTROL, CONTROLS_LEN };
enum SettingId { MODE_SETTING, PROB_SETTING, SETTINGS_LEN };
enum InputId { CLOCK_INPUT, GATE_INPUT, AUDIO_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { REPEAT_LIGHT, LIGHTS_LEN };

// The Rack module's probability menu, in its order. Step 0 is its default.
constexpr int PROB_STEPS = 5;
constexpr float PROB_VALUES[PROB_STEPS] = {1.f, 0.85f, 0.5f, 0.25f, 0.f};
int probStep = 0;

// The buffer must be static: the wasm stack is 64 KB and it has no heap.
// Sized as sc::stutterArenaSamples() is, for the highest rate a browser is
// likely to run.
constexpr float MAX_SAMPLE_RATE = 192000.f;
constexpr uint32_t ARENA_MAX = (uint32_t)(sc::kStutterBufferSec * MAX_SAMPLE_RATE) + 16;
int16_t arena[ARENA_MAX];
uint32_t arenaLen = (uint32_t)(sc::kStutterBufferSec * 48000.f) + 16;

sc::StutterCore core;
sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
wm::SchmittTrigger clockTrigger;
wm::SchmittTrigger gateTrigger;
wm::BooleanTrigger modeButton;

// IN1 clock, counted in samples as the firmware does. The count includes
// the edge sample, so a period is the exact number of samples between two
// edges. clockMax is the firmware's CLOCK_MAX_PERIOD: the buffer length.
// The count starts there, so the first tick only starts it.
constexpr float CLOCK_LOST_PERIODS = 4.f;
uint32_t clockMax = (uint32_t)(sc::kStutterBufferSec * 48000.f);
uint32_t sinceTick = clockMax;
uint32_t clockPeriod = 0;  // samples between the last two ticks (0 = none yet)

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.4f, 0.5f, 1.f, 0.f};
float controls[CONTROLS_LEN] = {0.4f, 0.5f, 1.f, 0.f};
float sampleRate = 48000.f;
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float sr) {
	sampleRate = sr > 0.f ? sr : 48000.f;
	dt = 1.f / sampleRate;
	// The Rack module's updateArena(): the buffer holds 1.3 s at any rate.
	const uint32_t n = sc::stutterArenaSamples(sampleRate);
	arenaLen = n < ARENA_MAX ? n : ARENA_MAX;
	clockMax = (uint32_t)(sc::kStutterBufferSec * sampleRate);
	wm_reset();
}

void wm_reset() {
	// The Rack module's onReset(). init() also binds the buffer, so the core
	// is ready even if the page resets it before wm_init().
	inputDc.reset();
	core.init(arena, arenaLen);
	core.mode = sc::STUTTER_STRAIGHT;
	probStep = 0;
	core.probability = PROB_VALUES[probStep];

	clockTrigger.reset();
	gateTrigger.reset();
	modeButton.reset();
	sinceTick = clockMax;
	clockPeriod = 0;
	lights[REPEAT_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

// The flavour setting and the button share core.mode, as the Rack module's
// dataFromJson() and its button do.
void wm_set_setting(int i, int v) {
	if (i == MODE_SETTING && v >= 0 && v < sc::STUTTER_MODE_COUNT) core.mode = (uint8_t) v;
	if (i == PROB_SETTING && v >= 0 && v < PROB_STEPS) {
		probStep = v;
		core.probability = PROB_VALUES[v];
	}
}

int wm_get_setting(int i) {
	if (i == MODE_SETTING) return core.mode;
	if (i == PROB_SETTING) return probStep;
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

	// Flavour button: controls are constant across a block, so the edge test
	// runs once per block.
	if (modeButton.process(controls[MODE_CONTROL] > 0.5f))
		core.mode = (core.mode + 1) % sc::STUTTER_MODE_COUNT;

	const float lenKnob = controls[LENGTH_CONTROL];
	core.amount = controls[BEHAV_CONTROL];
	core.wet = controls[MIX_CONTROL];

	for (int s = 0; s < n; s++) {
		// IN1: measure the clock period. Same thresholds as the Rack module's
		// SchmittTrigger. See the header comment for the firmware rule that
		// replaces the Rack module's isConnected().
		if (sinceTick < 0xFFFFFFF0u) sinceTick++;
		if (clockTrigger.process(inputs[CLOCK_INPUT][s], 0.1f, 1.f)) {
			if (sinceTick < clockMax) clockPeriod = sinceTick;
			sinceTick = 0;
		}
		const bool clocked =
		    clockPeriod > 0 && sinceTick < clockPeriod * CLOCK_LOST_PERIODS && sinceTick < clockMax;

		// With a clock, the length knob picks a division of its period.
		if (clocked)
			core.sliceSec = wm::clamp(clockPeriod * dt * sc::stutterClockRatio(lenKnob), 0.020f, sc::kStutterBufferSec);
		else
			core.sliceSec = sc::stutterFreeSec(lenKnob);

		// IN2 stutter gate: repeats while high. process() returns true only
		// on the rising edge, so the state comes from isHigh().
		gateTrigger.process(inputs[GATE_INPUT][s], 0.1f, 1.f);
		core.engaged = gateTrigger.isHigh();

		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT][s] / 5.f, dt);
		const float out = core.process(in, dt);
		outputs[AUDIO_OUTPUT][s] = wm::clamp(out, -1.f, 1.f) * 5.f;
	}

	// The LED flashes on each repeat, as on the hardware.
	lights[REPEAT_LIGHT] = core.ledLevel();
}
