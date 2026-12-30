#include "plugin.hpp"
#include <ReverseDelayCore.h>  // Shared reverse-delay DSP (also used by mod2-reverse-delay firmware)

/*
	Reverse Delay — classic ambient reverse echo.

	Port of firmwares/hagiwo-mod2/mod2-reverse-delay/mod2-reverse-delay.ino (HAGIWO Mod2, RP2350).

	Mirrors the Mod2 hardware: 3 pots, 1 push button, 1 PWM LED, and the Mod2
	jack set (IN1, IN2, CV, OUT). For the Reverse Delay firmware:
		POT1 (A0) -> Chunk time (100 ms - 2 s) / clock division when clocked
		POT2 (A1) -> Feedback (0 - 95%, re-reversing)
		POT3 (A2) -> unavailable on hardware (pin doubles as the audio input)
		BUTTON    -> mode: Reverse / Alternating / Octave-up reverse
		LED       -> ramps up across each reverse sweep (visualises the swell)
		IN1       -> clock in (chunk locks to musical divisions of the period)
		IN2       -> direction-flip gate (>1 V = forward "normal delay" pockets)
		CV        -> AUDIO INPUT (sampled at the audio rate on hardware)
		OUT       -> audio output

	Deviations from hardware: the firmware's wet/dry lives on a shift layer
	(hold BUTTON + turn POT1) because POT3's pin is the audio input; here the
	physically-present-but-dead third knob becomes a proper Mix control. The
	firmware's other shift layer (BUTTON + POT2 = "swell", the shape of the
	blend between overlapping chunks) has no free knob, so it is exposed on the right-click context menu (default
	0.35, as on the firmware); the button's long-press tap-tempo is dropped
	(patch a clock into IN1 instead). The mode and the swell persist in the
	patch (firmware: flash, with the mix).
	With no shift layer, the button changes the mode when it goes down; the
	firmware waits for the release of a press shorter than 600 ms, and it
	makes POT1 and POT2 pick up their old values after a shift turn. The LED
	only ramps with the sweep; the firmware also blinks the new mode's number
	(1 to 3 flashes) on it.
	IN1 and IN2 are digital pins on the hardware. Here IN1 is a Schmitt
	trigger (high above 1 V, low below 0.1 V) and IN2 is high above 1 V.
	The chunk follows the IN1 clock by the firmware's rule: two edges less
	than 2 s apart give a period, and POT1 takes over again when the last
	edge is 4 periods old or 2 s old. Here the clock also lets go at once
	when the cable is pulled out, and a clock that comes back takes over at
	its second edge; the firmware takes the pause as a period at the first
	edge. Rack counts a period from edge to edge; the firmware's interrupt
	does not count the sample of the edge, so its periods are one sample
	(27 µs at 36,621 Hz) shorter. After a pause of 2 s or more, the next
	edge only starts a new count here; the firmware's old period leads
	again.
	As on the firmware, the audio input goes through a DC blocker with an
	11.67 Hz corner (sc::InputDcBlocker keeps that corner at every rate). The
	reverse buffer holds 4 s at Rack's engine rate (the firmware's holds 4 s
	at 36,621 Hz), so the full 2 s chunk is available at any sample rate.

	License:
	MIT License, Copyright (c) 2026 Madelyn Yeary — see rack-plugins/LICENSE.md.
	Port of firmwares/hagiwo-mod2/mod2-reverse-delay/mod2-reverse-delay.ino, a
	maddie synths original for the HAGIWO Mod2 platform released under CC0 1.0;
	CC0 places no conditions on derivative works.
*/

struct ReverseDelay : Mod2Module {
	enum ParamId {
		TIME_PARAM,
		FEEDBACK_PARAM,
		MIX_PARAM,
		MODE_PARAM,   // momentary button — cycles Reverse / Alternating / Octave
		PARAMS_LEN
	};
	enum InputId {
		CLOCK_INPUT,  // IN1 — clock sync
		FLIP_INPUT,   // IN2 — direction-flip gate (>1 V = forward pockets)
		AUDIO_INPUT,  // CV jack — audio in
		INPUTS_LEN
	};
	enum OutputId {
		AUDIO_OUTPUT, // OUT
		OUTPUTS_LEN
	};
	enum LightId {
		SWEEP_LIGHT,
		LIGHTS_LEN
	};

