#include "web_module.h"
#include <BraidsCore.h>  // Shared Tiny Braids rules (also used by the firmware and the Rack module)

/*
	Tiny Braids web module: Mutable Instruments Braids macro-oscillator. 48
	synthesis engines behind one Timbre and Morph knob pair, with 1 V/oct pitch
	and a trigger input.

	This glue file mirrors rack-plugins/src/mod2-braids.cpp. The oscillator is
	braids::MacroOscillator from the external Mutable Instruments BRAIDS
	library; the rules around it (the engine classes, the envelope of the
	continuous engines, the knob mapping) live in BraidsCore.h. This file owns
	only the web module's I/O. When the Rack module's process() changes,
	change this file to match.

	Indices of the fixed interface (web_module.h). The JSON file beside this one
	gives the same list with names, defaults and panel positions:
		control 0  TIMBRE_CONTROL   -> Timbre
		control 1  MORPH_CONTROL    -> Morph / colour
		control 2  PITCH_CONTROL    -> Pitch, MIDI notes 24..64
		control 3  ENGINE_CONTROL   -> Button: next engine
		setting 0                   -> Engine (48 choices)
		setting 1                   -> Trigger jack (free-run / envelope)
		input 0    TRIG_INPUT       -> Trigger / gate
		input 1    IN2_INPUT        -> unused, as in the Rack module; the JSON
		                               leaves it out
		input 2    CV_INPUT         -> 1 V/oct pitch
		output 0   AUDIO_OUTPUT     -> audio, +/-5 V
		light 0    GATE_LIGHT       -> Gate

	Build note: this file needs the external Mutable Instruments BRAIDS and
	STMLIB libraries (poetaster/arduinoMI packaging), which this repo does not
	vendor. See README.md, "MOD2 Braids / Tides". The root Makefile finds them
	through MI_LIB_DIR; CI fetches them at the commits pinned in
	.github/mi-libs.env. A wasm file is one compilation unit, so this file
	also includes the library bodies (stmlib_all.cpp and braids_all.cpp), as
	rack-plugins/src/mi-libs.cpp does for the Rack plugin. The library uses no
	heap, so the wasm still needs no allocator and imports nothing.

	Divergences: the web module copies the Rack module's control set, so every
	divergence from the firmware that the Rack module's header lists applies
	here too (the knob sets a base pitch and CV is 1 V/oct on top; the button
	steps forward only and the Engine setting lists all 48 engines; a
	continuous engine can free-run). The web module adds these:

	- The web module shows the labeled panel only.
	- A web module has no "connected" state for a jack. The Rack module lets
	  the continuous engines free-run at full level while IN1 has no cable,
	  and puts the firmware's attack and release envelope on them when a
	  cable goes in. Here the Trigger jack setting does the cable's job:
	  "Free-run" is the empty jack, and "Envelope" is the cable. The
	  percussive engines and the two vowel engines read IN1 in both states,
	  as in Rack.
	- The settings do not persist. A web module has no saved state, so it
	  starts at the Rack module's defaults on each load.
	- wm_reset() also clears the button state and the LED. Rack's onReset()
	  resets the oscillator, the engine, the gate memory and the envelope.
	- The button acts once per block of 128 samples (about 3 ms at 48 kHz),
	  not once per sample. The knobs and the jacks are read once per block of
	  32 samples, as in the Rack module.

	License:
	GNU General Public License v3.0 for the firmware this web module stands
	for: the MOD2 port of Mutable Instruments Braids, (c) 2025
	blueprint@poetaster.de. The notice lives at
	firmwares/hagiwo-mod2/mod2-braids/LICENSE.md, and the page shows that
	credit and license beside the web module.

	The wasm file built from this glue holds BraidsCore.h, whose engine
	classes and envelope come from that GPLv3 firmware, so the wasm file as a
	whole is under GPLv3. It also holds the Mutable Instruments Braids and
	stmlib sources, Copyright (c) Émilie Gillet, MIT License, compiled from
	the external poetaster/arduinoMI packaging.

	The glue in this file is also GNU General Public License v3.0, Copyright
	(c) 2026 Madelyn Yeary, because it includes BraidsCore.h. The full text is
	at LICENSES/GPL-3.0.txt in the repo root.
*/

