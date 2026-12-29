#include "plugin.hpp"
#include <FmDrumCore.h>  // Shared FM-drum voice (also used by the mod2-fm-drum firmware)

/*
	FMDrum — two-operator FM percussion voice.

	Port of firmwares/hagiwo-mod2/mod2-fm-drum/mod2-fm-drum.ino (HAGIWO Mod2, RP2350).

	Faithful to the Mod2 hardware: the button pages all three pots between two
	modes, and each mode keeps its own value for each pot. This matches the
	panel (3 pots, 1 button, 1 LED, 4 jacks):

		Mode 0  POT1 -> Pitch        POT2 -> Op ratio     POT3 -> Mod index (Mode 0)
		Mode 1  POT1 -> Decay        POT2 -> Ratio env    POT3 -> Mod index (Mode 1)

		BUTTON -> toggle Mode 0 / Mode 1
		LED    -> on in Mode 1 (off in Mode 0)
		IN1    -> trigger          IN2 -> accent (HIGH cuts -6 dB)
		CV     -> adds to the active mode's index (shares a pin with POT3 on hardware)
		OUT    -> audio

	Pickup: after a mode change, a knob does nothing until it takes over the
	value that the new mode keeps, so the sound never jumps. The rule is a copy
	of the firmware's mod2::checkPickup (Mod2Common), with its window of 0.05.
	A waiting knob takes over on the first reading that meets one of these
	tests:
	- the last reading was below (kept value - 0.05) and this reading is at or
	  above it (a move up across the near edge of the window);
	- the last reading was above (kept value + 0.05) and this reading is at or
	  below it (a move down across the near edge of the window);
	- this reading is less than 0.05 from the kept value.
	Each kept value has its own last reading. It starts at 0, and it changes
	only on a reading that does not take over. A mode change does not change
	it. So a knob can take over on the first reading after a mode change, if
	it moved past the new kept value since that value's last pickup. The
	firmware does the same. A Rack knob is not inverted, so the kept value is
	the knob position itself. The active mode is also selectable in the
	right-click menu.

	Two pickup differences from the firmware stay on purpose:
	- Both indexes persist. The firmware writes only the Mode 0 index to flash
	  and copies it to Mode 1 at boot. Rack saves both in the patch, because a
	  copy of the firmware here would throw away a value that the user set.
	- The CV is outside the pickup. On the hardware, POT3 and the CV jack share
	  pin A2, so the CV takes part in the pickup. In Rack the CV is a separate
	  input that adds to the index after the knob. CV in the pickup would
	  freeze the CV while a pickup waits.

	Deviation: knob directions are non-inverted (CW = more); the firmware inverts
	some pots. The FM synthesis is the shared sc::FmDrumCore core, identical to
	the firmware.

	License:
	MIT License, Copyright (c) 2026 Madelyn Yeary — see rack-plugins/LICENSE.md.
	Port of firmwares/hagiwo-mod2/mod2-fm-drum/mod2-fm-drum.ino, HAGIWO's CC0 1.0 firmware;
	CC0 places no conditions on derivative works.
*/

// One kept value with its pickup: a copy of the firmware's mod2::PickupParam
// (Mod2Common), with the value kept as the knob position.
struct Pickup {
	float value;         // kept value, as a knob position 0..1
	float target = 0.f;  // value to pick up after a mode change
	bool active = false; // true while the pickup waits
	float last = 0.f;    // last knob reading while the pickup waited

	Pickup(float v) : value(v) {}
};

// The firmware's PICKUP_THRESHOLD.
static const float kPickupThreshold = 0.05f;

// A copy of the firmware's mod2::checkPickup (Mod2Common). Mod2Common
// includes Arduino.h, so this module cannot include it. Returns true when
// the knob may set the value.
static bool checkPickup(Pickup& p, float knob, float threshold) {
	if (!p.active) return true;
	const bool fromBelow = (p.last < p.target - threshold) && (knob >= p.target - threshold);
	const bool fromAbove = (p.last > p.target + threshold) && (knob <= p.target + threshold);
	if (fromBelow || fromAbove || std::fabs(knob - p.target) < threshold) {
		p.active = false;
		return true;
	}
	p.last = knob;
	return false;
}

// One physical knob that keeps two values (Mode 0 = a, Mode 1 = b), each with
// its own pickup, so toggling modes never jumps the parameter.
struct DualKnob {
	Pickup a, b;

	DualKnob(float a0 = 0.5f, float b0 = 0.5f) : a(a0), b(b0) {}

	// Arm the pickup of the mode just switched to. As in the firmware, this
	// sets only the target and the active flag; the last reading stays.
	void arm(bool mode1) {
		Pickup& p = mode1 ? b : a;
		p.target = p.value;
		p.active = true;
	}

