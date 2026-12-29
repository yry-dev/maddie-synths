#include "web_module.h"
#include <BookerCore.h>  // Shared Booker voice (also used by the firmware and the Rack module)

/*
	Booker web module: a Hammond tonewheel organ with a Leslie, as nine
	additive drawbars over one note.

	This glue file mirrors rack-plugins/src/mod2-booker.cpp. The tonewheels,
	the 16 registrations, the drawbar taper, the level balance and the Leslie
	live in sc::BookerCore; this file owns only the web module's I/O. When the
	Rack module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  REG_CONTROL      -> Registration, 0..15 (16 drawbar settings,
		                               snapped)
		control 1  VOL_CONTROL      -> Volume, 0..1
		control 2  TUNE_CONTROL     -> Tune, 0..4.94 octaves above C0 (32.7 Hz)
		control 3  LESLIE_CONTROL   -> Button: step the Leslie setting
		setting 0  LESLIE_SETTING   -> Leslie (0 off, 1 chorale, 2 tremolo). The
		                               button steps it, so the page reads it back.
		setting 1  KEY_SETTING      -> Key (0 drone, 1 gate from IN1). It stands
		                               in for a cable in IN1; see the divergences.
		input 0    GATE_INPUT       -> Key gate (in the gate setting only)
		input 1    LESLIE_INPUT     -> Leslie speed pedal: high forces tremolo
		                               while the Leslie is on
		input 2    CV_INPUT         -> 1 V/oct pitch, added to Tune
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    LEVEL_LIGHT      -> Note level, which dips once per rotor turn

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue(). wm_set_control() scales the page's 0..1 value
	to that range.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (IN1 normalled high, a 16-step Registration knob, standard
	1 V/oct). The web module adds these:

	- A web module has no "connected" state for a jack. The Rack module
	  normals an empty IN1 to 10 V, so it drones until a cable goes in. Here
	  an empty jack reads 0 V, which would leave the organ silent. So the Key
	  setting does the cable's job: Drone feeds the gate trigger 10 V, as an
	  empty IN1 does in Rack, and Gate feeds it IN1. The firmware has the same
	  two modes on a long press of its button.
	- The Leslie setting is also a setting, so a reader can change it from the
	  Settings card, by keyboard and before Start. The Rack module has no menu
	  item for it; it keeps the setting in the patch.
	- The two settings do not persist. A web module has no saved state, so
	  every page load starts at the Rack module's defaults.
	- wm_reset() also clears the triggers. Like Rack's onReset(), it resets the
	  voice and puts the Leslie back to tremolo. It keeps the Key setting,
	  because that stands for a cable, and a reset does not pull cables.
	- A knob that gets a NaN goes back to its default. Rack never holds a NaN
	  param, and a NaN volume would put NaN in every sample.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample, so a gate or a pitch change lands on the
	  right sample.

	License:
	Apache License 2.0 for the engine: the original Booker firmware is
	Copyright 2023 Sean Luke (sean@cs.gmu.edu), from the GRAINS project
	(github.com/eclab/grains), Apache 2.0. The notice lives at
	firmwares/hagiwo-mod2/mod2-booker/LICENSE.md, and the "Deliberate changes
	from the original" list in the sketch header is the notice of changes. The
	wasm file built from this glue contains the engine, so the page shows that
	credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { REG_CONTROL, VOL_CONTROL, TUNE_CONTROL, LESLIE_CONTROL, CONTROLS_LEN };
enum SettingId { LESLIE_SETTING, KEY_SETTING, SETTINGS_LEN };
enum InputId { GATE_INPUT, LESLIE_INPUT, CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { LEVEL_LIGHT, LIGHTS_LEN };

enum KeyMode { KEY_DRONE = 0, KEY_GATE = 1 };

// The Rack params' ranges (config*() in the Rack module). TUNE_SPAN_OCT there
// is 4.94, the span of the firmware's pot. The button is 0..1.
constexpr float CONTROL_MAX[CONTROLS_LEN] = {15.f, 1.f, 4.94f, 1.f};

// Defaults match the Rack module's config*() defaults: Full Organ, 40 %
// volume, two octaves above C0. wm_set_control() puts a control back to its
// default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.f, 0.4f, 2.f, 0.f};
float controls[CONTROLS_LEN] = {0.f, 0.4f, 2.f, 0.f};

sc::BookerCore core;
wm::BooleanTrigger leslieButton;
wm::SchmittTrigger gateTrigger;   // IN1 level, with hysteresis
wm::SchmittTrigger speedTrigger;  // IN2 level, with hysteresis
int leslieSetting = sc::BOOKER_LESLIE_FAST;  // upstream ships the Leslie on
int keyMode = KEY_DRONE;  // an empty IN1 in the Rack module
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
	// The Rack module's onReset().
	core.reset();
	leslieSetting = sc::BOOKER_LESLIE_FAST;
	// Rack resets its triggers only when the module is made; a web module
	// has no other point to do it.
	leslieButton.reset();
	gateTrigger.reset();
	speedTrigger.reset();
	lights[LEVEL_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf: a NaN volume makes every sample NaN, and
	// a NaN registration has no integer value. Rack never holds a NaN param.
	if (isnan(v01)) {
		controls[i] = CONTROL_DEFAULT[i];
		return;
	}
	controls[i] = sc::clampf(v01, 0.f, 1.f) * CONTROL_MAX[i];
}

// The Leslie setting is kept in the patch by the Rack module, not in a menu,
// and the Key setting stands in for a cable in IN1 (see the header comment).
void wm_set_setting(int i, int v) {
	if (i == LESLIE_SETTING)
		leslieSetting = v < sc::BOOKER_LESLIE_OFF ? sc::BOOKER_LESLIE_OFF
		                : v > sc::BOOKER_LESLIE_FAST ? sc::BOOKER_LESLIE_FAST
		                                             : v;
	else if (i == KEY_SETTING)
		keyMode = v == KEY_GATE ? KEY_GATE : KEY_DRONE;
}

int wm_get_setting(int i) {
	if (i == LESLIE_SETTING) return leslieSetting;
	if (i == KEY_SETTING) return keyMode;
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

	// Leslie button: OFF -> chorale -> tremolo (matches the firmware's cycle).
	// Controls are constant across a block, so the edge test runs once per
	// block.
	if (leslieButton.process(controls[LESLIE_CONTROL] > 0.5f))
		leslieSetting = (leslieSetting + 1) % (sc::BOOKER_LESLIE_FAST + 1);

	// The knobs, also once per block. setRegistration() returns at once when
	// the registration has not changed, as it does on each Rack sample.
	core.setRegistration((int) roundf(controls[REG_CONTROL]));
	core.volume = controls[VOL_CONTROL];

	for (int s = 0; s < n; s++) {
		// IN2 is the cabinet's speed pedal: it can hurry a running rotor but
		// not start a stopped one, as on the firmware. Both jacks are levels,
		// not edges, so the triggers are only here for their hysteresis.
		speedTrigger.process(inputs[LESLIE_INPUT][s], 0.1f, 1.f);
		const bool fastPedal = speedTrigger.isHigh();
		core.leslieMode = (leslieSetting == sc::BOOKER_LESLIE_OFF) ? sc::BOOKER_LESLIE_OFF
		                  : fastPedal                              ? sc::BOOKER_LESLIE_FAST
		                                                           : leslieSetting;

		// Key gate. Drone gives the trigger the 10 V that an empty IN1 gives
		// it in the Rack module (getNormalVoltage(10.f)).
		const float gateIn = keyMode == KEY_DRONE ? 10.f : inputs[GATE_INPUT][s];
		gateTrigger.process(gateIn, 0.1f, 1.f);
		core.gate = gateTrigger.isHigh();

		// Pitch: TUNE knob in octaves above upstream's 0 V note (C0, 32.7 Hz
		// at the 16' drawbar), plus a standard 1 V/oct CV. wm::clamp turns a
		// NaN on CV into the top of the range, as Rack's clamp does.
		const float volts = controls[TUNE_CONTROL] + inputs[CV_INPUT][s];
		core.freq = wm::clamp(sc::bookerFreqFromVolts(volts), 1.f, 8000.f);

		// One sample from the shared core: audio in -1..+1 -> +/-5 V.
		const sc::BookerFrame f = core.process(dt);
		outputs[AUDIO_OUTPUT][s] = f.audio * 5.f;
		lights[LEVEL_LIGHT] = f.env;
	}
}
