#include "web_module.h"
#include <TapeEchoCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Tape Echo web module: a worn-tape delay for the audio on the CV jack. Time
	changes glide with a tape-speed pitch bend, the age knob wears the tape,
	and a gate on IN2 stops the tape.

	This glue file mirrors rack-plugins/src/mod2-tape-echo.cpp. The tape
	transport, the wow and flutter, the dropouts and the feedback path live in
	sc::TapeEchoCore; this file owns only the web module's I/O and the tape
	memory. When the Rack module's process() changes, change this file to
	match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  TIME_CONTROL     -> Delay time: 30 ms at 0 to 2 s at 1
		                               (exponential). A change glides with a
		                               tape-speed pitch bend.
		control 1  AGE_CONTROL      -> Tape age: wow and flutter, saturation,
		                               high-frequency loss, and dropouts above
		                               half way
		control 2  MIX_CONTROL      -> Wet/dry mix
		control 3  FEEDBACK_CONTROL -> Feedback: the loop gain for a quiet
		                               repeat, 0 to 1.1 at any age. The
		                               repeats sustain above 1 (see
		                               sc::tapeEchoSatGain).
		control 4  TAP_CONTROL      -> Tap tempo, a momentary button: two taps
		                               30 ms to 2 s apart set the time
		input 0    TAP_INPUT        -> Clock: each period sets the time
		input 1    SPLICE_INPUT     -> Splice gate: above 1 V the tape stops;
		                               on release it lurches back
		input 2    AUDIO_INPUT      -> audio in, +/-5 V (the CV jack)
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    TAPE_LIGHT       -> Tape health: steady on new tape,
		                               flickers with flutter and dropouts

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	There are no settings: the Rack module has no right-click menu items
	besides the panel style.

	The Rack module draws Feedback as a Trimpot beside the button; the page
	draws a full-size knob there. The page has no small knob.

	Tape memory: the core reads and writes a caller-owned int16 buffer of
	3 s (2 s of delay and 1 s that a tape stop uses up). The firmware gives
	it a static array for its one rate, and the Rack module a std::vector
	that it sizes again on each sample-rate change. The wasm has no heap, so
	here the buffer is a static array sized for 192 kHz (576,016 samples,
	1.15 MB), and wm_init() gives the core only the part that the page's
	rate needs. The root Makefile gives this wasm 2 MB of memory for it.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the third knob is Mix; Feedback has its own knob; every button
	press is a tap). The web module adds these:

	- A web module has no "connected" state for a jack. The Rack module
	  follows the clock while a cable is in IN1. In the web module the clock
	  is present while the last tick is less than four clock periods old and
	  less than 3 s old, the firmware's test. Without it, the time would stay
	  at the clock period after the reader turns the clock source off.
	- When the clock is lost, the web module forgets the period. The firmware
	  keeps it, so its first tick after a pause shorter than 3 s measures the
	  pause as a period. The Rack module never loses the clock while the
	  cable is in.
	- The first clock tick only starts the timer, as in the firmware and the
	  Rack module.
	- The web module shows the labeled panel only.
	- wm_reset() also clears the triggers, the tap and the LED.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The Tap button acts on the first sample of
	  a block, so a tap interval is a whole number of blocks. The core
	  smooths the age and the mix, and the tape glides to a new time, so a
	  block step does not click.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	CC0 1.0 Universal for the engine: the Tape Echo firmware is a maddie
	synths original by Madelyn Yeary, dedicated to the public domain. The
	notice lives at firmwares/hagiwo-mod2/mod2-tape-echo/LICENSE.md. The wasm
	file built from this glue contains the engine, so the page shows that
	credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { TIME_CONTROL, AGE_CONTROL, MIX_CONTROL, FEEDBACK_CONTROL, TAP_CONTROL, CONTROLS_LEN };
