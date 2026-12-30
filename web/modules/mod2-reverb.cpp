#include "web_module.h"
#include <ReverbCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Reverb web module: a hall and plate algorithmic reverb for the audio on
	the CV jack, with a freeze gate.

	This glue file mirrors rack-plugins/src/mod2-reverb.cpp. The pre-delay,
	the diffusers, the tank, the damping and the smoothers live in
	sc::ReverbCore; this file owns only the web module's I/O and the delay
	memory. When the Rack module's process() changes, change this file to
	match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  SIZE_CONTROL     -> Size: scales the tank delays to 35 %
		                               .. 100 %, and the Hall pre-delay
		                               (28 .. 80 ms)
		control 1  DECAY_CONTROL    -> Decay: the tank gain, 0.30 .. 0.98
		control 2  MIX_CONTROL      -> Wet/dry mix
		control 3  MODE_CONTROL     -> Mode, a momentary button: Hall, Plate
		setting 0  Mode             -> The same mode. The button changes it,
		                               so the page reads it back, and the
		                               reader can also pick a mode from the
		                               list.
		setting 1  Damping          -> Low-pass in the tank, 0 to 100 % in
		                               steps of 10 %. The Rack module's menu
		                               slider.
		input 0    FREEZE_INPUT     -> Freeze gate: above 1 V, the tail holds
		                               and the input no longer enters the
		                               tank
		input 1    AUDIO_INPUT      -> audio in, +/-5 V (the CV jack)
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    TAIL_LIGHT       -> Follows the level of the tail

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Delay memory: the core reads and writes one caller-owned int16 buffer and
	splits it into its 13 lines. The firmware gives it a static array for its
	one rate, and the Rack module a std::vector that it sizes again on each
	sample-rate change. The wasm has no heap, so here the buffer is a static
	array sized for 192 kHz (160,541 samples, 314 KB: the 0.836 s of all the
	lines), and wm_init() gives the core only the part that the page's rate
	needs. It fits in the default 1 MB of wasm memory.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the third knob is Mix; the button acts when it goes down; no
	long-press freeze latch; the LED does not pulse or blink the mode's
	number). The web module adds these:

	- The mode is also a setting. In the Rack module the mode is button
	  state only, and the panel does not show it. Here the button and the
	  setting change the same core.mode, so the page shows the active mode
	  and the reader can pick one directly.
	- Damping is a setting with eleven steps. In the Rack module it is a
	  continuous slider in the context menu (on the hardware, BUTTON + POT2).
	  A web module setting is an integer choice, so the damping moves in
	  steps of 10 %. The default, 50 %, is the Rack default.
	- The mode and the damping do not persist. A web module has no saved
	  state, so every page load starts at Hall and 50 %. The Rack module
	  keeps the mode in the patch.
	- The web module shows the labeled panel only.
	- wm_reset() also clears the button and the LED, and sets the damping
	  back to 50 %.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The Mode button acts on the first sample
	  of a block. The core smooths the size, the decay, the damping and the
	  mix, so a block step does not click.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	CC0 1.0 Universal for the engine: the Reverb firmware is a maddie synths
	original by Madelyn Yeary, dedicated to the public domain. The notice
	lives at firmwares/hagiwo-mod2/mod2-reverb/LICENSE.md. The wasm file
	built from this glue contains the engine, so the page shows that credit
	and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { SIZE_CONTROL, DECAY_CONTROL, MIX_CONTROL, MODE_CONTROL, CONTROLS_LEN };
enum SettingId { MODE_SETTING, DAMP_SETTING, SETTINGS_LEN };
enum InputId { FREEZE_INPUT, AUDIO_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { TAIL_LIGHT, LIGHTS_LEN };

// The damping setting's steps: 0 .. DAMP_STEPS, each 1 / DAMP_STEPS.
constexpr int DAMP_STEPS = 10;
constexpr int DAMP_DEFAULT_STEP = 5;  // 0.5, the Rack module's DAMP_PARAM default

// The delay memory must be static: the wasm stack is 64 KB and it has no
// heap. Sized as sc::reverbArenaSamples() is, for the highest rate a browser
// is likely to run.
constexpr float MAX_SAMPLE_RATE = 192000.f;
constexpr uint32_t ARENA_MAX = sc::reverbArenaSamples(MAX_SAMPLE_RATE);
int16_t arena[ARENA_MAX];
uint32_t arenaLen = sc::reverbArenaSamples(48000.f);

sc::ReverbCore core;
sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
wm::BooleanTrigger modeButton;
int dampStep = DAMP_DEFAULT_STEP;

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.6f, 0.6f, 0.4f, 0.f};
float controls[CONTROLS_LEN] = {0.6f, 0.6f, 0.4f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float sampleRate) {
	const float fs = sampleRate > 0.f ? sampleRate : 48000.f;
	dt = 1.f / fs;
	// The Rack module's updateArena(): the delays are set in seconds, so the
	// buffer length follows the rate.
	const uint32_t n = sc::reverbArenaSamples(fs);
	arenaLen = n < ARENA_MAX ? n : ARENA_MAX;
	wm_reset();
}

void wm_reset() {
	// The Rack module's onReset(), and its DAMP_PARAM default. init() also
	// binds the buffer, so the core is ready even if the page resets it
	// before wm_init().
	inputDc.reset();
	core.init(arena, arenaLen);
	core.mode = sc::REVERB_HALL;
	dampStep = DAMP_DEFAULT_STEP;

	modeButton.reset();
	lights[TAIL_LIGHT] = 0.f;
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
	if (i == MODE_SETTING && v >= 0 && v < sc::REVERB_MODE_COUNT) core.mode = (uint8_t) v;
	if (i == DAMP_SETTING && v >= 0 && v <= DAMP_STEPS) dampStep = v;
}

int wm_get_setting(int i) {
	if (i == MODE_SETTING) return core.mode;
	if (i == DAMP_SETTING) return dampStep;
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
	if (!core.line[0].buf) return;

	// Mode button: controls are constant across a block, so the edge test
	// runs once per block.
	if (modeButton.process(controls[MODE_CONTROL] > 0.5f))
		core.mode = (core.mode + 1) % sc::REVERB_MODE_COUNT;

	// Same pot mappings as the firmware.
	core.sizeScale = sc::reverbSizeScale(controls[SIZE_CONTROL]);
	core.decayGain = sc::reverbDecayGain(controls[DECAY_CONTROL]);
	core.damping = sc::reverbDampingAmount((float) dampStep / (float) DAMP_STEPS);
	core.wet = controls[MIX_CONTROL];

	for (int s = 0; s < n; s++) {
		// IN2 freeze gate: >1 V holds the tail and mutes the input to the tank.
		core.freeze = inputs[FREEZE_INPUT][s] > 1.f;

		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT][s] / 5.f, dt);
		const float out = core.process(in, dt);
		// The firmware clamps to the PWM's full scale, -1..1.
		outputs[AUDIO_OUTPUT][s] = wm::clamp(out, -1.f, 1.f) * 5.f;
	}

	// The LED follows the tail level, as on the hardware.
	lights[TAIL_LIGHT] = core.ledLevel();
}
