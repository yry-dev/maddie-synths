#include "plugin.hpp"
#include <FxPlatformCore.h>  // Shared FX platform DSP (also used by mod2-fx firmware)

/*
	FX — multi-algorithm effects platform.

	Port of firmwares/hagiwo-mod2/mod2-fx/mod2-fx.ino (HAGIWO Mod2, RP2350).

	One module, sixteen effects behind one control surface. The ALGO button
	steps through the algorithms (or pick one from the context menu); every
	effect maps the same two live knobs plus a mix, but what the two knobs do
	changes with the algorithm (see FxPlatformCore::mapParams()):
		POT1 (A0) -> Main parameter (time / rate / pitch / drive ...)
		POT2 (A1) -> Character (feedback / depth / tone / structure ...)
		POT3 (A2) -> MIX (wet/dry). On hardware POT3's pin is the audio input, so
		             the firmware puts wet/dry on a BUTTON+POT1 shift layer; here
		             the physically-present third knob becomes a proper Mix knob.
		BUTTON    -> next algorithm
		LED       -> output activity
		IN1       -> clock / tap / trigger (per algorithm)
		IN2       -> gate action (freeze / hold / bypass / damp, per algorithm)
		CV        -> AUDIO INPUT (sampled at the audio rate on hardware)
		OUT       -> audio output

	What IN1 (edge) and IN2 (gate, above 1 V) do in each algorithm:
		Delay         IN1 clock (main knob picks a ratio)  IN2 hold
		Distortion    IN1 unused                           IN2 bypass
		Bitcrusher    IN1 unused                           IN2 bypass
		Chorus        IN1 unused                           IN2 bypass
		Resonator     IN1 strike                           IN2 damp
		Tape Echo     IN1 clock                            IN2 tape-stop splice
		Flanger       IN1 restart the sweep                IN2 bypass
		Phaser        IN1 restart the sweep                IN2 bypass
		Ring Mod      IN1 sync the carrier                 IN2 octave down
		Wavefolder    IN1 unused                           IN2 bypass
		Reverb        IN1 unused                           IN2 freeze the tail
		Freeze        IN1 recapture                        IN2 freeze
		Glitch Delay  IN1 clock                            IN2 force a glitch
		Karplus       IN1 pluck                            IN2 mute
		Comb          IN1 unused                           IN2 choke the feedback
		Pitch Shift   IN1 unused                           IN2 bypass
	Three differ from the single modules: Freeze (mod2-freeze freezes on IN1
	and recaptures on IN2), Pitch Shift (mod2-pitch-shifter drops an octave on
	IN2) and Bitcrusher (mod2-bitcrusher clocks the crusher from IN1).

	The clock follows the rule of the single delay modules: it sets the time
	while its last edge is less than four periods old, and then the main
	knob takes over. A clock that comes back after a pause takes over at its
	second edge. Edges more than 2.5 s apart are no clock. Every IN1 edge
	measures the period, in every algorithm: after a switch to Delay, Tape
	Echo or Glitch Delay, the interval of the last strikes or plucks sets
	the time until four intervals pass with no edge. The firmware follows
	the same rule. Unlike mod2-delay, the clock does not stop when the cable
	is pulled out; it lets go after four periods, as on the firmware.

	Each algorithm's wet signal goes through a fixed trim, so that at the
	center knobs and full wet the algorithms play within 3 dB of the input
	(the average over a sine, a saw and noise). Two sub-modes miss: the
	second Chorus at -3.4 dB and Resonator Comb at -4.1 dB, where a louder
	trim would clip. Resonator Modal's level depends on the pitch, so it
	has no trim. The trims run from -3 to +4.3 dB; the single modules have
	no trim. See kFxWetTrim in FxPlatformCore.h.

	Only one algorithm runs at a time; all of them share a single int16 arena
	(2.5 s at the engine rate) that the platform hands to whichever core is
	active. A switch fades out over 10 ms, clears the arena, lets the new core
	fill its short delay line muted, and fades in over 10 ms: a gap of 20 to
	122 ms. The fade itself does not click; a switch to a delay then brings
	the first echo of the input. The algorithm and every sub-mode persist in the
	patch (firmware: flash).

	Divergences from the firmware:
	- The third knob is Mix. The firmware has no third knob (its pin is the
	  audio input) and sets the mix with BUTTON held and POT1 turned, then
	  holds POT1's main value until the pot comes back to it (pickup). Here
	  POT1 is always the main parameter.
	- The knobs are not smoothed. The firmware smooths POT1 and POT2 with a
	  one-pole (0.2 per pass of loop()).
	- The button steps the algorithm when it goes down. The firmware acts on
	  the release of a press shorter than 350 ms; a press of 800 ms or longer
	  fires the per-algorithm action (the next sub-mode), which is a context
	  menu item here.
	- The LED shows only the output activity. The firmware first blinks the
	  new algorithm's number (index + 1 flashes) after a switch.
	- IN1 is a Schmitt trigger (0.1 V / 1 V) and IN2 a 1 V threshold; the
	  firmware reads both as digital pins.
	- The arena is 2.5 s at the engine rate, so every delay and capture time
	  matches the firmware's at any sample rate. The firmware's arena is 2.5 s
	  at 36,621 Hz (183 KB).

	License:
	MIT License, Copyright (c) 2026 Madelyn Yeary — see rack-plugins/LICENSE.md.
	Port of firmwares/hagiwo-mod2/mod2-fx/mod2-fx.ino, a maddie synths
	original for the HAGIWO Mod2 platform released under CC0 1.0; CC0 places
	no conditions on derivative works.
*/

