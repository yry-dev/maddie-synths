#include "plugin.hpp"
#include <StutterCore.h>  // Shared stutter DSP (also used by mod2-stutter firmware)

/*
	Stutter — clock-aware beat repeat.

	Port of firmwares/hagiwo-mod2/mod2-stutter/mod2-stutter.ino (HAGIWO Mod2, RP2350).

	Mirrors the Mod2 hardware: 3 pots, 1 push button, 1 PWM LED, and the Mod2
	jack set (IN1, IN2, CV, OUT). For the Stutter firmware:
		POT1 (A0) -> Repeat length (20 ms - 1 s free; clock division when clocked)
		POT2 (A1) -> Behaviour amount (decay / pitch-ramp per repeat)
		POT3 (A2) -> unavailable on hardware (pin doubles as the audio input)
		BUTTON    -> flavour: Straight / Decay / Pitch-up / Pitch-down
		LED       -> flashes on every repeat
		IN1       -> clock in (defines the musical grid)
		IN2       -> stutter gate (repeats while high: on at 1 V, off at 0.1 V)
		CV        -> AUDIO INPUT (sampled at the audio rate on hardware)
		OUT       -> audio output

	Deviations from hardware: the firmware's wet/dry and probability live on
	shift layers (hold BUTTON + turn POT1/POT2) because POT3's pin is the audio
	input; here the physically-present-but-dead third knob becomes a proper Mix
	control, and probability gets a right-click menu entry with five values
	(defaults to 100 % = always). The firmware's long-press manual latch is
	dropped — hold IN2 high instead. With no shift layer, the button changes
	the flavour when it goes down; the firmware waits for the release of a
	short press, and it makes POT1 and POT2 pick up their old values after a
	shift turn. The LED only flashes per repeat; the firmware also blinks the
	new flavour's number on it. The always-recording buffer is sized for
	Rack's engine rate, so it holds 1.3 s at any rate. The flavour and the
	probability persist in the patch (firmware: flash).

	The clock: the length knob picks a division of the IN1 period while a
	cable is in IN1. The firmware follows IN1 only while the last tick is
	less than four periods (and less than 1.3 s) old, and then goes back to
	the free length. So here a cable with a stopped clock keeps the last
	period. The first period runs from the moment the cable goes in; the
	firmware ignores its first tick. Both count the period in whole samples
	(a float seconds timer was off by 31 samples a beat at 96 kHz and
	120 BPM, so the repeats left the clock grid). IN1 and IN2 are Schmitt
	triggers (on at 1 V, off at 0.1 V); the firmware reads them as digital
	pins. As on the firmware, the audio input goes through a DC blocker with
	an 11.67 Hz corner (sc::InputDcBlocker keeps that corner at every rate).

	License:
	MIT License, Copyright (c) 2026 Madelyn Yeary — see rack-plugins/LICENSE.md.
	Port of firmwares/hagiwo-mod2/mod2-stutter/mod2-stutter.ino, a maddie synths
	original for the HAGIWO Mod2 platform released under CC0 1.0; CC0 places
	no conditions on derivative works.
*/

struct Stutter : Mod2Module {
	enum ParamId {
		LENGTH_PARAM,
		BEHAV_PARAM,
		MIX_PARAM,
		MODE_PARAM,   // momentary button — cycles the flavour
		PARAMS_LEN
	};
	enum InputId {
		CLOCK_INPUT,  // IN1 — clock sync (musical grid)
		GATE_INPUT,   // IN2 — stutter gate (>1 V = repeats)
		AUDIO_INPUT,  // CV jack — audio in
		INPUTS_LEN
	};
	enum OutputId {
		AUDIO_OUTPUT, // OUT
		OUTPUTS_LEN
	};
	enum LightId {
		REPEAT_LIGHT,
		LIGHTS_LEN
	};

	// Stutter state lives in the shared core (same DSP as the firmware).
	sc::StutterCore core;
	sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
	std::vector<int16_t> arena;

