#include "web_module.h"
#include <TriggerBurstCore.h>  // Shared burst core (also used by the firmware and the Rack module)

/*
	Trig Burst web module: each trigger or button press fires a burst of 1 to
	16 triggers, spaced by a division of the internal or external clock.

	This glue file mirrors rack-plugins/src/mod1-trigger-burst.cpp. The burst
	state machine and the knob mapping live in sc::TriggerBurstCore and
	sc::triggerBurstMapParams; this file owns only the web module's I/O and
	the clock-period measurement that the Rack module and the firmware keep
	outside the core. When the Rack module's process() changes, change this
	file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  NUM_CONTROL      -> Burst count (1, 3, 4, 6, 8, 16)
		control 1  DIV_CONTROL      -> Clock division (/2, /3, /4, /6, /8, /16)
		control 2  CLOCK_CONTROL    -> Internal BPM (80..280); fully left
		                               (below 50/1023) uses the F1 clock
		control 3  MANUAL_CONTROL   -> Manual burst, a momentary button
		input 0    F1_INPUT         -> External clock: the module measures
		                               its period (the mean of the last three)
		input 1    F2_INPUT         -> Trigger: starts a burst on a rising
		                               edge
		input 2    F3_INPUT         -> Burst-count CV, 0..5 V adds to Burst
		                               count
		output 0   F4_OUTPUT        -> Triggers, 5 ms pulses of 10 V
		light 0    GATE_LIGHT       -> On while the output is high

	There are no settings: the Rack module has no right-click menu items.

	Clock measurement: the Rack module and the firmware both measure the F1
	clock period outside the core (the firmware calls it hardware I/O). This
	file copies the Rack module's version: count the seconds since the last
	edge (never a growing total, which loses float precision in minutes), on
	each rising edge store that count, and use the mean of the last three.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too. The web module adds these:

	- wm_reset() also clears the triggers and the button state.
	- Controls change once per block (128 samples, about 3 ms at 48 kHz), not
	  once per sample, and the LED changes once per block too. The jacks are
	  still read sample by sample, so a trigger lands on the right sample. The
	  Manual burst button acts on the first sample of a block.
	- Rack never holds a NaN param. Here a NaN control goes back to its
	  default, so it cannot reach the core.

	License:
	CC0 1.0 Universal for the engine: the original Trigger Burst firmware is by
	HAGIWO, and HAGIWO dedicated it to the public domain. The notice lives at
	firmwares/hagiwo-mod1/mod1-trigger-burst/LICENSE.md. The wasm file built
	from this glue contains the engine, so the page shows that credit and
	license beside the web module.

	The glue in this file is MIT License, Copyright (c) 2026 Madelyn Yeary, see
	rack-plugins/LICENSE.md.
*/

namespace {

// External clock threshold: the firmware's `potValue < 50` out of 1023.
constexpr float kExtClkThreshold = 50.0f / 1023.0f;

// The count of seconds since the last F1 edge stops here, as in the Rack
// module, so it stays a small float.
constexpr float kMaxExtClkGapSec = 60.0f;

enum ControlId { NUM_CONTROL, DIV_CONTROL, CLOCK_CONTROL, MANUAL_CONTROL, CONTROLS_LEN };
enum InputId { F1_INPUT, F2_INPUT, F3_INPUT, INPUTS_LEN };
enum OutputId { F4_OUTPUT, OUTPUTS_LEN };
enum LightId { GATE_LIGHT, LIGHTS_LEN };

sc::TriggerBurstCore burst;

wm::SchmittTrigger trigIn;
wm::SchmittTrigger extClkIn;
wm::BooleanTrigger manualBtn;

// External clock period: the mean of the last 3 intervals, as in the Rack
// module and the firmware.
float extClkPeriods[3] = {0.f, 0.f, 0.f};
int extClkIdx = 0;
float sinceExtClk = 0.f;  // seconds since the last F1 edge (or reset)
float extClkPeriodSec = 0.f;

// Defaults match the Rack module's config*() defaults: 4 triggers, /4, 180
// BPM. wm_set_control() puts a control back to its default when it gets a
// NaN.
constexpr float CONTROL_DEFAULT[CONTROLS_LEN] = {0.5f, 0.5f, 0.5f, 0.f};
float controls[CONTROLS_LEN] = {0.5f, 0.5f, 0.5f, 0.f};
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
	burst.reset();
	extClkPeriods[0] = extClkPeriods[1] = extClkPeriods[2] = 0.f;
	extClkIdx = 0;
	sinceExtClk = 0.f;
	extClkPeriodSec = 0.f;
	trigIn.reset();
	extClkIn.reset();
	manualBtn.reset();
	lights[GATE_LIGHT] = 0.f;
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

	const float divNorm = controls[DIV_CONTROL];
	const float clockNorm = controls[CLOCK_CONTROL];

	// Clock source: the firmware's potValue < 50 threshold.
	const bool useExternal = (clockNorm < kExtClkThreshold);

	// Manual burst button: the edge test runs once per block, and the press
	// acts on the first sample.
	bool btnPress = manualBtn.process(controls[MANUAL_CONTROL] > 0.5f);

	bool gateOn = false;
	for (int s = 0; s < n; s++) {
		sinceExtClk += dt;
		if (sinceExtClk > kMaxExtClkGapSec) sinceExtClk = kMaxExtClkGapSec;

		// External clock period measurement.
		if (extClkIn.process(inputs[F1_INPUT][s], 0.1f, 1.f)) {
			const float period = sinceExtClk;
			sinceExtClk = 0.f;
			if (period > 0.f) {
				extClkPeriods[extClkIdx] = period;
				extClkIdx = (extClkIdx + 1) % 3;
				const float sum = extClkPeriods[0] + extClkPeriods[1] + extClkPeriods[2];
				extClkPeriodSec = sum / 3.f;
			}
		}

		// Burst count: knob + F3 CV (0..5 V -> 0..1), summed and clamped.
		// wm::clamp turns a NaN into the top of the range, as Rack's clamp()
		// does.
		const float numNorm = wm::clamp(controls[NUM_CONTROL] + inputs[F3_INPUT][s] / 5.f, 0.f, 1.f);

		const sc::TriggerBurstParams p = sc::triggerBurstMapParams(numNorm, divNorm, clockNorm);

		const float clockPeriodSec = (useExternal && extClkPeriodSec > 0.f) ? extClkPeriodSec : 60.f / p.bpm;

		// Trigger detection.
		const bool trigRose = trigIn.process(inputs[F2_INPUT][s], 0.1f, 1.f);

		// Advance the burst core.
		const sc::TriggerBurstResult r =
			burst.process(dt, trigRose || btnPress, p.numTriggers, p.divRatio, clockPeriodSec);
		btnPress = false;

		outputs[F4_OUTPUT][s] = r.gateOn ? 10.f : 0.f;
		gateOn = r.gateOn;
	}

	// The LED follows the output, read at the end of the block.
	if (n > 0) lights[GATE_LIGHT] = gateOn ? 1.f : 0.f;
}