struct Fx : Mod2Module {
	enum ParamId {
		MAIN_PARAM,
		CHAR_PARAM,
		MIX_PARAM,
		ALGO_PARAM,   // momentary button — cycles the algorithm
		PARAMS_LEN
	};
	enum InputId {
		CLOCK_INPUT,  // IN1 — clock / tap / trigger (per algorithm)
		GATE_INPUT,   // IN2 — gate action (per algorithm)
		AUDIO_INPUT,  // CV jack — audio in
		INPUTS_LEN
	};
	enum OutputId {
		AUDIO_OUTPUT, // OUT
		OUTPUTS_LEN
	};
	enum LightId {
		ACTIVITY_LIGHT,
		LIGHTS_LEN
	};

	// The whole FX platform (all 16 cores + the shared arena) lives here.
	sc::FxPlatformCore core;
	sc::InputDcBlocker inputDc;  // the firmware's input DC blocker
	std::vector<int16_t> arena;

	dsp::SchmittTrigger clockTrigger;
	dsp::BooleanTrigger algoButton;

	Fx() {
		config(PARAMS_LEN, INPUTS_LEN, OUTPUTS_LEN, LIGHTS_LEN);
		configParam(MAIN_PARAM, 0.f, 1.f, 0.5f, "Main");
		configParam(CHAR_PARAM, 0.f, 1.f, 0.5f, "Character");
		configParam(MIX_PARAM, 0.f, 1.f, 0.5f, "Wet/dry mix", "%", 0.f, 100.f);
		configButton(ALGO_PARAM, "Next algorithm");

		configInput(CLOCK_INPUT, "IN1 clock / tap / trigger (per algorithm)");
		configInput(GATE_INPUT, "IN2 gate action (per algorithm)");
		configInput(AUDIO_INPUT, "Audio");
		configOutput(AUDIO_OUTPUT, "Audio");

		configBypass(AUDIO_INPUT, AUDIO_OUTPUT);
		updateArena(APP->engine->getSampleRate());
	}

	// The int16 arena mirrors the firmware's SRAM buffer, sized for the engine
	// rate so every effect's delay / capture memory matches at any sample rate.
	void updateArena(float fs) {
		const uint32_t n = sc::fxArenaSamples(fs);
		if (arena.size() != n) {
			arena.assign(n, 0);
			core.init(arena.data(), n);
		}
	}

	void onSampleRateChange(const SampleRateChangeEvent& e) override {
		updateArena(e.sampleRate);
	}

	void onReset() override {
		core.reset();
		inputDc.reset();
	}

	// The algorithm and every per-algorithm sub-mode persist with the patch
	// (the firmware stores them in flash).
	json_t* dataToJson() override {
		json_t* rootJ = json_object();
		json_object_set_new(rootJ, "algorithm", json_integer(core.algorithm()));
		json_t* modesJ = json_array();
		for (uint8_t i = 0; i < sc::FX_ALGO_COUNT; i++)
			json_array_append_new(modesJ, json_integer(core.modeOf[i]));
		json_object_set_new(rootJ, "modes", modesJ);
		mod2WritePanelStyle(rootJ, panelStyle);
		return rootJ;
	}

