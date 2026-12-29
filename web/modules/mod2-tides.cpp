#include "web_module.h"
#include <TidesCore.h>  // Shared Tiny Tides rules (also used by the firmware and the Rack module)

/*
	Tiny Tides web module: Mutable Instruments Tides (tides2) tidal wave
	generator. A looping slope, an LFO or an oscillator with shape, slope and
	smoothness, four output modes and three ramp modes.

	This glue file mirrors rack-plugins/src/mod2-tides.cpp. The slope generator
	is tides::PolySlopeGenerator from the external Mutable Instruments TIDES
	library; the rules around it (the frequency range, and how one OUT jack
	stands in for the four outputs) live in TidesCore.h. This file owns only
	the web module's I/O. When the Rack module's process() changes, change
	this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  SHAPE_CONTROL    -> Shape
		control 1  SLOPE_CONTROL    -> Slope
		control 2  FREQ_CONTROL     -> Frequency, 20..2000 Hz
		control 3  MODE_CONTROL     -> Button: next output mode
		setting 0                   -> Output mode (Gates / Amplitudes /
		                               Phases / Frequencies)
		setting 1                   -> Ramp mode (AD / Looping / AR)
		setting 2                   -> Range (Control / Audio)
		setting 3                   -> Smoothness (fixed at 0.5 / from IN2)
		input 0    TRIG_INPUT       -> Trigger / gate
		input 1    SMOOTH_INPUT     -> Smoothness CV, 0..10 V
		input 2    CV_INPUT         -> 1 V/oct frequency
		output 0   AUDIO_OUTPUT     -> OUT, +/-5 V
		light 0    FEEDBACK_LIGHT   -> Output level

	Build note: this file needs the external Mutable Instruments TIDES and
	STMLIB libraries (poetaster/arduinoMI packaging), which this repo does not
	vendor. See README.md, "MOD2 Braids / Tides". The root Makefile finds them
	through MI_LIB_DIR; CI fetches them at the commits pinned in
	.github/mi-libs.env. A wasm file is one compilation unit, so this file
	also includes the library bodies (stmlib_all.cpp and tides_all.cpp), as
	rack-plugins/src/mi-libs.cpp does for the Rack plugin. The library uses no
	heap, so the wasm still needs no allocator and imports nothing.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the knob sets a base frequency and CV is 1 V/oct on top;
	smoothness is a 0..10 V CV; the ramp mode and the range are settings).
	The web module adds these:

	- The web module shows the labeled panel only.
	- A web module has no "connected" state for a jack. The Rack module holds
	  smoothness at 0.5 while IN2 has no cable. Here an empty jack reads 0 V,
	  which would be smoothness 0. So the Smoothness setting does the cable's
	  job: "Fixed at 0.5" is the empty jack, and "From IN2" reads the jack.
	- The settings do not persist. A web module has no saved state, so it
	  starts at the Rack module's defaults on each load.
	- wm_reset() also clears the button state and the LED. Rack's onReset()
	  resets the generator and the three menu settings.
	- The button acts once per block of 128 samples (about 3 ms at 48 kHz),
	  not once per sample. The knobs and the jacks are read once per block of
	  16 samples, as in the Rack module.

	License:
	GNU General Public License v3.0 for the firmware this web module stands
	for: a port of Mutable Instruments Tides to the HAGIWO MOD2, based on
	mi_Ugens by Volker Boehm. The notice lives at
	firmwares/hagiwo-mod2/mod2-tides/LICENSE.md, and the page shows that credit
	and license beside the web module.

	The wasm file built from this glue holds the Mutable Instruments tides2
	and stmlib sources, Copyright (c) Émilie Gillet, MIT License, compiled from
	the external poetaster/arduinoMI packaging. It holds no code from the
	GPLv3 firmware wrapper.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

#if !__has_include(<tides2/poly_slope_generator.h>)
#error "The mod2-tides web module needs the external Mutable Instruments TIDES/STMLIB libraries (poetaster/arduinoMI). See README.md 'MOD2 Braids / Tides'. Install them, or pass MI_LIB_DIR=<folder> to make."
#endif

// The library is not ours, and the web build's -Wall -Wextra would report
// its code on every build.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Weverything"
// TEST is Mutable's own desktop-build switch: it turns off embedded-only
// attributes in the stmlib headers. The Rack plugin builds the same sources
// the same way (rack-plugins/src/mi-libs.cpp).
#define TEST
#include <STMLIB.h>
#include <TIDES.h>
#include <stmlib_all.cpp>
#include <tides_all.cpp>
#pragma clang diagnostic pop

// TidesCore.h names the library's modes by number; fail the build if they move.
SC_TIDES_ASSERT_ENUMS(tides);

namespace {

enum ControlId { SHAPE_CONTROL, SLOPE_CONTROL, FREQ_CONTROL, MODE_CONTROL, CONTROLS_LEN };
enum SettingId { OUTPUT_MODE_SETTING, RAMP_MODE_SETTING, RANGE_SETTING, SMOOTH_SETTING, SETTINGS_LEN };
enum InputId { TRIG_INPUT, SMOOTH_INPUT, CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { FEEDBACK_LIGHT, LIGHTS_LEN };

// The Smoothness setting (see the header comment on the connected state).
enum SmoothFrom { SMOOTH_FIXED, SMOOTH_FROM_IN2, SMOOTH_FROM_LEN };

// Same block size as the firmware and the Rack module. Parameters interpolate
// across a block inside Render(), so one block is also the control step.
constexpr int BLOCK = sc::kTidesBlockSize;

tides::PolySlopeGenerator generator;
tides::PolySlopeGenerator::OutputSample out[BLOCK] = {};
stmlib::GateFlags previousGateFlags = stmlib::GATE_FLAG_LOW;
int blockPos = 0;

wm::BooleanTrigger modeButton;
wm::SmoothLight feedbackLight;

// Defaults match the Rack module's config*() defaults.
float controls[CONTROLS_LEN] = {0.5f, 0.5f, 0.5f, 0.f};
int outputMode = sc::kTidesDefaultOutputMode;
int rampMode = sc::kTidesDefaultRampMode;
int range = sc::kTidesDefaultRange;
int smoothFrom = SMOOTH_FIXED;
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

int clampi(int x, int lo, int hi) {
	return x < lo ? lo : (x > hi ? hi : x);
}

// The Rack module's renderBlock(), reading the jacks at sample `s`.
void renderBlock(int s) {
	// Frequency: knob 20..2000 Hz, 1 V/oct on the CV jack, then cycles per
	// sample. The Control range divides it by 128 first (the core holds the
	// rule).
	const float freq = sc::tidesKnobHz(controls[FREQ_CONTROL]) * powf(2.0f, inputs[CV_INPUT][s]);
	const float normalizedFreq = sc::tidesNormalizedFreq(freq, range, dt);

	// Smoothness: 0..10 V on IN2 -> 0..1, or the Rack module's 0.5 for an
	// empty jack. wm::clamp turns a NaN into the top of the range, as Rack's
	// clamp() does.
	const float smoothness = smoothFrom == SMOOTH_FROM_IN2
		? wm::clamp(inputs[SMOOTH_INPUT][s] / 10.f, 0.f, 1.f)
		: 0.5f;

	// Gate flags: the level of the trigger jack, read once per block.
	const bool gateHigh = inputs[TRIG_INPUT][s] >= 1.f;
	stmlib::GateFlags gateFlags[BLOCK];
	for (int i = 0; i < BLOCK; i++) {
		gateFlags[i] = stmlib::ExtractGateFlags(previousGateFlags, gateHigh);
		previousGateFlags = gateFlags[i];
	}

	generator.Render(
		static_cast<tides::RampMode>(rampMode),
		static_cast<tides::OutputMode>(outputMode),
		static_cast<tides::Range>(range),
		normalizedFreq,
		controls[SLOPE_CONTROL],  // pw / slope
		controls[SHAPE_CONTROL],  // shape
		smoothness,
		sc::tidesShiftForOutputMode(outputMode),
		gateFlags,
		nullptr,  // no external ramp or clock input
		out,
		BLOCK);
}

}  // namespace

void wm_init(float sampleRate) {
	dt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);
	wm_reset();
}

void wm_reset() {
	generator.Init();
	previousGateFlags = stmlib::GATE_FLAG_LOW;
	blockPos = 0;
	for (auto& o : out)
		for (float& c : o.channel) c = 0.f;
	outputMode = sc::kTidesDefaultOutputMode;
	rampMode = sc::kTidesDefaultRampMode;
	range = sc::kTidesDefaultRange;
	smoothFrom = SMOOTH_FIXED;
	modeButton.reset();
	feedbackLight.reset();
	lights[FEEDBACK_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// wm::clamp turns a NaN into 1, so a NaN on a knob does not reach Render().
	controls[i] = wm::clamp(v01, 0.f, 1.f);
}

void wm_set_setting(int i, int v) {
	if (i == OUTPUT_MODE_SETTING) outputMode = clampi(v, 0, sc::kTidesOutputModeCount - 1);
	if (i == RAMP_MODE_SETTING) rampMode = clampi(v, 0, sc::kTidesRampModeCount - 1);
	if (i == RANGE_SETTING) range = clampi(v, 0, sc::kTidesRangeCount - 1);
	if (i == SMOOTH_SETTING) smoothFrom = clampi(v, 0, SMOOTH_FROM_LEN - 1);
}

int wm_get_setting(int i) {
	if (i == OUTPUT_MODE_SETTING) return outputMode;
	if (i == RAMP_MODE_SETTING) return rampMode;
	if (i == RANGE_SETTING) return range;
	if (i == SMOOTH_SETTING) return smoothFrom;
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

	// Mode button: step the output mode (the firmware's short press). Controls
	// are constant across a block, so the edge test runs once per block.
	if (modeButton.process(controls[MODE_CONTROL] > 0.5f)) outputMode = sc::tidesNextOutputMode(outputMode);

	for (int s = 0; s < n; s++) {
		if (blockPos == 0) renderBlock(s);

		// Channels are normalized floats (about -1..+1) -> +/-5 V, the same
		// full-scale conversion as the firmware's Clip16(x * 32768).
		const float* c = out[blockPos].channel;
		const float sample = wm::clamp(sc::tidesMixForOutputMode(outputMode, c[0], c[1], c[2], c[3]), -1.f, 1.f);
		outputs[AUDIO_OUTPUT][s] = sample * 5.f;
		feedbackLight.setBrightnessSmooth(fabsf(sample), dt);

		blockPos = (blockPos + 1) % BLOCK;
	}

	lights[FEEDBACK_LIGHT] = feedbackLight.value;
}
