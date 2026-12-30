#include "web_module.h"
#include <DelayFxCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Delay web module: a mono digital delay from 10 ms to 5 s for the audio on
	the CV jack, with clean or dirty repeats, feedback up to 110 %, clock
	sync and a hold gate.

	This glue file mirrors rack-plugins/src/mod2-delay.cpp. The delay line,
	the crossfading read heads, the feedback loop and the hold live in
	sc::DelayFxCore; this file owns only the web module's I/O, the clock
	measurement and the delay memory. When the Rack module's process()
	changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  TIME_CONTROL     -> Delay time: 10 ms at 0 to 5 s at 1
		                               (exponential). With a clock on IN1 it
		                               picks a ratio of the clock period:
		                               1/4, 1/3, 1/2, 2/3, 3/4, 1, 3/2, 2.
		control 1  FEEDBACK_CONTROL -> Feedback: 0 to 110 %. Above 100 %
		                               (91 % of the knob) the repeats grow
		                               to a steady, soft-limited level.
		control 2  MIX_CONTROL      -> Wet/dry mix
		control 3  MODE_CONTROL     -> Repeat colour, a momentary button:
		                               clean, dirty
		setting 0  Repeat           -> The same colour. The button changes it,
		                               so the page reads it back, and the
		                               reader can also pick a colour from the
		                               list.
		input 0    CLOCK_INPUT      -> Clock: the time follows the measured
		                               period (see the knob)
		input 1    HOLD_INPUT       -> Hold gate: above 1 V, no new input goes
		                               into the delay line and the line
		                               repeats unchanged
		input 2    AUDIO_INPUT      -> audio in, +/-5 V (the CV jack)
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    TIME_LIGHT       -> Blinks once per delay time

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Delay memory: the core reads and writes a caller-owned int16 buffer. The
	firmware gives it a static array for its one rate (5 s at 36,621 Hz,
	366 KB), and the Rack module a std::vector that it sizes again on each
	sample-rate change. The wasm has no heap, so here the buffer is a static
	array sized for 5 s at 192 kHz (960,016 samples, 1.9 MB), and wm_init()
	gives the core only the part that the page's rate needs. The root
	Makefile gives this wasm file 2 MB of memory (WASM_MEMORY_mod2-delay)
	for it; the default is 1 MB.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the third knob is Mix; no tap tempo; the button acts when it
	goes down; the LED does not blink the colour's number; the knobs are not
	smoothed). The web module adds these:

	- A web module has no "connected" state for a jack. The Rack module
	  stops following IN1 at once when its cable is pulled out. The web
	  module uses only the firmware's rule: the time follows IN1 while the
	  last rising edge is less than four clock periods old (and less than
	  5 s old), then goes back to the knob. With the bench clock at 2 Hz,
	  that is 2 s after the last edge. The first edge only starts the
	  measurement, so the time follows the clock from the second edge.
	- The colour is also a setting. In the Rack module the colour is button
	  state only, and the panel does not show it. Here the button and the
	  setting change the same core.mode.
	- The colour does not persist. A web module has no saved state, so every
	  page load starts at Clean. The Rack module keeps the colour in the
	  patch.
	- The web module shows the labeled panel only.
	- wm_reset() also clears the triggers, the clock measurement and the LED.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The colour button acts on the first sample
	  of a block.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	CC0 1.0 Universal for the engine: the Delay firmware is a maddie synths
	original by Madelyn Yeary, dedicated to the public domain. The notice
	lives at firmwares/hagiwo-mod2/mod2-delay/LICENSE.md. The wasm file built
	from this glue contains the engine, so the page shows that credit and
	license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { TIME_CONTROL, FEEDBACK_CONTROL, MIX_CONTROL, MODE_CONTROL, CONTROLS_LEN };
