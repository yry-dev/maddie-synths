#include "web_module.h"
#include <GranularCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Granular web module: up to eight short grains, read from a live
	recording of the audio on the CV jack, at random places and pitches.

	This glue file mirrors rack-plugins/src/mod2-granular.cpp. The record
	buffer, the grain scheduler, the windows and the smoothers live in
	sc::GranularCore; this file owns only the web module's I/O and the
	record memory. When the Rack module's process() changes, change this
	file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  SIZE_CONTROL     -> Grain size: 10 ms at 0 to 250 ms at 1
		                               (exponential)
		control 1  DENSITY_CONTROL  -> Texture: raises the grain rate, the
		                               position spray (up to 0.5 s) and the
		                               pitch jitter together
		control 2  MIX_CONTROL      -> Wet/dry mix
		control 3  MODE_CONTROL     -> Character, a momentary button:
		                               smooth, percussive, reverse
		setting 0  Character        -> The same character. The button
		                               changes it, so the page reads it back,
		                               and the reader can also pick one from
		                               the list.
		setting 1  Pitch            -> Grain pitch: -12, -7, 0, +7 or +12
		                               semitones. The Rack module's menu
		                               slider.
		input 0    TRIG_INPUT       -> Grain trigger: each rising edge adds
		                               one grain
		input 1    FREEZE_INPUT     -> Freeze gate: above 1 V, the recording
		                               stops and the grains read the held
		                               audio
		input 2    AUDIO_INPUT      -> audio in, +/-5 V (the CV jack)
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    GRAIN_LIGHT      -> Flashes on each new grain

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Record memory: the core reads and writes a caller-owned int16 buffer of
	4.8 s. The firmware gives it a static array for its one rate, and the
	Rack module a std::vector that it sizes again on each sample-rate
	change. The wasm has no heap, so here the buffer is a static array sized
	for 192 kHz (921,616 samples, 1.84 MB), and wm_init() gives the core
	only the part that the page's rate needs. The root Makefile gives this
	wasm 2 MB of memory (WASM_MEMORY_mod2-granular) to hold it.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the third knob is Mix; the button acts when it goes down; the
	LED does not blink the character's number). The web module adds these:

	- The character is also a setting. In the Rack module the character is
	  button state only, and the panel does not show it. Here the button and
	  the setting change the same core.mode, so the page shows the active
	  character and the reader can pick one directly.
	- Pitch is a setting with five steps. In the Rack module it is a
	  continuous slider in the context menu (on the hardware, BUTTON + POT2)
	  that the core snaps to the same five pitches. The default, 0
	  semitones, is the Rack default.
	- The character and the pitch do not persist. A web module has no saved
	  state, so every page load starts at Smooth and 0 semitones. The Rack
	  module keeps the character and the pitch in the patch.
	- The web module shows the labeled panel only.
	- wm_reset() also clears the trigger, the button and the LED, and sets
	  the pitch back to 0 semitones.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The Character button acts on the first
	  sample of a block. The core smooths the size, the texture, the pitch
	  and the mix, so a block step does not click.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	CC0 1.0 Universal for the engine: the Granular firmware is a maddie synths
	original by Madelyn Yeary, dedicated to the public domain. The notice
	lives at firmwares/hagiwo-mod2/mod2-granular/LICENSE.md. The wasm file
	built from this glue contains the engine, so the page shows that credit
	and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { SIZE_CONTROL, DENSITY_CONTROL, MIX_CONTROL, MODE_CONTROL, CONTROLS_LEN };
enum SettingId { MODE_SETTING, PITCH_SETTING, SETTINGS_LEN };
enum InputId { TRIG_INPUT, FREEZE_INPUT, AUDIO_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { GRAIN_LIGHT, LIGHTS_LEN };

// The pitch setting's steps: 0 .. PITCH_STEPS, the Rack slider at step / 4.
// sc::granularPitchSemi() maps those five slider values to -12, -7, 0, +7
// and +12 semitones.
constexpr int PITCH_STEPS = 4;
constexpr int PITCH_DEFAULT_STEP = 2;  // 0.5, the Rack module's PITCH_PARAM default

// The record memory must be static: the wasm stack is 64 KB and it has no
// heap. Sized as sc::granularArenaSamples() is, for the highest rate a
// browser is likely to run.
constexpr float MAX_SAMPLE_RATE = 192000.f;
constexpr uint32_t ARENA_MAX = (uint32_t)(sc::kGranularBufferSec * MAX_SAMPLE_RATE) + 16;
int16_t arena[ARENA_MAX];
uint32_t arenaLen = (uint32_t)(sc::kGranularBufferSec * 48000.f) + 16;

sc::GranularCore core;
sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
wm::SchmittTrigger grainTrigger;  // IN1 external grain clock
wm::BooleanTrigger modeButton;
int pitchStep = PITCH_DEFAULT_STEP;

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
	// The Rack module's updateArena(): the buffer holds 4.8 s, so its
	// length follows the rate.
	const uint32_t n = sc::granularArenaSamples(fs);
	arenaLen = n < ARENA_MAX ? n : ARENA_MAX;
	wm_reset();
}

void wm_reset() {
	// The Rack module's onReset(), and its PITCH_PARAM default. init() also
	// binds the buffer, so the core is ready even if the page resets it
	// before wm_init().
	inputDc.reset();
	core.init(arena, arenaLen);
	core.mode = sc::GRAN_SMOOTH;
	pitchStep = PITCH_DEFAULT_STEP;

	grainTrigger.reset();
	modeButton.reset();
	lights[GRAIN_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

// The character setting and the button share core.mode, as the Rack
// module's dataFromJson() and its button do.
void wm_set_setting(int i, int v) {
	if (i == MODE_SETTING && v >= 0 && v < sc::GRAN_MODE_COUNT) core.mode = (uint8_t) v;
	if (i == PITCH_SETTING && v >= 0 && v <= PITCH_STEPS) pitchStep = v;
}

int wm_get_setting(int i) {
	if (i == MODE_SETTING) return core.mode;
	if (i == PITCH_SETTING) return pitchStep;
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
	if (!core.buf) return;

	// Character button: controls are constant across a block, so the edge
	// test runs once per block.
	if (modeButton.process(controls[MODE_CONTROL] > 0.5f))
		core.mode = (core.mode + 1) % sc::GRAN_MODE_COUNT;

	// Same pot mappings as the firmware.
	core.sizeSec = sc::granularSizeSec(controls[SIZE_CONTROL]);
	core.density = controls[DENSITY_CONTROL];
	core.pitchSemi = sc::granularPitchSemi((float) pitchStep / (float) PITCH_STEPS);
	core.mix = controls[MIX_CONTROL];

	for (int s = 0; s < n; s++) {
		// IN1 rising edge adds a grain (external-clock granular). Same
		// thresholds as the Rack module's SchmittTrigger.
		if (grainTrigger.process(inputs[TRIG_INPUT][s], 0.1f, 1.f)) core.triggerGrain();

		// IN2 freeze gate: >1 V stops recording, granulates the held buffer.
		core.freeze = inputs[FREEZE_INPUT][s] > 1.f;

		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT][s] / 5.f, dt);
		const float out = core.process(in, dt);
		outputs[AUDIO_OUTPUT][s] = wm::clamp(out, -1.f, 1.f) * 5.f;
	}

	// The LED flashes on each new grain, as on the hardware.
	lights[GRAIN_LIGHT] = core.ledLevel();
}
