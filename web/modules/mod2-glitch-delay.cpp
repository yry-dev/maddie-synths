#include "web_module.h"
#include <GlitchDelayCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Glitch Delay web module: a delay of 20 ms to 4 s whose read head
	misbehaves on purpose. The delay is cut into chunks one delay time long,
	and at each chunk boundary a roll against the Chaos knob picks a plain
	repeat, a skip, a reversed chunk, a stutter or a tape-cut splice.

	This glue file mirrors rack-plugins/src/mod2-glitch-delay.cpp. The delay
	line, the event scheduler, the read heads and the feedback loop live in
	sc::GlitchDelayCore; this file owns only the web module's I/O and the delay
	memory. When the Rack module's process() changes, change this file to
	match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  TIME_CONTROL     -> Delay time and chunk length: 20 ms at 0
		                               to 4 s at 1 (exponential). With a clock
		                               on IN1 it picks a ratio of the clock
		                               period: 1/4, 1/3, 1/2, 2/3, 3/4, 1,
		                               1.5 or 2.
		control 1  CHAOS_CONTROL    -> Chaos: the chance that a chunk glitches
		                               (0.9 * chaos with the deterministic
		                               loop off) and how far a skip jumps.
		                               At 0 it is a plain delay.
		control 2  MIX_CONTROL      -> Wet/dry mix
		control 3  PALETTE_CONTROL  -> Glitch palette, a momentary button:
		                               Skips, Reverse, Stutter, All
		setting 0  Palette          -> The same palette. The button changes
		                               it, so the page reads it back, and the
		                               reader can also pick one from the list.
		setting 1  Feedback         -> Feedback, 0 to 100 % in steps of 10 %
		                               (a loop gain of 0 to 0.98). The Rack
		                               module's menu slider.
		setting 2  Deterministic    -> Off or On. On, the glitch pattern
		                               repeats every 16 chunks. The Rack
		                               module's menu toggle.
		input 0    CLOCK_INPUT      -> Clock: the time knob picks a ratio of
		                               its period for the chunk length
		input 1    FORCE_INPUT      -> Force-glitch gate: above 1 V, every
		                               chunk boundary is a glitch
		input 2    AUDIO_INPUT      -> audio in, +/-5 V (the CV jack)
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    GLITCH_LIGHT     -> Flashes for 50 ms on each glitch

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Delay memory: the core reads and writes a caller-owned int16 buffer. The
	firmware gives it a static array for its one rate, and the Rack module a
	std::vector that it sizes again on each sample-rate change. The wasm has
	no heap, so here the buffer is a static array sized for 4 s at 192 kHz
	(1.5 MB; the root Makefile gives this wasm 2 MB of memory), and wm_init()
	gives the core only the part that the page's rate needs.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the third knob is Mix; feedback has no knob; there is no tap
	tempo; the button acts when it goes down; the LED does not blink the
	palette's number). The web module adds these:

	- A web module has no "connected" state for a jack. The Rack module
	  follows the IN1 clock while a cable is in the jack. The web module
	  uses the firmware's rule: the clock sets the chunk length while its
	  last rising edge is less than four periods old, and then the time
	  knob takes over again, and at most 4 s after the last edge. Four
	  periods of the bench clock (2 Hz at 120 BPM) are 2 s. As in the
	  firmware, two edges further apart than 4 s are not a clock, and the
	  first edge only starts the measurement. As in the Rack module, a
	  clock that comes back takes over again at its second edge; the
	  firmware takes the pause as a period at the first edge, if the pause
	  is under 4 s.
	- The web module counts a period from edge to edge, as the Rack module
	  does; the firmware's interrupt does not count the sample of the edge,
	  so its periods are one sample (27 µs at 36,621 Hz) shorter. After a
	  pause of 4 s or more, the next edge only starts a new count; the
	  firmware's old period leads again.
	- The palette is also a setting. In the Rack module the palette is
	  button state only, and the panel does not show it. Here the button and
	  the setting change the same core.palette, so the page shows the active
	  palette and the reader can pick one directly.
	- Feedback is a setting with eleven steps. In the Rack module it is a
	  continuous slider in the context menu (on the hardware, BUTTON +
	  POT2). A web module setting is an integer choice, so the feedback
	  moves in steps of 10 %. The default, 40 %, is the Rack default.
	- The palette, the feedback and the deterministic loop do not persist. A
	  web module has no saved state, so every page load starts at All, 40 %
	  and On. The Rack module keeps them in the patch.
	- The web module shows the labeled panel only.
	- wm_reset() also clears the triggers, the clock measurement and the
	  LED, and sets the feedback back to 40 %. It reseeds the glitch
	  generator, as the core's reset() does in the Rack module, so the same
	  input gives the same glitches after each reset.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The palette button acts on the first
	  sample of a block.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	CC0 1.0 Universal for the engine: the Glitch Delay firmware is a maddie
	synths original by Madelyn Yeary, dedicated to the public domain. The
	notice lives at firmwares/hagiwo-mod2/mod2-glitch-delay/LICENSE.md. The
	wasm file built from this glue contains the engine, so the page shows
	that credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { TIME_CONTROL, CHAOS_CONTROL, MIX_CONTROL, PALETTE_CONTROL, CONTROLS_LEN };