enum InputId { CLOCK_INPUT, HOLD_INPUT, AUDIO_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { TIME_LIGHT, LIGHTS_LEN };
enum SettingId { MODE_SETTING, SETTINGS_LEN };

// The Rack module's MAX_DELAY_SEC and CLOCK_PERIODS.
constexpr float MAX_DELAY_SEC = 5.f;
constexpr float CLOCK_PERIODS = 4.f;

// The delay memory must be static: the wasm stack is 64 KB and it has no
// heap. Sized as the Rack module's updateArena() sizes it, for the highest
// rate a browser is likely to run.
constexpr float MAX_SAMPLE_RATE = 192000.f;
constexpr uint32_t ARENA_MAX = (uint32_t)(MAX_DELAY_SEC * MAX_SAMPLE_RATE) + 16;
int16_t arena[ARENA_MAX];
uint32_t arenaLen = (uint32_t)(MAX_DELAY_SEC * 48000.f) + 16;

sc::DelayFxCore core;
sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
wm::SchmittTrigger clockTrigger;
wm::BooleanTrigger modeButton;
// Samples since the last IN1 edge, counted as the Rack module counts them.
// It starts at, and stops at, MAX_DELAY_SEC, so the first edge is not a
// period.
uint32_t clockSamples = UINT32_MAX;
uint32_t clockLimit = (uint32_t)(MAX_DELAY_SEC * 48000.f);
float clockPeriod = 0.f;  // measured IN1 period (0 = none yet)
float blinkTimer = 0.f;

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 0.4f, 0.5f, 0.f};
float controls[CONTROLS_LEN] = {0.5f, 0.4f, 0.5f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float sampleRate) {
	const float fs = sampleRate > 0.f ? sampleRate : 48000.f;
	dt = 1.f / fs;
	clockLimit = (uint32_t)(MAX_DELAY_SEC * fs);
	// The Rack module's updateArena(): the time is set in seconds, so the
	// buffer length follows the rate.
	const uint32_t n = (uint32_t)(MAX_DELAY_SEC * fs) + 16;
	arenaLen = n < ARENA_MAX ? n : ARENA_MAX;
	wm_reset();
}

void wm_reset() {
	// The Rack module's onReset(). init() also binds the buffer, so the core
	// is ready even if the page resets it before wm_init().
	inputDc.reset();
	core.init(arena, arenaLen);
	core.mode = sc::DELAYFX_CLEAN;

	clockTrigger.reset();
	modeButton.reset();
	clockSamples = UINT32_MAX;
	clockPeriod = 0.f;
	blinkTimer = 0.f;
	lights[TIME_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

// The colour setting and the button share core.mode, as the Rack module's
// dataFromJson() and its button do.
void wm_set_setting(int i, int v) {
	if (i == MODE_SETTING && v >= 0 && v < sc::DELAYFX_MODE_COUNT) core.mode = (uint8_t) v;
}

int wm_get_setting(int i) {
	if (i == MODE_SETTING) return core.mode;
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

	// Colour button: controls are constant across a block, so the edge test
	// runs once per block.
	if (modeButton.process(controls[MODE_CONTROL] > 0.5f))
		core.mode = (core.mode + 1) % sc::DELAYFX_MODE_COUNT;

	const float timeKnob = controls[TIME_CONTROL];
	core.feedback = sc::delayFxFeedback(controls[FEEDBACK_CONTROL]);
	core.wet = controls[MIX_CONTROL];

	for (int s = 0; s < n; s++) {
		// IN1 = clock sync, with the firmware's rule (see the header
		// comment). Same thresholds as the Rack module's SchmittTrigger. An
		// edge more than MAX_DELAY_SEC after the last one keeps the old
		// period, as in the firmware.
		if (clockSamples < clockLimit) clockSamples++;
		if (clockTrigger.process(inputs[CLOCK_INPUT][s], 0.1f, 1.f)) {
			if (clockSamples < clockLimit) clockPeriod = clockSamples * dt;
			clockSamples = 0;
		}
		const bool clocked = clockPeriod > 0.f && clockSamples < clockLimit &&
		                     clockSamples * dt < CLOCK_PERIODS * clockPeriod;

		if (clocked)
			core.timeSec = wm::clamp(clockPeriod * sc::delayFxClockRatio(timeKnob), 0.010f, MAX_DELAY_SEC);
		else
			core.timeSec = sc::delayFxTimeSec(timeKnob, MAX_DELAY_SEC);

		core.hold = inputs[HOLD_INPUT][s] > 1.f;

		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT][s] / 5.f, dt);
		const float out = core.process(in, dt);
		outputs[AUDIO_OUTPUT][s] = wm::clamp(out, -1.f, 1.f) * 5.f;

		// LED blinks at the delay time, as on hardware.
		blinkTimer += dt;
		if (blinkTimer >= core.timeSec) blinkTimer = 0.f;
	}

	lights[TIME_LIGHT] = blinkTimer < 0.05f ? 1.f : 0.f;
}
