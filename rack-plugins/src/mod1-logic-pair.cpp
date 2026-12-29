#include "plugin.hpp"
#include <LogicPairCore.h>  // Shared boolean-logic core (also used by mod1-logic-pair firmware)

/*
	LogicPair — dual boolean-logic gate processor.

	Port of firmwares/mod1-logic-pair/mod1-logic-pair.ino (Hagiwo for Mod1).

	Six logic modes (MODE knob, matching firmware's select6FromAdc):
		0  AND / NAND
		1  OR  / NOR
		2  XOR / XNOR
		3  COMPARE   (A>B gate on F3, B>A gate on F4)
		4  MAX / MIN (larger/smaller input level; a 0..5V input is 0..10V
		             out: the firmware writes a full-scale ADC reading
		             as full PWM output)
		5  FLIP-FLOP (T-type, toggled on rising edge per channel; an input
		             that is already high at start-up, at a reset or at a
		             switch into this mode is not a rising edge)

	This mirrors the Mod1 hardware: 3 pots, 1 PWM LED, and 4 flexible jacks.
		MODE   -> selects one of 6 logic operations
		IN A   -> offset pot for channel A (summed with F1 CV, like firmware POT_A)
		IN B   -> offset pot for channel B (summed with F2 CV, like firmware POT_B)
		F1     -> gate/CV input A (Schmitt trigger, combined with IN A offset)
		F2     -> gate/CV input B (Schmitt trigger, combined with IN B offset)
		F3     -> output A (gate 0/10V for boolean modes; analogue for MAX/MIN)
		F4     -> output B (complement/secondary output)
		LED    -> tracks output A brightness (matches firmware's OCR2B = outA)

	Input scale: the MOD1 ADC reads 0..5V as 0..1023, so 5V is full scale on
	each input. Each offset knob covers 0..5V, a gate reads high at 2.5V
	(the firmware's sum > 512), and COMPARE and MAX/MIN divide the pot + CV
	sum by 5V. The outputs are 0..10V.

	License:
	MIT License, Copyright (c) 2026 Madelyn Yeary — see rack-plugins/LICENSE.md.
	Port of firmwares/mod1-logic-pair/mod1-logic-pair.ino, HAGIWO's CC0 1.0 firmware;
	CC0 places no conditions on derivative works.
*/

struct LogicPair : Module {
	enum ParamId {
		MODE_PARAM,
		OFFSET_A_PARAM,
		OFFSET_B_PARAM,
		PARAMS_LEN
	};
	enum InputId {
		F1_INPUT,   // gate/CV input A
		F2_INPUT,   // gate/CV input B
		INPUTS_LEN
	};
	enum OutputId {
		F3_OUTPUT,  // logic result A
		F4_OUTPUT,  // logic result B
		OUTPUTS_LEN
	};
	enum LightId {
		OUT_A_LIGHT,
		LIGHTS_LEN
	};

	// Logic state lives in the shared core (same initial state as the firmware).
	sc::LogicPairCore core;

	// Schmitt triggers for the two gate inputs.
	dsp::SchmittTrigger schmittA;
	dsp::SchmittTrigger schmittB;

	LogicPair() {
		config(PARAMS_LEN, INPUTS_LEN, OUTPUTS_LEN, LIGHTS_LEN);
		configParam(MODE_PARAM, 0.f, 1.f, 0.f, "Logic mode (AND/NAND · OR/NOR · XOR/XNOR · COMPARE · MAX/MIN · FLIP-FLOP)");
		configParam(OFFSET_A_PARAM, 0.f, 1.f, 0.f, "Input A offset (summed with F1)");
		configParam(OFFSET_B_PARAM, 0.f, 1.f, 0.f, "Input B offset (summed with F2)");

		configInput(F1_INPUT, "F1 gate/CV A");
		configInput(F2_INPUT, "F2 gate/CV B");

		configOutput(F3_OUTPUT, "F3 output A");
		configOutput(F4_OUTPUT, "F4 output B");
	}

	void onReset() override {
		core.reset();
	}

