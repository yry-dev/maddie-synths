#include "plugin.hpp"
#include <DynamicsCore.h>  // Shared dynamics DSP (also used by mod2-dynamics firmware)

/*
	Dynamics — one-knob compressor + limiter (+ trigger ducker).

	Port of firmwares/hagiwo-mod2/mod2-dynamics/mod2-dynamics.ino (HAGIWO Mod2, RP2350).

	Mirrors the Mod2 hardware: 3 pots, 1 push button, 1 PWM LED, and the Mod2
	jack set (IN1, IN2, CV, OUT). For the Dynamics firmware:
		POT1 (A0) -> Amount (threshold + ratio + makeup swept together)
		POT2 (A1) -> Release (30 ms - 1 s; attack auto-scaled)
		POT3 (A2) -> unavailable on hardware (pin doubles as the audio input)
		BUTTON    -> mode: Compressor / Limiter / Ducker
		LED       -> gain-reduction meter (brighter = more GR)
		IN1       -> sidechain trigger (ducks the audio in Ducker mode)
		IN2       -> bypass gate (>1 V = dry)
		CV        -> AUDIO INPUT (sampled at the audio rate on hardware)
		OUT       -> audio output

	Deviations from hardware: the firmware's dry-blend and output-trim live on
	shift layers (hold BUTTON + turn POT1 / POT2) because POT3's pin is the
	audio input; here the physically-present-but-dead third knob becomes a
	proper parallel Mix control (the more musical of the two shift controls).
	Output trim is left at unity in Rack — the Amount curve already makes up
	the level, and Rack patches have headroom. The mode persists in the patch
	(firmware: flash).
	With no shift layer, the button changes the mode when it goes down; the
	firmware waits for the release of a short press, and it makes POT1 and
	POT2 pick up their old values after a shift turn. The LED only meters
	the gain reduction; the firmware also blinks the new mode's number on
	it. IN1 uses a Schmitt trigger (high above 1 V, low below 0.1 V) and IN2
	a voltage threshold (high above 1 V); the firmware reads both as digital
	pins. As on the firmware, the audio input goes through a DC blocker with
	an 11.67 Hz corner (sc::InputDcBlocker keeps that corner at every rate).

	License:
	MIT License, Copyright (c) 2026 Madelyn Yeary — see rack-plugins/LICENSE.md.
	Port of firmwares/hagiwo-mod2/mod2-dynamics/mod2-dynamics.ino, a maddie synths
	original for the HAGIWO Mod2 platform released under CC0 1.0; CC0 places
	no conditions on derivative works.
*/

struct Dynamics : Mod2Module {
	enum ParamId {
		AMOUNT_PARAM,
		RELEASE_PARAM,
		MIX_PARAM,
		MODE_PARAM,   // momentary button — cycles Compressor / Limiter / Ducker
		PARAMS_LEN
	};
	enum InputId {
		DUCK_INPUT,   // IN1 — sidechain trigger (Ducker mode)
		BYPASS_INPUT, // IN2 — bypass gate (>1 V = dry)
		AUDIO_INPUT,  // CV jack — audio in
		INPUTS_LEN
	};
	enum OutputId {
		AUDIO_OUTPUT, // OUT
		OUTPUTS_LEN
	};
	enum LightId {
		GR_LIGHT,
		LIGHTS_LEN
	};

	// Dynamics state lives in the shared core (same DSP as the firmware).
	sc::DynamicsCore core;
	sc::InputDcBlocker inputDc;  // the firmware's input DC blocker

	dsp::SchmittTrigger duckTrigger;
	dsp::BooleanTrigger modeButton;

	Dynamics() {
		config(PARAMS_LEN, INPUTS_LEN, OUTPUTS_LEN, LIGHTS_LEN);
		configParam(AMOUNT_PARAM, 0.f, 1.f, 0.3f, "Amount (glue → smash)", "%", 0.f, 100.f);
		configParam(RELEASE_PARAM, 0.f, 1.f, 0.4f, "Release (30 ms → 1 s)");
		configParam(MIX_PARAM, 0.f, 1.f, 0.f, "Parallel dry blend", "%", 0.f, 100.f);
		configButton(MODE_PARAM, "Mode (Compressor / Limiter / Ducker)");

		configInput(DUCK_INPUT, "IN1 sidechain trigger (ducks in Ducker mode)");
		configInput(BYPASS_INPUT, "IN2 bypass gate (>1 V = dry)");
		configInput(AUDIO_INPUT, "Audio");
		configOutput(AUDIO_OUTPUT, "Audio");

		configBypass(AUDIO_INPUT, AUDIO_OUTPUT);
		core.reset();
	}