	// Reverse-delay state lives in the shared core (same DSP as the firmware).
	sc::ReverseDelayCore core;
	sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
	std::vector<int16_t> arena;

	dsp::SchmittTrigger clockTrigger;
	dsp::BooleanTrigger modeButton;
	// The firmware's clock rule. It counts whole samples, as the firmware
	// does: a float sum of sampleTime drifts (2 ms on a 1.99 s period at
	// 48 kHz). See sc::ClockFollower.
	sc::ClockFollower clock;
	float swell = 0.35f;      // blend between chunks (firmware: BUTTON + POT2)

	ReverseDelay() {
		config(PARAMS_LEN, INPUTS_LEN, OUTPUTS_LEN, LIGHTS_LEN);
		configParam(TIME_PARAM, 0.f, 1.f, 0.5f, "Chunk time (100 ms → 2 s; clocked: division)");
		configParam(FEEDBACK_PARAM, 0.f, 1.f, 0.4f, "Feedback", "%", 0.f, 95.f);
		configParam(MIX_PARAM, 0.f, 1.f, 0.5f, "Wet/dry mix", "%", 0.f, 100.f);
		configButton(MODE_PARAM, "Mode (Reverse / Alternating / Octave-up)");

		configInput(CLOCK_INPUT, "IN1 clock (locks chunk time to musical divisions)");
		configInput(FLIP_INPUT, "IN2 direction-flip gate (>1 V = forward pockets)");
		configInput(AUDIO_INPUT, "Audio");
		configOutput(AUDIO_OUTPUT, "Audio");

		configBypass(AUDIO_INPUT, AUDIO_OUTPUT);
		updateArena(APP->engine->getSampleRate());
	}

	// The int16 arena mirrors the firmware's SRAM buffer (2 x max chunk, since
	// reversed reads reach ~2x the chunk time behind the write head), sized for
	// the engine rate so the full 2 s chunk is always available.
	void updateArena(float fs) {
		const uint32_t n = (uint32_t)(2.f * sc::kReverseMaxChunkSec * fs) + 16;
		if (arena.size() != n) {
			arena.assign(n, 0);
			core.init(arena.data(), n);
		}
	}

	void onSampleRateChange(const SampleRateChangeEvent& e) override {
		updateArena(e.sampleRate);
		// A period counted in samples at the old rate would set a wrong chunk
		// until the next edge.
		clock.reset();
	}

	void onReset() override {
		inputDc.reset();
		core.reset();
		clock.reset();
		core.mode = sc::REVDLY_REVERSE;
		swell = 0.35f;
	}

	// Mode + swell persist with the patch (the firmware stores them in flash).
	json_t* dataToJson() override {
		json_t* rootJ = json_object();
		json_object_set_new(rootJ, "reverseMode", json_integer(core.mode));
		json_object_set_new(rootJ, "swell", json_real(swell));
		mod2WritePanelStyle(rootJ, panelStyle);
		return rootJ;
	}

	void dataFromJson(json_t* rootJ) override {
		json_t* modeJ = json_object_get(rootJ, "reverseMode");
		if (modeJ)
			core.mode = (uint8_t)clamp((int)json_integer_value(modeJ), 0,
			                           sc::REVDLY_MODE_COUNT - 1);
		json_t* swellJ = json_object_get(rootJ, "swell");
		if (swellJ)
			swell = clamp((float)json_real_value(swellJ), 0.f, 1.f);
		mod2ReadPanelStyle(rootJ, panelStyle);
	}

