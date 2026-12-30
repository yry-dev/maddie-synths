#include "web_module.h"
#include <ReverseDelayCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Reverse Delay web module: plays the audio on the CV jack back in reversed
	chunks of 100 ms to 2 s, with feedback that reverses each repeat again.
	The button picks Reverse, Alternating (forward and reversed chunks in
	turn) or Octave-up (reversed at double speed).

	This glue file mirrors rack-plugins/src/mod2-reverse-delay.cpp. The grains,
	the delay line, the feedback loop and the smoothers live in
	sc::ReverseDelayCore; this file owns only the web module's I/O and the
	delay memory. When the Rack module's process() changes, change this file
	to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  TIME_CONTROL     -> Chunk time: 100 ms at 0 to 2 s at 1
		                               (exponential). With a clock on IN1,
		                               a ratio of the clock period instead:
		                               1/4, 1/3, 1/2, 2/3, 3/4, 1, 3/2, 2
		control 1  FEEDBACK_CONTROL -> Feedback, 0 to 95 %
		control 2  MIX_CONTROL      -> Wet/dry mix
		control 3  MODE_CONTROL     -> Mode, a momentary button: Reverse,
		                               Alternating, Octave-up
		setting 0  Mode             -> The same mode. The button changes it,
		                               so the page reads it back, and the
		                               reader can also pick a mode from the
		                               list.
		setting 1  Swell            -> The shape of the blend between
		                               overlapping chunks, 0 to 100 % in
		                               steps of 5 %. The Rack module's
		                               menu slider.
		input 0    CLOCK_INPUT      -> Clock: the chunk time follows the
		                               period between rising edges
		input 1    FLIP_INPUT       -> Direction-flip gate: above 1 V, new
		                               grains play forward (a plain delay)
		input 2    AUDIO_INPUT      -> audio in, +/-5 V (the CV jack)
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    SWEEP_LIGHT      -> Ramps up across each reverse sweep

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Delay memory: the core reads and writes a caller-owned int16 buffer. The
	firmware gives it a static array for its one rate, and the Rack module a
	std::vector that it sizes again on each sample-rate change. The wasm has
	no heap, so here the buffer is a static array sized for 192 kHz (768,016
	samples, 1.5 MB: twice the longest chunk, because a reversed grain reads
	up to two chunks behind the write head), and wm_init() gives the core
	only the part that the page's rate needs. The root Makefile gives this
	wasm 2 MB of memory (WASM_MEMORY_mod2-reverse-delay).

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the third knob is Mix; the swell is not on a shift layer; there
	is no tap tempo; the button acts when it goes down; the LED does not blink
	the mode's number). The web module adds these:

	- A web module has no "connected" state for a jack. The Rack module
	  also lets the clock go when its cable is pulled out. The web module
	  uses only the firmware's rule: two rising edges less than 2 s apart
	  give a period, and the chunk follows the clock while the last edge is
	  younger than 4 periods and younger than 2 s. Then the time knob sets
	  the chunk again. The bench clock at 120 BPM (2 Hz, a 0.5 s period)
	  stays inside this window. A clock slower than one edge in 2 s does
	  nothing. After a clock stops and starts again, it takes over at its
	  second edge, as in the Rack module; the firmware takes the pause as a
	  period at the first edge, if the pause is under 2 s.
	- The web module counts a period from edge to edge, as the Rack module
	  does; the firmware's interrupt does not count the sample of the edge,
	  so its periods are one sample (27 µs at 36,621 Hz) shorter. After a
	  pause of 2 s or more, the next edge only starts a new count; the
	  firmware's old period leads again.
	- The mode is also a setting. In the Rack module the mode is button
	  state only, and the panel does not show it. Here the button and the
	  setting change the same core.mode, so the page shows the active mode
	  and the reader can pick one directly.
	- Swell is a setting with 21 steps. In the Rack module it is a
	  continuous slider in the context menu (on the hardware, BUTTON +
	  POT2). A web module setting is an integer choice, so the swell moves
	  in steps of 5 %. The default, 35 %, is the Rack default.
	- The mode and the swell do not persist. A web module has no saved
	  state, so every page load starts at Reverse and 35 %. The Rack module
	  keeps both in the patch.
	- The web module shows the labeled panel only.
	- wm_reset() also clears the triggers, the clock timer and the LED.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The Mode button acts on the first sample
	  of a block. The core smooths the chunk time, the feedback, the mix and
	  the swell, so a block step does not click.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	CC0 1.0 Universal for the engine: the Reverse Delay firmware is a maddie
	synths original by Madelyn Yeary, dedicated to the public domain. The
	notice lives at firmwares/hagiwo-mod2/mod2-reverse-delay/LICENSE.md. The
	wasm file built from this glue contains the engine, so the page shows
	that credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { TIME_CONTROL, FEEDBACK_CONTROL, MIX_CONTROL, MODE_CONTROL, CONTROLS_LEN };
