#include "web_module.h"
#include <ChorusCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Chorus web module: a Juno-style chorus (two taps in anti-phase) and a
	string-machine ensemble (three taps) for the audio on the CV jack.

	This glue file mirrors rack-plugins/src/mod2-chorus.cpp. The delay line,
	the LFOs and the wet high-pass live in sc::ChorusCore; this file owns
	only the web module's I/O and the delay memory. When the Rack module's
	process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  RATE_CONTROL     -> LFO rate: 0.1 Hz at 0 to 8 Hz at 1
		                               (exponential). Chorus II runs its LFO
		                               1.6 times faster; Ensemble adds a
		                               second LFO 10 times faster.
		control 1  DEPTH_CONTROL    -> Depth of the delay modulation
		control 2  MIX_CONTROL      -> Wet/dry mix
		control 3  MODE_CONTROL     -> Mode, a momentary button: Chorus I,
		                               Chorus II, Ensemble
		setting 0  Mode             -> The same mode. The button changes it, so
		                               the page reads it back, and the reader
		                               can also pick a mode from the list.
		input 0    BYPASS_INPUT     -> Bypass gate: above 1 V, the output is
		                               the dry input
		input 1    AUDIO_INPUT      -> audio in, +/-5 V (the CV jack)
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    LFO_LIGHT        -> Breathes with the LFO

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Delay memory: the core reads and writes a caller-owned int16 buffer. The
	firmware gives it a static array for its one rate, and the Rack module a
	std::vector that it sizes again on each sample-rate change. The wasm has
	no heap, so here the buffer is a static array sized for 192 kHz (7.7 KB),
	and wm_init() gives the core only the part that the page's rate needs.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the third knob is Mix; the button acts when it goes down; the
	LED does not blink the mode's number). The web module adds these:

	- The mode is also a setting. In the Rack module the mode is button state
	  only, and the panel does not show it. Here the button and the setting
	  change the same core.mode, so the page shows the active mode and the
	  reader can pick one directly.
	- The mode does not persist. A web module has no saved state, so every
	  page load starts in Chorus I. The Rack module keeps the mode in the
	  patch.
	- The web module shows the labeled panel only.
	- wm_reset() also clears the button trigger and the LED.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The mode button acts on the first sample
	  of a block. The core does not smooth the depth, so a depth step moves
	  the taps at once, as a knob step does in Rack.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	CC0 1.0 Universal for the engine: the Chorus firmware is a maddie synths
	original by Madelyn Yeary, dedicated to the public domain. The notice
	lives at firmwares/hagiwo-mod2/mod2-chorus/LICENSE.md. The wasm file
	built from this glue contains the engine, so the page shows that credit
	and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { RATE_CONTROL, DEPTH_CONTROL, MIX_CONTROL, MODE_CONTROL, CONTROLS_LEN };
enum InputId { BYPASS_INPUT, AUDIO_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { LFO_LIGHT, LIGHTS_LEN };
enum SettingId { MODE_SETTING, SETTINGS_LEN };

// The delay memory must be static: the wasm stack is 64 KB and it has no
// heap. Sized as sc::chorusArenaSamples() is, for the highest rate a browser
// is likely to run.
constexpr float MAX_SAMPLE_RATE = 192000.f;
constexpr uint32_t ARENA_MAX = (uint32_t)(sc::kChorusBufferSec * MAX_SAMPLE_RATE) + 16;
int16_t arena[ARENA_MAX];
uint32_t arenaLen = (uint32_t)(sc::kChorusBufferSec * 48000.f) + 16;

sc::ChorusCore core;
sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
wm::BooleanTrigger modeButton;

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.35f, 0.5f, 0.5f, 0.f};
float controls[CONTROLS_LEN] = {0.35f, 0.5f, 0.5f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float sampleRate) {
	const float fs = sampleRate > 0.f ? sampleRate : 48000.f;
	dt = 1.f / fs;
	// The Rack module's updateArena(): the taps are set in milliseconds, so
	// the buffer length follows the rate.
	const uint32_t n = sc::chorusArenaSamples(fs);
	arenaLen = n < ARENA_MAX ? n : ARENA_MAX;
	wm_reset();
}

void wm_reset() {
	// The Rack module's onReset(). init() also binds the buffer, so the core
	// is ready even if the page resets it before wm_init().
	inputDc.reset();
	core.init(arena, arenaLen);
	core.mode = sc::CHORUS_I;

	modeButton.reset();
	lights[LFO_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

// The setting and the button share core.mode, as the Rack module's
// dataFromJson() and its button do.
void wm_set_setting(int i, int v) {
	if (i == MODE_SETTING && v >= 0 && v < sc::CHORUS_MODE_COUNT) core.mode = (uint8_t) v;
}

int wm_get_setting(int i) {
	return i == MODE_SETTING ? core.mode : 0;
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

	// Mode button: controls are constant across a block, so the edge test
	// runs once per block.
	if (modeButton.process(controls[MODE_CONTROL] > 0.5f))
		core.mode = (core.mode + 1) % sc::CHORUS_MODE_COUNT;

	// Same pot mappings as the firmware.
	core.rateHz = sc::chorusRateHz(controls[RATE_CONTROL]);
	core.depth = controls[DEPTH_CONTROL];
	core.wet = controls[MIX_CONTROL];

	for (int s = 0; s < n; s++) {
		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT][s] / 5.f, dt);
		float out = core.process(in, dt);

		// IN2 bypass gate: >1 V passes the dry input (firmware behavior).
		if (inputs[BYPASS_INPUT][s] > 1.f)
			out = in;

		outputs[AUDIO_OUTPUT][s] = wm::clamp(out, -1.f, 1.f) * 5.f;
	}

	// LED breathes at the LFO rate, as on the hardware.
	lights[LFO_LIGHT] = core.ledLevel();
}