	// Feed the live knob position. The active mode's value follows the knob
	// once its pickup takes over.
	void update(float knob, bool mode1) {
		Pickup& p = mode1 ? b : a;
		if (checkPickup(p, knob, kPickupThreshold)) p.value = knob;
	}

	// Take over both pickups (after a patch load).
	void takeOver() { a.active = b.active = false; }
};

struct FMDrum : Mod2Module {
	enum ParamId {
		KNOB1_PARAM,  // Pitch (Mode 0) / Decay (Mode 1)
		KNOB2_PARAM,  // Op ratio (Mode 0) / Ratio env (Mode 1)
		KNOB3_PARAM,  // Mod index (Mode 0) / Mod index (Mode 1)
		MODE_PARAM,   // button — toggles mode
		PARAMS_LEN
	};
	enum InputId {
		TRIG_INPUT,     // IN1
		ACCENT_INPUT,   // IN2 (HIGH = -6 dB)
		INDEX_CV_INPUT, // CV (shared with POT3 on hardware)
		INPUTS_LEN
	};
	enum OutputId {
		AUDIO_OUTPUT,   // OUT
		OUTPUTS_LEN
	};
	enum LightId {
		MODE_LIGHT,     // on in Mode 1
		LIGHTS_LEN
	};

	// Voice state lives in the shared core (same synthesis as the firmware).
	sc::FmDrumCore core;

	dsp::SchmittTrigger gateTrigger;
	dsp::BooleanTrigger modeButton;

	bool mode1 = false;                  // false = Mode 0, true = Mode 1
	DualKnob knob1{0.15f, 0.5f};         // pitch / decay
	DualKnob knob2{0.2f, 0.f};           // op ratio / ratio env
	DualKnob knob3{0.3f, 0.3f};          // mod index / mod index

	FMDrum() {
		config(PARAMS_LEN, INPUTS_LEN, OUTPUTS_LEN, LIGHTS_LEN);
		configParam(KNOB1_PARAM, 0.f, 1.f, 0.15f, "Pitch / Decay");
		configParam(KNOB2_PARAM, 0.f, 1.f, 0.2f, "Op ratio / Ratio env");
		configParam(KNOB3_PARAM, 0.f, 1.f, 0.3f, "Modulation index (one value per mode)");
		configButton(MODE_PARAM, "Mode (off = Pitch/Ratio/Index, on = Decay/RatioEnv/Index)");

		configInput(TRIG_INPUT, "IN1 trigger");
		configInput(ACCENT_INPUT, "Accent (-6 dB when high)");
		configInput(INDEX_CV_INPUT, "Mod index CV");
		configOutput(AUDIO_OUTPUT, "Audio");
	}

	// Sample knobs/CV/accent and start a new strike (firmware onTrigger() bake).
	void strike() {
		// The knob ranges live in the core. Mode 0 holds Pitch and Op ratio (knob*.a),
		// Mode 1 holds Decay and Ratio env (knob*.b). Each mode keeps its own index
		// (knob3), and the strike uses the index of the active mode.
		const float index = mode1 ? knob3.b.value : knob3.a.value;
		const sc::FmDrumParams p = sc::fmDrumMapParams(
			knob1.a.value, knob2.a.value, index, knob1.b.value, knob2.b.value,
			inputs[INDEX_CV_INPUT].getVoltage());
		const float accentLevel = sc::drumAccentGain(sc::drumAccentHigh(inputs[ACCENT_INPUT].getVoltage()));

		core.setParams(p.f0, p.opRatio, p.modIndex, p.decayRate, p.ratioEnv,
		                sc::kFmDrumIndexEnv, accentLevel);
		core.strike();
	}

	void onReset() override {
		core.reset();
		mode1 = false;
		knob1 = DualKnob{0.15f, 0.5f};
		knob2 = DualKnob{0.2f, 0.f};
		knob3 = DualKnob{0.3f, 0.3f};
	}

	void setMode(bool m) {
		if (m == mode1) return;
		mode1 = m;
		knob1.arm(mode1);
		knob2.arm(mode1);
		knob3.arm(mode1);
	}

	void process(const ProcessArgs& args) override {
		// Button toggles mode; the multiplexed knobs re-pickup their stored value.
		if (modeButton.process(params[MODE_PARAM].getValue() > 0.5f))
			setMode(!mode1);

		knob1.update(params[KNOB1_PARAM].getValue(), mode1);
		knob2.update(params[KNOB2_PARAM].getValue(), mode1);
		knob3.update(params[KNOB3_PARAM].getValue(), mode1);
		lights[MODE_LIGHT].setBrightness(mode1 ? 1.f : 0.f);

		// Fire on IN1 rising edge (the button is the mode toggle, not a trigger).
		if (gateTrigger.process(inputs[TRIG_INPUT].getVoltage(), 0.1f, 1.f))
			strike();

		// One sample from the shared core: audio in -1..1.
		const sc::FmDrumFrame f = core.process(args.sampleTime);
		outputs[AUDIO_OUTPUT].setVoltage(f.audio * 5.f); // -1..1 -> +/-5V (Vpp 10V)
	}