	dsp::SchmittTrigger clockTrigger;
	dsp::SchmittTrigger gateTrigger;
	dsp::BooleanTrigger modeButton;
	uint32_t clockSamples = 0;  // samples since the last IN1 edge
	float clockPeriod = 0.f;    // measured IN1 period in seconds (0 = none yet)

	Stutter() {
		config(PARAMS_LEN, INPUTS_LEN, OUTPUTS_LEN, LIGHTS_LEN);
		configParam(LENGTH_PARAM, 0.f, 1.f, 0.4f, "Repeat length (20 ms → 1 s; clocked: division)");
		configParam(BEHAV_PARAM, 0.f, 1.f, 0.5f, "Behaviour (decay / pitch-ramp amount)", "%", 0.f, 100.f);
		configParam(MIX_PARAM, 0.f, 1.f, 1.f, "Wet/dry mix", "%", 0.f, 100.f);
		configButton(MODE_PARAM, "Flavour (Straight / Decay / Pitch up / Pitch down)");

		configInput(CLOCK_INPUT, "IN1 clock (defines the musical grid)");
		configInput(GATE_INPUT, "IN2 stutter gate (high = repeats)");
		configInput(AUDIO_INPUT, "Audio");
		configOutput(AUDIO_OUTPUT, "Audio");

		configBypass(AUDIO_INPUT, AUDIO_OUTPUT);
		updateArena(APP->engine->getSampleRate());
	}

	// The int16 arena mirrors the firmware's SRAM buffer, sized for the
	// engine rate so the ~1.3 s capture window is identical at any rate.
	void updateArena(float fs) {
		const uint32_t n = sc::stutterArenaSamples(fs);
		if (arena.size() != n) {
			arena.assign(n, 0);
			core.init(arena.data(), n);
		}
	}

	void onSampleRateChange(const SampleRateChangeEvent& e) override {
		updateArena(e.sampleRate);
	}

	void onReset() override {
		inputDc.reset();
		core.reset();
		core.mode = sc::STUTTER_STRAIGHT;
		core.probability = 1.f;
	}

	// Flavour + probability persist with the patch (the firmware stores them
	// in flash).
	json_t* dataToJson() override {
		json_t* rootJ = json_object();
		json_object_set_new(rootJ, "stutterMode", json_integer(core.mode));
		json_object_set_new(rootJ, "probability", json_real(core.probability));
		mod2WritePanelStyle(rootJ, panelStyle);
		return rootJ;
	}

	void dataFromJson(json_t* rootJ) override {
		json_t* modeJ = json_object_get(rootJ, "stutterMode");
		if (modeJ)
			core.mode = (uint8_t)clamp((int)json_integer_value(modeJ), 0,
			                           sc::STUTTER_MODE_COUNT - 1);
		json_t* probJ = json_object_get(rootJ, "probability");
		if (probJ)
			core.probability = clamp((float)json_number_value(probJ), 0.f, 1.f);
		mod2ReadPanelStyle(rootJ, panelStyle);
	}