	void dataFromJson(json_t* rootJ) override {
		json_t* modesJ = json_object_get(rootJ, "modes");
		if (modesJ) {
			for (uint8_t i = 0; i < sc::FX_ALGO_COUNT && i < json_array_size(modesJ); i++) {
				json_t* mJ = json_array_get(modesJ, i);
				if (mJ) {
					uint8_t cnt = sc::fxModeCount(i);
					core.modeOf[i] = (uint8_t)clamp((int)json_integer_value(mJ), 0,
					                                cnt ? cnt - 1 : 0);
				}
			}
		}
		json_t* algoJ = json_object_get(rootJ, "algorithm");
		if (algoJ) {
			int a = clamp((int)json_integer_value(algoJ), 0, sc::FX_ALGO_COUNT - 1);
			core.algo = core.pendingAlgo = (uint8_t)a;
			core.swState = sc::FxPlatformCore::SW_NORMAL;
			core.fadeGain = 1.f;
			core.initActive();
		}
		mod2ReadPanelStyle(rootJ, panelStyle);
	}

	void process(const ProcessArgs& args) override {
		// ALGO button: next algorithm (click-free swap handled by the core).
		if (algoButton.process(params[ALGO_PARAM].getValue() > 0.5f))
			core.nextAlgorithm();

		// Same control surface as the firmware.
		core.setControls(params[MAIN_PARAM].getValue(),
		                 params[CHAR_PARAM].getValue(),
		                 params[MIX_PARAM].getValue());

		// IN1 rising edge -> clock / tap / trigger (per algorithm).
		if (clockTrigger.process(inputs[CLOCK_INPUT].getVoltage(), 0.1f, 1.f))
			core.onClock();

		// IN2 level -> gate action (per algorithm).
		core.setGate(inputs[GATE_INPUT].getVoltage() > 1.f);

		// Control-rate hook (ring-mod pitch tracker; no-op otherwise).
		core.analyze(args.sampleRate);

		// +/-5 V -> -1..1 through the shared platform and back.
		// The firmware's input DC blocker, with its corner at every rate.
		// It turns a NaN or a huge sample into 0 before its state.
		const float in = inputDc.process(inputs[AUDIO_INPUT].getVoltage() / 5.f, args.sampleTime);
		const float out = core.process(in, args.sampleTime);
		outputs[AUDIO_OUTPUT].setVoltage(clamp(out, -1.f, 1.f) * 5.f);

		// LED = output activity, as on hardware.
		lights[ACTIVITY_LIGHT].setBrightness(core.ledLevel());
	}
};

struct FxWidget : ModuleWidget {
	FxWidget(Fx* module) {
		setModule(module);
		setMod2Panel(this, module, "res/mod2-fx.svg");
		// 4 HP Mod1/Mod2 panel — real hole centres (scripts/panels/tools/panel_map.py).
		addChild(createWidget<ScrewSilver>(Vec(box.size.x / 2 - RACK_GRID_WIDTH / 2, 0)));
		addChild(createWidget<ScrewSilver>(Vec(box.size.x / 2 - RACK_GRID_WIDTH / 2, RACK_GRID_HEIGHT - RACK_GRID_WIDTH)));

		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.03f, 21.7f)), module, Fx::MAIN_PARAM));
		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.04f, 40.06f)), module, Fx::CHAR_PARAM));
		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.04f, 58.42f)), module, Fx::MIX_PARAM));
		addParam(createParamCentered<VCVButton>(mm2px(Vec(5.19f, 78.57f)), module, Fx::ALGO_PARAM));
		addChild(createLightCentered<MediumLight<GreenLight>>(mm2px(Vec(5.34f, 87.92f)), module, Fx::ACTIVITY_LIGHT));

		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(5.31f, 99.32f)), module, Fx::CLOCK_INPUT));
		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(14.71f, 99.3f)), module, Fx::GATE_INPUT));
		addOutput(createOutputCentered<PJ301MPort>(mm2px(Vec(5.31f, 112.28f)), module, Fx::AUDIO_OUTPUT));
		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(14.71f, 112.28f)), module, Fx::AUDIO_INPUT));
	}

	void appendContextMenu(Menu* menu) override {
		Fx* module = dynamic_cast<Fx*>(this->module);
		if (!module) return;

		menu->addChild(new MenuSeparator);

		// Algorithm chooser (named entries via the core's name helper).
		menu->addChild(createSubmenuItem("Algorithm", sc::fxAlgoName(module->core.algorithm()),
			[=](Menu* sub) {
				for (uint8_t i = 0; i < sc::FX_ALGO_COUNT; i++) {
					sub->addChild(createCheckMenuItem(sc::fxAlgoName(i), "",
						[=]() { return module->core.algorithm() == i; },
						[=]() { module->core.requestAlgorithm(i); }));
				}
			}));

		// Per-algorithm long-press action = cycle this effect's sub-mode.
		menu->addChild(createMenuItem("Next sub-mode (long-press action)", "",
			[=]() { module->core.action(); }));
		appendMod2PanelMenu(menu, module);
	}
};

Model* modelFx = createModel<Fx, FxWidget>("mod2-fx");