	void process(const ProcessArgs& args) override {
		if (modeButton.process(params[MODE_PARAM].getValue() > 0.5f))
			core.mode = (core.mode + 1) % sc::REVDLY_MODE_COUNT;

		// IN1 = clock sync: the time knob picks a musical ratio of the
		// measured period, as on hardware. Two edges less than 2 s apart
		// give a period (firmware).
		bool clocked = false;
		if (inputs[CLOCK_INPUT].isConnected()) {
			const bool edge = clockTrigger.process(inputs[CLOCK_INPUT].getVoltage(), 0.1f, 1.f);
			clocked = clock.process(edge, (uint32_t)(sc::kReverseMaxChunkSec * args.sampleRate));
		}
		else {
			clock.reset();
		}

		const float timeKnob = params[TIME_PARAM].getValue();
		if (clocked)
			core.chunkSec = clamp((float)clock.period * args.sampleTime * sc::reverseClockRatio(timeKnob),
			                      sc::kReverseMinChunkSec, sc::kReverseMaxChunkSec);
		else
			core.chunkSec = sc::reverseChunkSec(timeKnob);

		core.feedback = sc::reverseFeedback(params[FEEDBACK_PARAM].getValue());
		core.wet = params[MIX_PARAM].getValue();
		core.swell = swell;
		core.flip = inputs[FLIP_INPUT].getVoltage() > 1.f;

		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT].getVoltage() / 5.f, args.sampleTime);
		const float out = core.process(in, args.sampleTime);
		outputs[AUDIO_OUTPUT].setVoltage(clamp(out, -1.f, 1.f) * 5.f);

		// LED ramps up across each reverse sweep, as on hardware.
		lights[SWEEP_LIGHT].setBrightness(core.ledLevel());
	}
};

struct ReverseDelayWidget : ModuleWidget {
	ReverseDelayWidget(ReverseDelay* module) {
		setModule(module);
		setMod2Panel(this, module, "res/mod2-reverse-delay.svg");
		// 4 HP Mod1/Mod2 panel — real hole centres (scripts/panels/tools/panel_map.py).
		addChild(createWidget<ScrewSilver>(Vec(box.size.x / 2 - RACK_GRID_WIDTH / 2, 0)));
		addChild(createWidget<ScrewSilver>(Vec(box.size.x / 2 - RACK_GRID_WIDTH / 2, RACK_GRID_HEIGHT - RACK_GRID_WIDTH)));

		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.03f, 21.7f)), module, ReverseDelay::TIME_PARAM));
		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.04f, 40.06f)), module, ReverseDelay::FEEDBACK_PARAM));
		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.04f, 58.42f)), module, ReverseDelay::MIX_PARAM));
		addParam(createParamCentered<VCVButton>(mm2px(Vec(5.19f, 78.57f)), module, ReverseDelay::MODE_PARAM));
		addChild(createLightCentered<MediumLight<GreenLight>>(mm2px(Vec(5.34f, 87.92f)), module, ReverseDelay::SWEEP_LIGHT));

		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(5.31f, 99.32f)), module, ReverseDelay::CLOCK_INPUT));
		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(14.71f, 99.3f)), module, ReverseDelay::FLIP_INPUT));
		addOutput(createOutputCentered<PJ301MPort>(mm2px(Vec(5.31f, 112.28f)), module, ReverseDelay::AUDIO_OUTPUT));
		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(14.71f, 112.28f)), module, ReverseDelay::AUDIO_INPUT));
	}

	void appendContextMenu(Menu* menu) override {
		ReverseDelay* module = getModule<ReverseDelay>();
		menu->addChild(new MenuSeparator);
		menu->addChild(createMenuLabel("Swell (blend between chunks)"));
		menu->addChild(new SwellSlider(module));
		appendMod2PanelMenu(menu, module);
	}

	// Firmware's BUTTON + POT2 "swell" shift layer, exposed as a menu slider.
	struct SwellSlider : ui::Slider {
		SwellSlider(ReverseDelay* module) {
			box.size.x = 180.f;
			quantity = new SwellQuantity(module);
		}
		~SwellSlider() { delete quantity; }
	};

	struct SwellQuantity : Quantity {
		ReverseDelay* module;
		SwellQuantity(ReverseDelay* m) : module(m) {}
		void setValue(float v) override { if (module) module->swell = clamp(v, 0.f, 1.f); }
		float getValue() override { return module ? module->swell : 0.35f; }
		float getDefaultValue() override { return 0.35f; }
		float getMinValue() override { return 0.f; }
		float getMaxValue() override { return 1.f; }
		std::string getLabel() override { return "Swell"; }
		std::string getUnit() override { return "%"; }
		float getDisplayValue() override { return getValue() * 100.f; }
		void setDisplayValue(float v) override { setValue(v / 100.f); }
	};
};

Model* modelReverseDelay = createModel<ReverseDelay, ReverseDelayWidget>("mod2-reverse-delay");