	void process(const ProcessArgs& args) override {
		if (modeButton.process(params[MODE_PARAM].getValue() > 0.5f))
			core.mode = (core.mode + 1) % sc::STUTTER_MODE_COUNT;

		// IN1 patched = clock sync: the length knob picks a musical division
		// of the measured period, exactly as on hardware.
		// The count includes the edge sample, so a period is the exact number
		// of samples between two edges. A period longer than the buffer is
		// not a clock (the firmware's CLOCK_MAX_PERIOD).
		if (inputs[CLOCK_INPUT].isConnected()) {
			if (clockSamples < 0xFFFFFFF0u)
				clockSamples++;
			if (clockTrigger.process(inputs[CLOCK_INPUT].getVoltage(), 0.1f, 1.f)) {
				const float period = clockSamples * args.sampleTime;
				if (period < sc::kStutterBufferSec)
					clockPeriod = period;
				clockSamples = 0;
			}
		}
		else {
			clockSamples = 0;
			clockPeriod = 0.f;
		}

		const float lenKnob = params[LENGTH_PARAM].getValue();
		if (clockPeriod > 0.f)
			core.sliceSec = clamp(clockPeriod * sc::stutterClockRatio(lenKnob),
			                      0.020f, sc::kStutterBufferSec);
		else
			core.sliceSec = sc::stutterFreeSec(lenKnob);

		core.amount = params[BEHAV_PARAM].getValue();
		core.wet = params[MIX_PARAM].getValue();

		// IN2 stutter gate: repeats while high. process() returns true only on
		// the rising edge, so the state comes from isHigh(). (Engaged from
		// process() alone, the stutter lasted one sample and made no sound.)
		gateTrigger.process(inputs[GATE_INPUT].getVoltage(), 0.1f, 1.f);
		core.engaged = gateTrigger.isHigh();

		// +/-5 V -> -1..1 through the shared core and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT].getVoltage() / 5.f, args.sampleTime);
		const float out = core.process(in, args.sampleTime);
		outputs[AUDIO_OUTPUT].setVoltage(clamp(out, -1.f, 1.f) * 5.f);

		// LED flashes on every repeat, as on hardware.
		lights[REPEAT_LIGHT].setBrightness(core.ledLevel());
	}
};

struct StutterWidget : ModuleWidget {
	StutterWidget(Stutter* module) {
		setModule(module);
		setMod2Panel(this, module, "res/mod2-stutter.svg");
		// 4 HP Mod1/Mod2 panel — real hole centres (scripts/panels/tools/panel_map.py).
		addChild(createWidget<ScrewSilver>(Vec(box.size.x / 2 - RACK_GRID_WIDTH / 2, 0)));
		addChild(createWidget<ScrewSilver>(Vec(box.size.x / 2 - RACK_GRID_WIDTH / 2, RACK_GRID_HEIGHT - RACK_GRID_WIDTH)));

		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.03f, 21.7f)), module, Stutter::LENGTH_PARAM));
		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.04f, 40.06f)), module, Stutter::BEHAV_PARAM));
		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.04f, 58.42f)), module, Stutter::MIX_PARAM));
		addParam(createParamCentered<VCVButton>(mm2px(Vec(5.19f, 78.57f)), module, Stutter::MODE_PARAM));
		addChild(createLightCentered<MediumLight<GreenLight>>(mm2px(Vec(5.34f, 87.92f)), module, Stutter::REPEAT_LIGHT));

		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(5.31f, 99.32f)), module, Stutter::CLOCK_INPUT));
		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(14.71f, 99.3f)), module, Stutter::GATE_INPUT));
		addOutput(createOutputCentered<PJ301MPort>(mm2px(Vec(5.31f, 112.28f)), module, Stutter::AUDIO_OUTPUT));
		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(14.71f, 112.28f)), module, Stutter::AUDIO_INPUT));
	}

	void appendContextMenu(Menu* menu) override {
		Stutter* module = getModule<Stutter>();
		menu->addChild(new MenuSeparator);
		menu->addChild(createMenuLabel("Auto-stutter probability"));
		// Firmware's BUTTON+POT2 shift layer; a menu slider here.
		menu->addChild(createSubmenuItem("Probability", string::f("%.0f%%", module->core.probability * 100.f),
			[=](Menu* sub) {
				const float vals[] = {1.f, 0.85f, 0.5f, 0.25f, 0.f};
				for (float v : vals)
					sub->addChild(createCheckMenuItem(string::f("%.0f%%", v * 100.f), "",
						[=]() { return module->core.probability == v; },
						[=]() { module->core.probability = v; }));
			}));
		appendMod2PanelMenu(menu, module);
	}
};

Model* modelStutter = createModel<Stutter, StutterWidget>("mod2-stutter");