#if !__has_include(<braids/macro_oscillator.h>)
#error "The mod2-braids web module needs the external Mutable Instruments BRAIDS/STMLIB libraries (poetaster/arduinoMI). See README.md 'MOD2 Braids / Tides'. Install them, or pass MI_LIB_DIR=<folder> to make."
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
#include <BRAIDS.h>
#include <stmlib_all.cpp>
#include <braids_all.cpp>
#pragma clang diagnostic pop

// poetaster's arduinoMI packaging comments out Settings::CheckPaques() (it
// needs the STM32 EEPROM storage layer), but Settings::Init() still calls
// it, so the library leaves the symbol undefined. Supply the body, as
// rack-plugins/src/mi-libs.cpp does: the marquee easter egg stays off.
namespace braids {
void Settings::CheckPaques() {
	paques_ = false;
}
}  // namespace braids

// BraidsCore.h names the library's engines by number; fail the build if they move.
SC_BRAIDS_ASSERT_SHAPES(braids);

namespace {

enum ControlId { TIMBRE_CONTROL, MORPH_CONTROL, PITCH_CONTROL, ENGINE_CONTROL, CONTROLS_LEN };
enum SettingId { ENGINE_SETTING, TRIGGER_JACK_SETTING, SETTINGS_LEN };
enum InputId { TRIG_INPUT, IN2_INPUT, CV_INPUT, INPUTS_LEN };
enum OutputId { AUDIO_OUTPUT, OUTPUTS_LEN };
enum LightId { GATE_LIGHT, LIGHTS_LEN };

// The Trigger jack setting (see the header comment on the connected state).
enum TriggerJack { TRIGGER_FREE_RUN, TRIGGER_ENVELOPE, TRIGGER_JACK_LEN };

// Same block size as the firmware and the Rack module.
constexpr int BLOCK = sc::kBraidsBlockSize;

braids::MacroOscillator osc;
int16_t buffer[BLOCK] = {};
uint8_t syncBuffer[BLOCK] = {};
int blockPos = 0;

int engine = 0;  // braids::MacroOscillatorShape index; the firmware boots at 0 (CSAW)
int triggerJack = TRIGGER_FREE_RUN;
bool lastGate = false;
// The firmware's per-block attack and release envelope for continuous engines.
sc::BraidsEnvelope env;

wm::BooleanTrigger engineButton;
wm::SmoothLight gateLight;

// Defaults match the Rack module's config*() defaults.
float controls[CONTROLS_LEN] = {0.5f, 0.5f, 0.5f, 0.f};
float sampleRate = 48000.f;
float dt = 1.f / 48000.f;

float inputs[INPUTS_LEN][WM_BLOCK];
float outputs[OUTPUTS_LEN][WM_BLOCK];
float lights[LIGHTS_LEN];

int clampi(int x, int lo, int hi) {
	return x < lo ? lo : (x > hi ? hi : x);
}

// Same init sequence as the firmware and the Rack module: zero the object,
// then Init() with the render rate, so pitch tracks at any sample rate.
void initOsc() {
	// The cast tells the compiler that the zero fill of a class is meant.
	memset(static_cast<void*>(&osc), 0, sizeof(osc));
	osc.Init(sampleRate);
}

// The Rack module's renderBlock(), reading the jacks at sample `s`.
void renderBlock(int s) {
	// Pitch: knob MIDI 24..64 plus 1 V/oct CV, in Braids' pitch units.
	osc.set_pitch(sc::braidsPitch(controls[PITCH_CONTROL], inputs[CV_INPUT][s]));

	const int shape = sc::braidsClampEngine(engine);
	osc.set_shape(static_cast<braids::MacroOscillatorShape>(shape));

	osc.set_parameters(sc::braidsParam(controls[TIMBRE_CONTROL]), sc::braidsParam(controls[MORPH_CONTROL]));

	// Trigger edge detection (the same as the firmware).
	const bool gateConnected = triggerJack == TRIGGER_ENVELOPE;
	const bool gate = inputs[TRIG_INPUT][s] >= 1.f;
	const bool triggerFlag = gate && !lastGate;
	const bool triggerRelease = !gate && lastGate;
	lastGate = gate;

	// Engine classes: the same rule as the firmware's updateBraidsAudio().
	const sc::BraidsEngineClass engineClass = sc::braidsEngineClass(shape);

	if (engineClass == sc::BRAIDS_ENGINE_PERCUSSIVE) {
		if (triggerFlag) osc.Strike();
		osc.Render(syncBuffer, buffer, BLOCK);
	} else if (engineClass == sc::BRAIDS_ENGINE_GATED) {
		if (triggerFlag) osc.Strike();
		memset(syncBuffer, gate ? 0xFF : 0x00, BLOCK);
		osc.Render(syncBuffer, buffer, BLOCK);
	} else {
		// Continuous engines. The firmware ties an attack and release
		// envelope to the trigger, so they are silent until fired. With the
		// Trigger jack setting on Free-run the envelope does not apply, as
		// with no cable in the Rack module's Trigger jack.
		if (triggerFlag) {
			osc.Strike();  // reset phase
			env.open();
		} else if (triggerRelease) {
			env.close();
		}
		// Same per-block steps as the firmware (about 67 ms attack and 670 ms
		// release at 48 kHz).
		const float envLevel = env.step();

		osc.Render(syncBuffer, buffer, BLOCK);

		if (gateConnected) {
			for (int i = 0; i < BLOCK; i++) buffer[i] = (int16_t) (buffer[i] * envLevel);
		}
	}
}

}  // namespace

