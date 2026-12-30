#include "web_module.h"
#include <BitcrusherCore.h>  // Shared core (also used by the firmware and the Rack module)

/*
	Bitcrusher web module: the audio input is resampled at a lower rate, with
	no filter, and quantized to fewer bits. The button changes the quantizer
	style: truncate, TPDF dither or AND mask.

	This glue file mirrors rack-plugins/src/mod2-bitcrusher.cpp. The
	sample-and-hold, the quantizers and the dither live in
	sc::BitcrusherCore; this file owns only the web module's I/O. When the
	Rack module's process() changes, change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  RATE_CONTROL     -> Crush rate: the sample rate at 0, down
		                               to 200 Hz at 1 (exponential)
		control 1  BITS_CONTROL     -> Bit depth: 12 bits at 0, down to 1 bit
		                               at 1 (continuous)
		control 2  MIX_CONTROL      -> Wet/dry mix
		control 3  MODE_CONTROL     -> Quantizer style, a momentary button:
		                               truncate, dither, AND mask
		input 0    CLOCK_INPUT      -> External crush clock: each rising edge
		                               takes one sample, and the rate knob
		                               does nothing
		input 1    BYPASS_INPUT     -> Bypass gate: above 1 V, the dry input
		                               goes to the output
		input 2    AUDIO_INPUT      -> audio in, +/-5 V (the CV jack)
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    OUT_LIGHT        -> Follows the output level

	There are no settings. The Rack module's right-click menu has only the
	panel style (labeled or hardware panel), which does not change the sound.

	controls[] holds each control in the Rack param's own range, so the copy
	of process() reads controls[X_CONTROL] where the Rack module reads
	params[X_PARAM].getValue().

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the third knob is Mix; the drive stays at 1x; the button acts
	when it goes down; the LED does not blink the style's number). The web
	module adds these:

	- A web module has no "connected" state for a jack. The Rack module
	  follows IN1 while a cable is in the jack. The web module follows IN1
	  while the last rising edge is less than 0.3 s old, the firmware's test,
	  and then goes back to the rate knob. Without it, the output would hold
	  its last sample after the reader turns the clock source off. The first
	  edge counts, as in the firmware: it takes a sample at once.
	- For a slow clock the window grows to four clock periods (10 s at most).
	  The firmware's window is always 0.3 s, so with a clock slower than
	  3.3 Hz it goes back to the rate knob between edges. The bench clock is
	  2 Hz at 120 BPM: with the fixed window, the crush would stop for 0.2 s
	  in every beat. The first period of a slow clock still does this,
	  because the web module does not know the period until the second edge.
	- The quantizer style does not persist. A web module has no saved state,
	  so every page load starts at truncate. The Rack module keeps the style
	  in the patch.
	- The web module shows the labeled panel only.
	- wm_reset() also clears the triggers, the clock timer and the LED.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample. The style button acts on the first sample
	  of a block. The core does not smooth its knobs, so a knob step lands at
	  the start of a block.

	License:
	CC0 1.0 Universal for the engine: the Bitcrusher firmware is a maddie
	synths original by Madelyn Yeary, dedicated to the public domain. The
	notice lives at firmwares/hagiwo-mod2/mod2-bitcrusher/LICENSE.md. The wasm
	file built from this glue contains the engine, so the page shows that
	credit and license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

enum ControlId { RATE_CONTROL, BITS_CONTROL, MIX_CONTROL, MODE_CONTROL, CONTROLS_LEN };
enum InputId { CLOCK_INPUT, BYPASS_INPUT, AUDIO_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { OUT_LIGHT, LIGHTS_LEN };

sc::BitcrusherCore core;
sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
wm::SchmittTrigger clockTrigger;
wm::BooleanTrigger modeButton;
wm::SmoothLight outLight;

// IN1 drives the crush while its last rising edge is younger than this
// (the firmware's EXT_CLOCK_WINDOW).
constexpr float EXT_CLOCK_SECONDS = 0.3f;
// For a slow clock the window is this many periods (see the header comment).
// Two edges further apart than the longest period are not a clock.
constexpr float EXT_CLOCK_PERIODS = 4.f;
constexpr float EXT_CLOCK_MAX_PERIOD = 2.5f;
// Seconds since the last IN1 edge. It stops at this limit, the longest
// window, and it starts there, so the web module starts on the rate knob.
constexpr float EXT_CLOCK_AGE_LIMIT = EXT_CLOCK_PERIODS * EXT_CLOCK_MAX_PERIOD;
float clockAge = EXT_CLOCK_AGE_LIMIT;
// Seconds between the last two IN1 edges (0 = not known).
float clockPeriod = 0.f;

// Defaults match the Rack module's config*() defaults. wm_set_control()
// puts a control back to its default when it gets a NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.f, 0.f, 1.f, 0.f};
float controls[CONTROLS_LEN] = {0.f, 0.f, 1.f, 0.f};
float sampleRate = 48000.f;
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

}  // namespace

void wm_init(float sr) {
	sampleRate = sr > 0.f ? sr : 48000.f;
	dt = 1.f / sampleRate;
	wm_reset();
}

void wm_reset() {
	// The Rack module's onReset().
	inputDc.reset();
	core.reset();
	core.mode = sc::BITCRUSH_TRUNCATE;

	clockTrigger.reset();
	modeButton.reset();
	clockAge = EXT_CLOCK_AGE_LIMIT;
	clockPeriod = 0.f;
	outLight.reset();
	lights[OUT_LIGHT] = 0.f;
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

	// Style button: controls are constant across a block, so the edge test
	// runs once per block.
	if (modeButton.process(controls[MODE_CONTROL] > 0.5f))
		core.mode = (core.mode + 1) % sc::BITCRUSH_MODE_COUNT;

	// Same pot mappings as the firmware; the rate taper spans the page's own
	// sample rate down to 200 Hz.
	core.rateHz = sc::bitcrusherRateHz(controls[RATE_CONTROL], sampleRate);
	core.bits = sc::bitcrusherBits(controls[BITS_CONTROL]);
	core.wet = controls[MIX_CONTROL];

	for (int s = 0; s < n; s++) {
		// IN1: external crush clock. Same thresholds as the Rack module's
		// SchmittTrigger. See the header comment for the rule that replaces
		// the Rack module's isConnected().
		const bool tick = clockTrigger.process(inputs[CLOCK_INPUT][s], 0.1f, 1.f);
		if (tick) {
			// The time since the last edge is the period, unless it is too
			// long to be a clock.
			clockPeriod = clockAge <= EXT_CLOCK_MAX_PERIOD ? clockAge : 0.f;
			clockAge = 0.f;
		} else if (clockAge < EXT_CLOCK_AGE_LIMIT) {
			clockAge += dt;
		}
		const bool useExt = clockAge < fmaxf(EXT_CLOCK_SECONDS, clockPeriod * EXT_CLOCK_PERIODS);

		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT][s] / 5.f, dt);
		float out = core.process(in, dt, useExt, tick);

		// IN2 bypass gate: above 1 V the dry input passes (firmware behavior).
		if (inputs[BYPASS_INPUT][s] > 1.f) out = in;

		outputs[AUDIO_OUTPUT][s] = wm::clamp(out, -1.f, 1.f) * 5.f;

		// The LED follows the output level, as on the hardware.
		outLight.setBrightnessSmooth(fabsf(out), dt);
	}

	// A 10 V input gives 2 at mix 0 or in bypass. Rack draws any brightness
	// above 1 as full, so the page gets the same clamp.
	lights[OUT_LIGHT] = wm::clamp(outLight.value, 0.f, 1.f);
}