enum SettingId { PALETTE_SETTING, FEEDBACK_SETTING, DETERMINISTIC_SETTING, SETTINGS_LEN };
enum InputId { CLOCK_INPUT, FORCE_INPUT, AUDIO_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { GLITCH_LIGHT, LIGHTS_LEN };

// The Rack module's MAX_DELAY_SEC (the firmware's arena-limited maximum).
constexpr float MAX_DELAY_SEC = 4.f;

// The feedback setting's steps: 0 .. FEEDBACK_STEPS, each 1 / FEEDBACK_STEPS
// of the Rack module's FEEDBACK_PARAM.
constexpr int FEEDBACK_STEPS = 10;
constexpr int FEEDBACK_DEFAULT_STEP = 4;  // 0.4, the Rack module's FEEDBACK_PARAM default

// The delay memory must be static: the wasm stack is 64 KB and it has no
// heap. Sized as the Rack module's updateArena() sizes it, for the highest
// rate a browser is likely to run.
constexpr float MAX_SAMPLE_RATE = 192000.f;
constexpr uint32_t ARENA_MAX = (uint32_t)(MAX_DELAY_SEC * MAX_SAMPLE_RATE) + 16;
int16_t arena[ARENA_MAX];
uint32_t arenaLen = (uint32_t)(MAX_DELAY_SEC * 48000.f) + 16;

sc::GlitchDelayCore core;
sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
wm::SchmittTrigger clockTrigger;
wm::BooleanTrigger paletteButton;
int feedbackStep = FEEDBACK_DEFAULT_STEP;

// IN1 clock, the firmware's rule (see the header comment), measured in
// whole samples as the Rack module measures it (see sc::ClockFollower).
// Two edges further apart than MAX_DELAY_SEC are not a clock; clockLimit
// is that time at the page's rate. The old count, a float sum of dt, did
// not count the sample of the edge, so each period was one sample shorter
// than the Rack module's.
sc::ClockFollower clock;
uint32_t clockLimit = (uint32_t)(MAX_DELAY_SEC * 48000.f);

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.4f, 0.4f, 0.5f, 0.f};
float controls[CONTROLS_LEN] = {0.4f, 0.4f, 0.5f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float sampleRate) {
	const float fs = sampleRate > 0.f ? sampleRate : 48000.f;
	dt = 1.f / fs;
	clockLimit = (uint32_t)(MAX_DELAY_SEC * fs);
	// The Rack module's updateArena(): 4 s at the page's rate.
	const uint32_t n = (uint32_t)(MAX_DELAY_SEC * fs) + 16;
	arenaLen = n < ARENA_MAX ? n : ARENA_MAX;
	wm_reset();
}

void wm_reset() {
	// The Rack module's onReset(), and its FEEDBACK_PARAM default. init()
	// also binds the buffer, so the core is ready even if the page resets
	// it before wm_init(). It reseeds the glitch generator.
	inputDc.reset();
	core.init(arena, arenaLen);
	core.palette = sc::GLITCH_ALL;
	core.deterministic = true;
	feedbackStep = FEEDBACK_DEFAULT_STEP;

	clockTrigger.reset();
	paletteButton.reset();
	clock.reset();
	lights[GLITCH_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

// The palette setting and the button share core.palette, as the Rack
// module's dataFromJson() and its button do. The deterministic setting is
// the Rack module's menu toggle on core.deterministic.
void wm_set_setting(int i, int v) {
	if (i == PALETTE_SETTING && v >= 0 && v < sc::GLITCH_PALETTE_COUNT) core.palette = (uint8_t) v;
	if (i == FEEDBACK_SETTING && v >= 0 && v <= FEEDBACK_STEPS) feedbackStep = v;
	if (i == DETERMINISTIC_SETTING && (v == 0 || v == 1)) core.deterministic = v == 1;
}

int wm_get_setting(int i) {
	if (i == PALETTE_SETTING) return core.palette;
	if (i == FEEDBACK_SETTING) return feedbackStep;
	if (i == DETERMINISTIC_SETTING) return core.deterministic ? 1 : 0;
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

	// Palette button: controls are constant across a block, so the edge test
	// runs once per block.
	if (paletteButton.process(controls[PALETTE_CONTROL] > 0.5f))
		core.palette = (core.palette + 1) % sc::GLITCH_PALETTE_COUNT;

	const float timeKnob = controls[TIME_CONTROL];
	core.chaos = sc::glitchDelayChaos(controls[CHAOS_CONTROL]);
	core.feedback = sc::glitchDelayFeedback((float) feedbackStep / (float) FEEDBACK_STEPS);
	core.wet = controls[MIX_CONTROL];

	for (int s = 0; s < n; s++) {
		// IN1: clock. Same thresholds as the Rack module's SchmittTrigger.
		// See the header comment for the rule that replaces the Rack
		// module's isConnected().
		const bool edge = clockTrigger.process(inputs[CLOCK_INPUT][s], 0.1f, 1.f);
		if (clock.process(edge, clockLimit))
			core.timeSec =
				wm::clamp(clock.period * dt * sc::glitchDelayClockRatio(timeKnob), 0.020f, MAX_DELAY_SEC);
		else
			core.timeSec = sc::glitchDelayTimeSec(timeKnob, MAX_DELAY_SEC);

		// IN2 force-glitch gate: above 1 V, as in the Rack module.
		core.force = inputs[FORCE_INPUT][s] > 1.f;

		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT][s] / 5.f, dt);
		const float out = core.process(in, dt);
		outputs[AUDIO_OUTPUT][s] = wm::clamp(out, -1.f, 1.f) * 5.f;
	}

	// The LED flashes on each glitch event, as on the hardware.
	lights[GLITCH_LIGHT] = core.ledLevel();
}