void wm_init(float sr) {
	sampleRate = sr > 0.f ? sr : 48000.f;
	dt = 1.f / sampleRate;
	wm_reset();
}

void wm_reset() {
	initOsc();
	engine = 0;
	triggerJack = TRIGGER_FREE_RUN;
	lastGate = false;
	env.reset();
	blockPos = 0;
	memset(buffer, 0, sizeof(buffer));
	memset(syncBuffer, 0, sizeof(syncBuffer));
	engineButton.reset();
	gateLight.reset();
	lights[GATE_LIGHT] = 0.f;
}

void wm_set_control(int i, float v01) {
	if (i < 0 || i >= CONTROLS_LEN) return;
	// wm::clamp turns a NaN into 1, so a NaN on a knob does not reach the
	// oscillator.
	controls[i] = wm::clamp(v01, 0.f, 1.f);
}

void wm_set_setting(int i, int v) {
	if (i == ENGINE_SETTING) engine = sc::braidsClampEngine(v);
	if (i == TRIGGER_JACK_SETTING) triggerJack = clampi(v, 0, TRIGGER_JACK_LEN - 1);
}

int wm_get_setting(int i) {
	if (i == ENGINE_SETTING) return engine;
	if (i == TRIGGER_JACK_SETTING) return triggerJack;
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

	// Engine button: step to the next engine and wrap (the firmware's short
	// press). Controls are constant across a block, so the edge test runs once
	// per block.
	if (engineButton.process(controls[ENGINE_CONTROL] > 0.5f)) engine = sc::braidsNextEngine(engine);

	for (int s = 0; s < n; s++) {
		if (blockPos == 0) renderBlock(s);

		// int16 engine output -> +/-5 V.
		outputs[AUDIO_OUTPUT][s] = buffer[blockPos] * (5.f / 32768.f);
		gateLight.setBrightnessSmooth(lastGate ? 1.f : 0.f, dt);

		blockPos = (blockPos + 1) % BLOCK;
	}

	lights[GATE_LIGHT] = gateLight.value;
}