enum InputId { TAP_INPUT, SPLICE_INPUT, AUDIO_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { TAPE_LIGHT, LIGHTS_LEN };

// Same limits as the Rack module and the firmware.
constexpr float MAX_DELAY_SEC = 2.f;
constexpr float TAPE_SEC = 3.f;  // max delay + tape-stop headroom
// The clock is gone when the last tick is this many periods old (firmware).
constexpr float CLOCK_LOST_PERIODS = 4.f;

// The tape memory must be static: the wasm stack is 64 KB and it has no
// heap. Sized as the Rack module's updateArena() sizes it, for the highest
// rate a browser is likely to run.
constexpr float MAX_SAMPLE_RATE = 192000.f;
constexpr uint32_t ARENA_MAX = (uint32_t)(TAPE_SEC * MAX_SAMPLE_RATE) + 16;
int16_t arena[ARENA_MAX];
uint32_t arenaLen = (uint32_t)(TAPE_SEC * 48000.f) + 16;

sc::TapeEchoCore core;
sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
wm::SchmittTrigger clockTrigger;
wm::BooleanTrigger tapButton;

// Samples since the last IN1 edge and since the last button tap, counted
// in whole samples as the firmware and the Rack module count them. A float
// timer that adds dt on each sample was 96 samples (2 ms) off for a 2 s
// clock at 48 kHz. UINT32_MAX means "no edge yet".
uint32_t clockSamples = UINT32_MAX;
uint32_t clockLimit = (uint32_t)(TAPE_SEC * 48000.f);  // 3 s: longest period
float clockPeriod = 0.f;   // measured IN1 period (0 = no clock)
uint32_t tapSamples = UINT32_MAX;
float tapTimeSec = 0.f;    // 0 = no tap override active
float lastTimeKnob = -1.f; // moving the knob reclaims it from the tap

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 0.3f, 0.5f, 0.45f, 0.f};
float controls[CONTROLS_LEN] = {0.5f, 0.3f, 0.5f, 0.45f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float sampleRate) {
	const float fs = sampleRate > 0.f ? sampleRate : 48000.f;
	dt = 1.f / fs;
	// The Rack module's updateArena(): the times are set in seconds, so the
	// buffer length follows the rate.
	const uint32_t n = (uint32_t)(TAPE_SEC * fs) + 16;
	arenaLen = n < ARENA_MAX ? n : ARENA_MAX;
	clockLimit = (uint32_t)(TAPE_SEC * fs);
	wm_reset();
}

void wm_reset() {
	// The Rack module's onReset(). init() also binds the buffer, so the core
	// is ready even if the page resets it before wm_init().
	inputDc.reset();
	core.init(arena, arenaLen);
	tapTimeSec = 0.f;
	clockPeriod = 0.f;

	clockTrigger.reset();
	tapButton.reset();
	clockSamples = UINT32_MAX;
	tapSamples = UINT32_MAX;
	lastTimeKnob = -1.f;
	lights[TAPE_LIGHT] = 0.f;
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
	// The core has no buffer until wm_init() or wm_reset() binds one.
	if (!core.line.buf) return;

	// Button tap tempo: the interval between the last two presses. Controls
	// are constant across a block, so the edge test runs once per block.
	if (tapButton.process(controls[TAP_CONTROL] > 0.5f)) {
		const float interval = (float) tapSamples * dt;
		if (tapSamples < UINT32_MAX && interval >= 0.030f && interval <= MAX_DELAY_SEC) tapTimeSec = interval;
		tapSamples = 0;
	}
	tapSamples = tapSamples < UINT32_MAX - (uint32_t) n ? tapSamples + (uint32_t) n : UINT32_MAX;

	// Moving the time knob reclaims it from any tap override.
	const float timeKnob = controls[TIME_CONTROL];
	if (lastTimeKnob < 0.f) lastTimeKnob = timeKnob;
	if (fabsf(timeKnob - lastTimeKnob) > 0.01f) {
		tapTimeSec = 0.f;
		lastTimeKnob = timeKnob;
	}

	core.age = controls[AGE_CONTROL];
	core.feedback = sc::tapeEchoFeedback(controls[FEEDBACK_CONTROL]);
	core.wet = controls[MIX_CONTROL];

	for (int s = 0; s < n; s++) {
		// IN1: measure the clock period. See the header comment for the
		// rules that replace the Rack module's isConnected(). Same
		// thresholds as the Rack module's SchmittTrigger.
		const bool tick = clockTrigger.process(inputs[TAP_INPUT][s], 0.1f, 1.f);
		if (clockSamples < UINT32_MAX) {
			clockSamples++;
			if (tick) {
				if (clockSamples < clockLimit) clockPeriod = (float) clockSamples * dt;
				clockSamples = 0;
			} else if (clockSamples >= clockLimit ||
			           (clockPeriod > 0.f && (float) clockSamples * dt >= clockPeriod * CLOCK_LOST_PERIODS)) {
				clockSamples = UINT32_MAX;
				clockPeriod = 0.f;
			}
		} else if (tick) {
			clockSamples = 0;
		}

		if (clockPeriod > 0.f)
			core.timeSec = wm::clamp(clockPeriod, 0.030f, MAX_DELAY_SEC);
		else if (tapTimeSec > 0.f)
			core.timeSec = tapTimeSec;
		else
			core.timeSec = sc::tapeEchoTimeSec(timeKnob, MAX_DELAY_SEC);

		core.splice = inputs[SPLICE_INPUT][s] > 1.f;

		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT][s] / 5.f, dt);
		const float out = core.process(in, dt);
		outputs[AUDIO_OUTPUT][s] = wm::clamp(out, -1.f, 1.f) * 5.f;
	}

	// The LED shows the core's tape-health flicker, as on the hardware.
	lights[TAPE_LIGHT] = core.led;
}