	void process(const ProcessArgs& args) override {
		// Map mode knob (0..1) to one of 6 logic operations via shared selector.
		const uint8_t mode = sc::select6(params[MODE_PARAM].getValue());

		// Sum the offset pot (0..1 → 0..5V, the full scale of the MOD1 ADC)
		// with the CV jack. Mirrors the firmware's addClamp1023(rawPot, rawCV).
		const float combinedA = params[OFFSET_A_PARAM].getValue() * 5.f
		                        + inputs[F1_INPUT].getVoltage();
		const float combinedB = params[OFFSET_B_PARAM].getValue() * 5.f
		                        + inputs[F2_INPUT].getVoltage();

		// The core needs the sustained gate LEVEL, not an edge. SchmittTrigger::
		// process() returns true only on the low->high transition, so read the
		// held state via isHigh() instead. The upper threshold is the firmware's
		// midpoint (sum > 512 over 0..1023 = 2.5V on the 5V ADC). The lower
		// threshold is 2.0V: the firmware has no hysteresis, so the band is
		// narrow. A wide band would hold a slow CV high longer than the
		// hardware does. (Using process()'s return value here broke AND/OR/XOR.)
		schmittA.process(combinedA, 2.f, 2.5f);
		schmittB.process(combinedB, 2.f, 2.5f);
		const bool digitalA = schmittA.isHigh();
		const bool digitalB = schmittB.isHigh();

		// Normalised analogue levels (0..1) for COMPARE and MAX/MIN modes.
		// 5V is full scale: the firmware divides the sum by 1023.
		const float valA01 = clamp(combinedA / 5.f, 0.f, 1.f);
		const float valB01 = clamp(combinedB / 5.f, 0.f, 1.f);

		// Run the shared logic core.
		const sc::LogicPairResult out = core.step(digitalA, digitalB,
		                                            valA01, valB01, mode);

		// Scale 0..1 → 0..10V (gate modes snap to 0 or 10V; MAX/MIN is analogue,
		// so a 5V input gives 10V out).
		outputs[F3_OUTPUT].setVoltage(out.outA * 10.f);
		outputs[F4_OUTPUT].setVoltage(out.outB * 10.f);

		// LED tracks output A (matches firmware's OCR2B = outA).
		lights[OUT_A_LIGHT].setBrightness(out.outA);
	}
};

struct LogicPairWidget : ModuleWidget {
	LogicPairWidget(LogicPair* module) {
		setModule(module);
		setPanel(createPanel(asset::plugin(pluginInstance, "res/mod1-logic-pair.svg")));
		// 4 HP Mod1/Mod2 panel — real hole centres (scripts/panels/tools/panel_map.py).
		addChild(createWidget<ScrewSilver>(Vec(box.size.x / 2 - RACK_GRID_WIDTH / 2, 0)));
		addChild(createWidget<ScrewSilver>(Vec(box.size.x / 2 - RACK_GRID_WIDTH / 2, RACK_GRID_HEIGHT - RACK_GRID_WIDTH)));

		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.03f, 21.7f)), module, LogicPair::MODE_PARAM));
		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.04f, 40.06f)), module, LogicPair::OFFSET_A_PARAM));
		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.04f, 58.42f)), module, LogicPair::OFFSET_B_PARAM));
		addChild(createLightCentered<MediumLight<GreenLight>>(mm2px(Vec(5.34f, 87.92f)), module, LogicPair::OUT_A_LIGHT));

		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(5.31f, 99.32f)), module, LogicPair::F1_INPUT));
		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(14.71f, 99.3f)), module, LogicPair::F2_INPUT));
		addOutput(createOutputCentered<PJ301MPort>(mm2px(Vec(5.31f, 112.28f)), module, LogicPair::F3_OUTPUT));
		addOutput(createOutputCentered<PJ301MPort>(mm2px(Vec(14.71f, 112.28f)), module, LogicPair::F4_OUTPUT));
	}
};

Model* modelLogicPair = createModel<LogicPair, LogicPairWidget>("mod1-logic-pair");