	void onReset() override {
		inputDc.reset();
		core.reset();
		core.mode = sc::DYN_COMPRESSOR;
	}

	// The mode persists with the patch (the firmware stores it in flash).
	json_t* dataToJson() override {
		json_t* rootJ = json_object();
		json_object_set_new(rootJ, "dynamicsMode", json_integer(core.mode));
		mod2WritePanelStyle(rootJ, panelStyle);
		return rootJ;
	}

	void dataFromJson(json_t* rootJ) override {
		json_t* modeJ = json_object_get(rootJ, "dynamicsMode");
		if (modeJ)
			core.mode = (uint8_t)clamp((int)json_integer_value(modeJ), 0,
			                           sc::DYN_MODE_COUNT - 1);
		mod2ReadPanelStyle(rootJ, panelStyle);
	}

	void process(const ProcessArgs& args) override {
		if (modeButton.process(params[MODE_PARAM].getValue() > 0.5f))
			core.mode = (core.mode + 1) % sc::DYN_MODE_COUNT;

		// IN1 rising edge fires the ducker envelope (used in Ducker mode).
		if (duckTrigger.process(inputs[DUCK_INPUT].getVoltage(), 0.1f, 1.f))
			core.duckTrigger();

		// Same pot mappings as the firmware.
		core.amount = params[AMOUNT_PARAM].getValue();
		core.releaseSec = sc::dynamicsReleaseSec(params[RELEASE_PARAM].getValue());
		core.dryMix = params[MIX_PARAM].getValue();
		core.outTrim = 1.f;  // firmware's output-trim shift layer -> unity here

		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT].getVoltage() / 5.f, args.sampleTime);
		float out = core.process(in, args.sampleTime);

		// IN2 bypass gate: >1 V passes the dry input (firmware behaviour).
		if (inputs[BYPASS_INPUT].getVoltage() > 1.f)
			out = in;

		outputs[AUDIO_OUTPUT].setVoltage(clamp(out, -1.f, 1.f) * 5.f);

		// LED is a gain-reduction meter, as on hardware.
		lights[GR_LIGHT].setBrightness(core.ledLevel());
	}
};

struct DynamicsWidget : ModuleWidget {
	DynamicsWidget(Dynamics* module) {
		setModule(module);
		setMod2Panel(this, module, "res/mod2-dynamics.svg");
		// 4 HP Mod1/Mod2 panel — real hole centres (scripts/panels/tools/panel_map.py).
		addChild(createWidget<ScrewSilver>(Vec(box.size.x / 2 - RACK_GRID_WIDTH / 2, 0)));
		addChild(createWidget<ScrewSilver>(Vec(box.size.x / 2 - RACK_GRID_WIDTH / 2, RACK_GRID_HEIGHT - RACK_GRID_WIDTH)));

		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.03f, 21.7f)), module, Dynamics::AMOUNT_PARAM));
		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.04f, 40.06f)), module, Dynamics::RELEASE_PARAM));
		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.04f, 58.42f)), module, Dynamics::MIX_PARAM));
		addParam(createParamCentered<VCVButton>(mm2px(Vec(5.19f, 78.57f)), module, Dynamics::MODE_PARAM));
		addChild(createLightCentered<MediumLight<GreenLight>>(mm2px(Vec(5.34f, 87.92f)), module, Dynamics::GR_LIGHT));

		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(5.31f, 99.32f)), module, Dynamics::DUCK_INPUT));
		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(14.71f, 99.3f)), module, Dynamics::BYPASS_INPUT));
		addOutput(createOutputCentered<PJ301MPort>(mm2px(Vec(5.31f, 112.28f)), module, Dynamics::AUDIO_OUTPUT));
		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(14.71f, 112.28f)), module, Dynamics::AUDIO_INPUT));
	}

	void appendContextMenu(Menu* menu) override {
		appendMod2PanelMenu(menu, module);
	}
};

Model* modelDynamics = createModel<Dynamics, DynamicsWidget>("mod2-dynamics");
