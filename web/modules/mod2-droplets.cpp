#include "web_module.h"
#include <DropletsCore.h>  // Shared Droplets voice (also used by the firmware and the Rack module)

/*
	Droplets web module: a wind chime. Each trigger drops one sine note, drawn
	at random from a chord, and lets it ring down.

	This glue file mirrors rack-plugins/src/mod2-droplets.cpp. The chord
	tables, the random draw, the fade-in and the linear ring-down live in
	sc::DropletsCore; this file owns only the web module's I/O. When the Rack
	module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  CHORD_CONTROL    -> Chord, one of 12 (snapped, see below)
		control 1  RANGE_CONTROL    -> Range and release, one of 10 (snapped)
		control 2  ROOT_CONTROL     -> Root pitch, 0..5 octaves above C0
		control 3  OCT_CONTROL      -> Button: a click steps the transpose; a
		                               hold of 0.5 s drops one droplet
		setting 0  OCT_SETTING      -> Transpose 0..3 octaves. The button
		                               changes it, so the page reads it back.
		input 0    TRIG_INPUT       -> Trigger: one droplet per rising edge
		input 1    ACCENT_INPUT     -> Accent: above 1 V at the strike, the
		                               droplet plays at half level
		input 2    CV_INPUT         -> 1 V/oct root pitch, summed with ROOT
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    ENV_LIGHT        -> The loudest droplet's envelope, over a
		                               glow of 0.1 per octave of transpose

	controls[] holds each control as the Rack param's value, so the copy of
	process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Chord and Range: in the Rack module both are plain 0..1 knobs, and the
	core cuts each into steps (12 chords, 10 ranges). The Rack tooltip names
	the step. The page can name a step only for a snapped control with
	"choices", so the JSON gives these two knobs as snapped steps (0..11 and
	0..9) with the Rack tooltip's names. wm_set_control() turns step i into
	the knob value at the middle of that step, (i + 0.5) / steps. So the page
	reaches every chord and range that the Rack knob reaches.

	The transpose is a setting so that the reader can see it and set it from
	the Settings card. The Rack module has no menu item for it; it keeps the
	transpose in the patch, and only the LED glow shows it.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (ROOT and CV are separate, the hold is a mouse hold, the frequency
	ceiling is the host's Nyquist). The web module adds these:

	- Chord and Range are snapped steps on the page (see above).
	- The transpose is also a setting (see above). It does not persist: a web
	  module has no saved state, so every page load starts at 0, the Rack
	  module's default.
	- Random numbers: the core holds its own xorshift32 state, seeded in the
	  core, and the Rack module never reseeds it. So the web module draws the
	  same notes as a new Rack module, and the glue needs no stand-in for
	  Rack's random source. Like Rack's onReset(), wm_reset() does not reseed
	  the core.
	- wm_reset() also clears the trigger and the LED. Like Rack's onReset(),
	  it resets the core, the transpose and the button state.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample, so a trigger lands on the right sample. The
	  button's hold time still counts sample by sample, as in Rack.
	- A NaN on CV makes the root NaN in the Rack module, and each droplet
	  struck then plays NaN until it ends. Here the octave sum goes through
	  wm::clamp, which turns a NaN into the top of the core's root range, so
	  no NaN reaches the core. For a number, the clamp gives the same root as
	  the core's own clamp.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	Apache License 2.0 for the engine: the original Droplets firmware is
	Copyright 2023 Sean Luke (sean@cs.gmu.edu), from the GRAINS project
	(github.com/eclab/grains). The notice lives at
	firmwares/hagiwo-mod2/mod2-droplets/LICENSE.md, and the "Deliberate changes
	from the original" list in the sketch header is the notice of changes. The
	wasm file built from this glue contains the engine, so the page shows that
	credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { CHORD_CONTROL, RANGE_CONTROL, ROOT_CONTROL, OCT_CONTROL, CONTROLS_LEN };
enum SettingId { OCT_SETTING, SETTINGS_LEN };
enum InputId { TRIG_INPUT, ACCENT_INPUT, CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { ENV_LIGHT, LIGHTS_LEN };

// The same constants as the Rack module.
// How far ROOT reaches on its own, matching the firmware's pot span.
constexpr float ROOT_POT_OCTAVES = 5.f;
// Accent attenuation, matching the firmware and the other Mod2 voices.
constexpr float ACCENT_LEVEL = 0.5f;
// Resting LED brightness per octave of transpose (the firmware's OCT_GLOW).
constexpr float OCT_GLOW = 0.1f;

// The number of snapped steps the page gives each control (see the header
// comment). 0 means a plain 0..1 control.
constexpr int CONTROL_STEPS[CONTROLS_LEN] = {sc::kDropletChordCount, 10, 0, 0};

sc::DropletsCore core;
wm::SchmittTrigger gateTrigger;
wm::SmoothLight envLight;

int octShift = 0;       // 0..3, the firmware's flash-saved transpose
float btnHeld = 0.f;    // seconds the button has been down
bool btnFired = false;  // this press already dropped a droplet

// Defaults match the Rack module's config*() defaults. Step 0 of Chord and
// Range is the same chord and range as the Rack knob at 0. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.f, 0.f, 0.f, 0.f};
float controls[CONTROLS_LEN] = {0.f, 0.f, 0.f, 0.f};
float sampleRate = 48000.f;
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

// Drop one droplet, latching the accent gate for its whole ring-down (the
// Rack module's strike(); the firmware samples IN2 at the trigger edge for the
// same reason).
void strike(float accent) {
	const float level = accent > 1.f ? ACCENT_LEVEL : 1.f;
	core.strike(level);
}

}  // namespace

void wm_init(float sr) {
	sampleRate = sr > 0.f ? sr : 48000.f;
	dt = 1.f / sampleRate;
	wm_reset();
}

// The Rack module's onReset(), plus the trigger and the LED.
void wm_reset() {
	core.reset();
	octShift = 0;
	btnHeld = 0.f;
	btnFired = false;
	gateTrigger.reset();
	envLight.reset();
	lights[ENV_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core; a NaN ROOT makes every
	// droplet NaN. Rack never holds a NaN param.
	if (isnan(v01)) {
		controls[i] = CONTROL_DEFAULT[i];
		return;
	}
	const float v = sc::clampf(v01, 0.f, 1.f);
	const int steps = CONTROL_STEPS[i];
	if (steps > 0) {
		// Step i of `steps` comes in as i / (steps - 1). Send the core the knob
		// value at the middle of that step.
		const float step = roundf(v * (float) (steps - 1));
		controls[i] = (step + 0.5f) / (float) steps;
	} else {
		controls[i] = v;
	}
}

// The transpose. The Rack module keeps it in the patch, not in a menu (see
// the header comment).
void wm_set_setting(int i, int v) {
	if (i == OCT_SETTING) octShift = v < 0 ? 0 : (v > 3 ? 3 : v);
}

int wm_get_setting(int i) {
	if (i == OCT_SETTING) return octShift;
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

	for (int s = 0; s < n; s++) {
		// Button: a click transposes on release, a hold drops a droplet as soon
		// as the threshold passes and then suppresses the transpose. The
		// control is constant across a block, but the hold time counts sample
		// by sample, so the droplet lands on the same sample as in Rack.
		if (controls[OCT_CONTROL] > 0.5f) {
			btnHeld += dt;
			if (!btnFired && btnHeld >= sc::kDropletLongPressSec) {
				strike(inputs[ACCENT_INPUT][s]);
				btnFired = true;
			}
		} else {
			if (btnHeld > 0.f && !btnFired) octShift = (octShift + 1) & 3;
			btnHeld = 0.f;
			btnFired = false;
		}

		// Root pitch: knob offset + 1 V/oct + transpose, through the same
		// mapping (and the same 7.5-octave ceiling) the firmware uses. The
		// clamp only turns a NaN CV into the ceiling (see the header comment).
		const float octaves = controls[ROOT_CONTROL] * ROOT_POT_OCTAVES + inputs[CV_INPUT][s] + (float) octShift;
		core.maxHz = sampleRate * 0.5f;
		core.setParams(controls[CHORD_CONTROL], controls[RANGE_CONTROL],
		               sc::dropletsRootFreq(wm::clamp(octaves, 0.f, sc::kDropletMaxOct)));

		// Fire on an IN1 rising edge. Same thresholds as the Rack module's
		// SchmittTrigger.
		if (gateTrigger.process(inputs[TRIG_INPUT][s], 0.1f, 1.f)) strike(inputs[ACCENT_INPUT][s]);

		// One sample from the shared core: audio in -1..+1 -> +/-5 V.
		const sc::DropletsFrame f = core.process(dt);
		outputs[AUDIO_OUTPUT][s] = f.audio * 5.f;

		// LED: droplet envelope over a resting glow that shows the transpose,
		// which is the only place the panel shows that state (as on the
		// hardware). The Rack module takes std::max of the two.
		const float glow = OCT_GLOW * (float) octShift;
		envLight.setBrightnessSmooth(f.env < glow ? glow : f.env, dt);
	}

	lights[ENV_LIGHT] = envLight.value;
}