enum SettingId { MODE_SETTING, SWELL_SETTING, SETTINGS_LEN };
enum InputId { CLOCK_INPUT, FLIP_INPUT, AUDIO_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { SWEEP_LIGHT, LIGHTS_LEN };

// The swell setting's steps: 0 .. SWELL_STEPS, each 1 / SWELL_STEPS.
constexpr int SWELL_STEPS = 20;
constexpr int SWELL_DEFAULT_STEP = 7;  // 0.35, the Rack module's swell default

// The delay memory must be static: the wasm stack is 64 KB and it has no
// heap. Sized as the Rack module's updateArena() sizes it, for the highest
// rate a browser is likely to run.
constexpr float MAX_SAMPLE_RATE = 192000.f;
constexpr uint32_t arenaSamples(float fs) {
	return (uint32_t)(2.f * sc::kReverseMaxChunkSec * fs) + 16;
}
constexpr uint32_t ARENA_MAX = arenaSamples(MAX_SAMPLE_RATE);
int16_t arena[ARENA_MAX];
uint32_t arenaLen = arenaSamples(48000.f);

sc::ReverseDelayCore core;
sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
wm::SchmittTrigger clockTrigger;
wm::BooleanTrigger modeButton;
int swellStep = SWELL_DEFAULT_STEP;

// The firmware's clock rule (see the header comment and sc::ClockFollower).
// Two edges count as a period when they are less than CLOCK_MAX_SECONDS
// apart; the clock stays in charge while its last edge is younger than 4
// periods and younger than CLOCK_MAX_SECONDS. The clock counts whole
// samples, as the firmware does: a float sum of dt drifts (2 ms on a 1.99 s
// period at 48 kHz).
constexpr float CLOCK_MAX_SECONDS = sc::kReverseMaxChunkSec;
// CLOCK_MAX_SECONDS in samples at the page's rate (set by wm_init()).
uint32_t clockLimit = (uint32_t)(CLOCK_MAX_SECONDS * 48000.f);
sc::ClockFollower clock;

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
	clockLimit = (uint32_t)(CLOCK_MAX_SECONDS * fs);
	// The Rack module's updateArena(): the chunk time is set in seconds, so
	// the buffer length follows the rate.
	const uint32_t n = arenaSamples(fs);
	arenaLen = n < ARENA_MAX ? n : ARENA_MAX;
	wm_reset();
}

void wm_reset() {
	// The Rack module's onReset(). init() also binds the buffer, so the core
	// is ready even if the page resets it before wm_init().
	inputDc.reset();
	core.init(arena, arenaLen);
	core.mode = sc::REVDLY_REVERSE;
	swellStep = SWELL_DEFAULT_STEP;

	clockTrigger.reset();
	modeButton.reset();
	clock.reset();
	lights[SWEEP_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

// The mode setting and the button share core.mode, as the Rack module's
// dataFromJson() and its button do.
void wm_set_setting(int i, int v) {
	if (i == MODE_SETTING && v >= 0 && v < sc::REVDLY_MODE_COUNT) core.mode = (uint8_t) v;
	if (i == SWELL_SETTING && v >= 0 && v <= SWELL_STEPS) swellStep = v;
}

int wm_get_setting(int i) {
	if (i == MODE_SETTING) return core.mode;
	if (i == SWELL_SETTING) return swellStep;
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

	// Mode button: controls are constant across a block, so the edge test
	// runs once per block.
	if (modeButton.process(controls[MODE_CONTROL] > 0.5f))
		core.mode = (core.mode + 1) % sc::REVDLY_MODE_COUNT;

	// Same pot mappings as the firmware. The knob's two meanings are worked
	// out once per block; the clock picks one sample by sample.
	const float timeKnob = controls[TIME_CONTROL];
	const float knobChunk = sc::reverseChunkSec(timeKnob);
	const float clockRatio = sc::reverseClockRatio(timeKnob);
	core.feedback = sc::reverseFeedback(controls[FEEDBACK_CONTROL]);
	core.wet = controls[MIX_CONTROL];
	core.swell = (float) swellStep / (float) SWELL_STEPS;

	for (int s = 0; s < n; s++) {
		// IN1: clock. Same thresholds as the Rack module's SchmittTrigger.
		// See the header comment for the rule that replaces the Rack
		// module's isConnected().
		const bool edge = clockTrigger.process(inputs[CLOCK_INPUT][s], 0.1f, 1.f);
		if (clock.process(edge, clockLimit))
			core.chunkSec = wm::clamp((float) clock.period * dt * clockRatio, sc::kReverseMinChunkSec,
			                          sc::kReverseMaxChunkSec);
		else
			core.chunkSec = knobChunk;

		core.flip = inputs[FLIP_INPUT][s] > 1.f;

		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT][s] / 5.f, dt);
		const float out = core.process(in, dt);
		outputs[AUDIO_OUTPUT][s] = wm::clamp(out, -1.f, 1.f) * 5.f;
	}

	// The LED ramps up across each reverse sweep, as on the hardware.
	lights[SWEEP_LIGHT] = core.ledLevel();
}
