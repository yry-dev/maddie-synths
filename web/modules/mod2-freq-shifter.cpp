#include "web_module.h"
#include <FreqShifterCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Freq Shifter web module: a Bode-style single-sideband frequency shifter.
	Every partial of the audio on the CV jack moves up or down by the same
	number of hertz, so a harmonic sound turns inharmonic.

	This glue file mirrors rack-plugins/src/mod2-freq-shifter.cpp. The
	Hilbert allpass network, the quadrature carrier and the feedback loop
	live in sc::FreqShifterCore; this file owns only the web module's I/O.
	When the Rack module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  SHIFT_CONTROL    -> Shift amount: down to the left of the
		                               center, up to the right, 0 Hz near
		                               the center. The square law gives
		                               fine control near 0 Hz.
		control 1  FEEDBACK_CONTROL -> Feedback, 0 to 98 %
		control 2  MIX_CONTROL      -> Wet/dry mix
		control 3  MODE_CONTROL     -> Range, a momentary button:
		                               +/-20 Hz, +/-200 Hz, +/-1 kHz
		setting 0  Range            -> The same range. The button changes it,
		                               so the page reads it back, and the
		                               reader can also pick a range from the
		                               list.
		setting 1  Sideband         -> 0 % (up), 25 %, 50 % (both sidebands,
		                               as a ring modulator), 75 %, 100 %
		                               (down). The Rack module's menu slider.
		input 0    FLIP_INPUT       -> Flip gate: above 1 V, the shift goes
		                               the other way
		input 1    BYPASS_INPUT     -> Bypass gate: above 1 V, the output is
		                               the dry input
		input 2    AUDIO_INPUT      -> audio in, +/-5 V (the CV jack)
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    ROTATE_LIGHT     -> Follows the carrier: it blinks at a
		                               slow shift and looks steady at a fast
		                               one

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the third knob is Mix; the sideband is a menu item; the button
	acts when it goes down; the LED does not blink the range's number; the
	knobs are not smoothed). The web module adds these:

	- The range is also a setting. In the Rack module the range is button
	  state only, and the panel does not show it. Here the button and the
	  setting change the same core.range, so the page shows the active range
	  and the reader can pick one directly.
	- The sideband is a setting with five steps. In the Rack module it is a
	  continuous slider in the context menu (on the hardware, BUTTON + POT2).
	  A web module setting is an integer choice, so the sideband moves in
	  steps of 25 %. The default, 0 % (up), is the Rack default.
	- The range and the sideband do not persist. A web module has no saved
	  state, so every page load starts at +/-1 kHz and up. The Rack module
	  keeps the range in the patch.
	- The web module shows the labeled panel only.
	- wm_reset() also clears the trigger and the LED, and sets the sideband
	  back to up.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The Range button acts on the first sample
	  of a block. The core glides the shift, so a knob step or a range
	  change does not click; a feedback or mix step lands at the start of a
	  block.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	CC0 1.0 Universal for the engine: the Freq Shifter firmware is a maddie
	synths original by Madelyn Yeary, dedicated to the public domain. The
	notice lives at firmwares/hagiwo-mod2/mod2-freq-shifter/LICENSE.md. The
	wasm file built from this glue contains the engine, so the page shows
	that credit and license beside the web module. The core's Hilbert
	allpass coefficients are Olli Niemitalo's published set.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { SHIFT_CONTROL, FEEDBACK_CONTROL, MIX_CONTROL, MODE_CONTROL, CONTROLS_LEN };
enum InputId { FLIP_INPUT, BYPASS_INPUT, AUDIO_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { ROTATE_LIGHT, LIGHTS_LEN };
enum SettingId { RANGE_SETTING, SIDEBAND_SETTING, SETTINGS_LEN };

// The sideband setting's steps: setting value v gives v / SIDEBAND_STEPS.
constexpr int SIDEBAND_STEPS = 4;
int sidebandStep = 0;  // the Rack param's default, 0 (up)

sc::FreqShifterCore core;
sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
wm::BooleanTrigger modeButton;

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 0.f, 1.f, 0.f};
float controls[CONTROLS_LEN] = {0.5f, 0.f, 1.f, 0.f};
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float sampleRate) {
	// The core takes the sample time on each call. Its allpass network and
	// its DC blocker have fixed coefficients, so their corners move with the
	// rate (see the header comment); nothing here needs a setup for the rate.
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

void wm_reset() {
	// The Rack module's onReset(), and its SIDEBAND_PARAM default.
	inputDc.reset();
	core.reset();
	core.range = sc::FREQSHIFT_1000;
	sidebandStep = 0;

	modeButton.reset();
	lights[ROTATE_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// A NaN would pass sc::clampf and reach the core. Rack never holds a NaN
	// param, so a NaN puts the control back to its default.
	controls[i] = isnan(v01) ? CONTROL_DEFAULT[i] : sc::clampf(v01, 0.f, 1.f);
}

// The range setting and the button share core.range, as the Rack module's
// dataFromJson() and its button do.
void wm_set_setting(int i, int v) {
	if (i == RANGE_SETTING && v >= 0 && v < sc::FREQSHIFT_RANGE_COUNT) core.range = (uint8_t) v;
	if (i == SIDEBAND_SETTING && v >= 0 && v <= SIDEBAND_STEPS) sidebandStep = v;
}

int wm_get_setting(int i) {
	if (i == RANGE_SETTING) return core.range;
	if (i == SIDEBAND_SETTING) return sidebandStep;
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

	// Range button: controls are constant across a block, so the edge test
	// runs once per block.
	if (modeButton.process(controls[MODE_CONTROL] > 0.5f))
		core.range = (core.range + 1) % sc::FREQSHIFT_RANGE_COUNT;

	// Same pot mappings as the firmware (shift depends on the range).
	const float rangeHz = sc::freqShifterRangeHz(core.range);
	core.shiftHz = sc::freqShifterShiftHz(controls[SHIFT_CONTROL], rangeHz);
	core.feedback = sc::freqShifterFeedback(controls[FEEDBACK_CONTROL]);
	core.sideband = (float) sidebandStep / (float) SIDEBAND_STEPS;
	core.wet = controls[MIX_CONTROL];

	for (int s = 0; s < n; s++) {
		core.flip = inputs[FLIP_INPUT][s] > 1.f;

		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT][s] / 5.f, dt);
		float out = core.process(in, dt);

		// IN2 bypass gate: >1 V passes the dry input (firmware behavior).
		if (inputs[BYPASS_INPUT][s] > 1.f)
			out = sc::audioIn(in);

		outputs[AUDIO_OUTPUT][s] = wm::clamp(out, -1.f, 1.f) * 5.f;
	}

	// The LED rotates at the shift rate, as on the hardware.
	lights[ROTATE_LIGHT] = core.ledLevel();
}