	json_t* dataToJson() override {
		json_t* root = json_object();
		json_object_set_new(root, "mode1", json_boolean(mode1));
		json_object_set_new(root, "pitch", json_real(knob1.a.value));
		json_object_set_new(root, "decay", json_real(knob1.b.value));
		json_object_set_new(root, "opRatio", json_real(knob2.a.value));
		json_object_set_new(root, "ratioEnv", json_real(knob2.b.value));
		json_object_set_new(root, "modIndexM0", json_real(knob3.a.value));
		json_object_set_new(root, "modIndexM1", json_real(knob3.b.value));
		mod2WritePanelStyle(root, panelStyle);
		return root;
	}

	void dataFromJson(json_t* root) override {
		if (json_t* j = json_object_get(root, "mode1")) mode1 = json_boolean_value(j);
		if (json_t* j = json_object_get(root, "pitch")) knob1.a.value = json_number_value(j);
		if (json_t* j = json_object_get(root, "decay")) knob1.b.value = json_number_value(j);
		if (json_t* j = json_object_get(root, "opRatio")) knob2.a.value = json_number_value(j);
		if (json_t* j = json_object_get(root, "ratioEnv")) knob2.b.value = json_number_value(j);
		// A patch saved before the index had one value per mode has no index
		// keys. Its one index is the saved KNOB3_PARAM value: Rack's
		// Module::fromJson() loads the params before it calls dataFromJson().
		// So that value goes into each mode that has no key, and an old patch
		// sounds the same in both modes.
		const float savedIndex = params[KNOB3_PARAM].getValue();
		json_t* m0 = json_object_get(root, "modIndexM0");
		json_t* m1 = json_object_get(root, "modIndexM1");
		knob3.a.value = m0 ? (float)json_number_value(m0) : savedIndex;
		knob3.b.value = m1 ? (float)json_number_value(m1) : savedIndex;
		mod2ReadPanelStyle(root, panelStyle);
		// Knob positions reflect the active mode; every pickup takes over on load.
		knob1.takeOver();
		knob2.takeOver();
		knob3.takeOver();
	}
};

struct FMDrumWidget : ModuleWidget {
	FMDrumWidget(FMDrum* module) {
		setModule(module);
		setMod2Panel(this, module, "res/mod2-fm-drum.svg");

		// 4 HP panel (19.8 mm): hole centres from the mod2-fm-drum KiCad faceplate
		// (panel-local mm, scripts/panels/tools/panel_map.py).
		addChild(createWidget<ScrewSilver>(Vec(box.size.x / 2 - RACK_GRID_WIDTH / 2, 0)));
		addChild(createWidget<ScrewSilver>(Vec(box.size.x / 2 - RACK_GRID_WIDTH / 2, RACK_GRID_HEIGHT - RACK_GRID_WIDTH)));

		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.03f, 21.70f)), module, FMDrum::KNOB1_PARAM));
		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.04f, 40.06f)), module, FMDrum::KNOB2_PARAM));
		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.04f, 58.42f)), module, FMDrum::KNOB3_PARAM));

		addParam(createParamCentered<VCVButton>(mm2px(Vec(5.19f, 78.57f)), module, FMDrum::MODE_PARAM));
		addChild(createLightCentered<MediumLight<GreenLight>>(mm2px(Vec(5.34f, 87.92f)), module, FMDrum::MODE_LIGHT));

		// Jacks: IN1 trigger (top-left), IN2 accent (top-right), OUT (bottom-left), CV (bottom-right).
		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(5.31f, 99.32f)), module, FMDrum::TRIG_INPUT));
		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(14.71f, 99.30f)), module, FMDrum::ACCENT_INPUT));
		addOutput(createOutputCentered<PJ301MPort>(mm2px(Vec(5.31f, 112.28f)), module, FMDrum::AUDIO_OUTPUT));
		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(14.71f, 112.28f)), module, FMDrum::INDEX_CV_INPUT));
	}

	void appendContextMenu(Menu* menu) override {
		FMDrum* m = dynamic_cast<FMDrum*>(module);
		assert(m);
		menu->addChild(new MenuSeparator);
		menu->addChild(createIndexSubmenuItem("Mode",
			{"0: Pitch / Ratio / Index", "1: Decay / RatioEnv / Index"},
			[=]() { return m->mode1 ? 1 : 0; },
			[=](int i) { m->setMode(i == 1); }));
		appendMod2PanelMenu(menu, module);
	}
};

Model* modelFMDrum = createModel<FMDrum, FMDrumWidget>("mod2-fm-drum");
