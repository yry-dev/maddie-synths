#include "plugin.hpp"
#include <VcoCore.h>  // Shared VCO voice (also used by mod2-vco firmware)

/*
	VCO — Six-waveform oscillator with PolyBLEP anti-aliasing.

	Port of firmwares/hagiwo-mod2/mod2-vco/mod2-vco.ino (HAGIWO Mod2, RP2350).

	Mirrors the Mod2 hardware: 3 pots, 1 push button, 1 LED, and the Mod2
	jack set (IN1, IN2, CV, OUT). For the VCO firmware:
		POT1   -> Wave select (Sine/Tri/Square/Saw/FM-4x/FM-2x)
		POT2   -> Coarse tune (320–410 Hz base frequency)
		POT3   -> Two roles, set by the wave (sc::vcoPot3, shared with the
		          firmware). Sine/Tri/Square/Saw: pitch offset, about
		          -4.98 to 0 octaves, clockwise = higher, fully clockwise =
		          no offset. FM-4x/FM-2x: FM depth 0–4 rad, clockwise =
		          deeper, no pitch offset. Default fully clockwise.
		BUTTON -> Octave shift: cycles 0 / +1 / +2 / +3 (a short press on
		          the hardware; the firmware's long press is the IN1 mode
		          menu item here)
		LED    -> OCT indicator (brightness = octave level, sc::vcoOctaveLed)
		IN1    -> Sync or gate, by the "IN1 mode" menu item (default Sync).
		          Sync: a rising edge restarts the wave at phase 0 (hard
		          sync). Gate: the output sounds while IN1 is high, with a
		          3 ms ramp at each edge. VcoCore::in1() holds both rules.
		IN2    -> unused
		CV     -> 1V/Oct pitch
		OUT    -> audio output

	The firmware uses a negative-slope CV (hardware inversion on A2). This
	port uses standard non-inverted 1V/Oct so it tracks sequencers as expected.
	Base tune range (320–410 Hz) and octave-shift behaviour match exactly.

	On the hardware POT3 and the CV jack are one signal on A2, so in the FM
	waves a CV also sets FM depth. Here the CV jack is a separate input: it
	is 1V/Oct pitch in every wave, and POT3 alone sets FM depth.

	IN1 sync, the IN1 gate and the firmware's long press are additions:
	HAGIWO's firmware does not use IN1 and has no long press. Rack has no
	long press, so the "IN1 mode" menu item chooses the mode, and the patch
	saves it. After a long press the firmware LED blinks the new mode (one
	blink for sync, two for gate); the Rack LED does not blink and always
	shows the octave.

	IN1 goes through a Schmitt trigger (0.1 V low, 1 V high), as the other
	trigger inputs in this plugin do. The firmware reads IN1 as a digital pin,
	so its levels differ. An unpatched IN1 reads 0 V, which is low, as on the
	hardware: in sync mode that is no edge, and in gate mode it is silence.
	The voltage one sample before an edge gives the edge's place between two
	samples (sc::vcoSyncOffset), which the core uses to band-limit the
	restart. A restart takes effect one sample late; the comment on
	VcoCore::sync() says why.

	The POT3 pitch span leaves out the firmware's TUNE_CAL (0.992), a
	hardware calibration, so it is 4.98 octaves here and 4.94 on the module.

	POT3 keeps its param index, so old patches load. An old patch saved
	POT3 at 0.5 (FM depth 2 rad): it now plays 2.49 octaves lower in the
	plain waves (about 65 Hz with Tune centred) and the same as before in
	the FM waves.

	License:
	MIT License, Copyright (c) 2026 Madelyn Yeary — see rack-plugins/LICENSE.md.
	Port of firmwares/hagiwo-mod2/mod2-vco/mod2-vco.ino, HAGIWO's CC0 1.0 firmware;
	CC0 places no conditions on derivative works.
*/

struct VCO : Mod2Module {
	enum ParamId {
		WAVE_PARAM,
		TUNE_PARAM,
		FM_PARAM,
		OCT_PARAM,   // momentary button
		PARAMS_LEN
	};
	enum InputId {
		IN1_INPUT,   // sync or gate, by in1Mode
		IN2_INPUT,   // unused
		CV_INPUT,    // 1V/Oct pitch
		INPUTS_LEN
	};
	enum OutputId {
		AUDIO_OUTPUT,
		OUTPUTS_LEN
	};
	enum LightId {
		OCT_LIGHT,
		LIGHTS_LEN
	};

	// Voice state lives in the shared core (same synthesis as the firmware).
	sc::VcoCore core;

	dsp::BooleanTrigger octButton;
	int octShift = 0;

	// IN1 mode (sc::VCO_IN1_SYNC or sc::VCO_IN1_GATE), saved in the patch.
	int in1Mode = sc::VCO_IN1_SYNC;
	dsp::SchmittTrigger in1Trigger;
	float prevIn1 = 0.f;  // IN1 one sample before, for the sync offset

	VCO() {
		config(PARAMS_LEN, INPUTS_LEN, OUTPUTS_LEN, LIGHTS_LEN);
		configParam(WAVE_PARAM, 0.f, 1.f, 0.f,  "Waveform");
		configParam(TUNE_PARAM, 0.f, 1.f, 0.5f, "Coarse tune (320–410 Hz)");
		// Default 1 = no pitch offset, so a new module plays 365 Hz at the
		// defaults as before. In the FM waves this is the deepest FM, 4 rad.
		configParam(FM_PARAM,   0.f, 1.f, 1.f,  "Pitch offset (−4.98 to 0 oct); FM depth (0–4 rad) in FM waves");
		configButton(OCT_PARAM, "Octave shift (0/+1/+2/+3)");

		configInput(IN1_INPUT, "Sync or gate (IN1 mode in the menu; a long press on the hardware)");
		configInput(IN2_INPUT, "IN2 (unused)");
		configInput(CV_INPUT,  "1V/Oct pitch");
		configOutput(AUDIO_OUTPUT, "Audio");
	}

	void onReset() override {
		core.reset();
		octShift = 0;
		in1Mode = sc::VCO_IN1_SYNC;
		in1Trigger.reset();
		prevIn1 = 0.f;
	}

	// Mod2Module's panelStyle has to be merged in by hand once a module keeps
	// JSON of its own. A patch with no in1Mode key loads in sync mode.
	json_t* dataToJson() override {
		json_t* root = json_object();
		json_object_set_new(root, "in1Mode", json_integer(in1Mode));
		mod2WritePanelStyle(root, panelStyle);
		return root;
	}
	void dataFromJson(json_t* root) override {
		if (json_t* j = json_object_get(root, "in1Mode"))
			in1Mode = clamp((int) json_integer_value(j), (int) sc::VCO_IN1_SYNC, (int) sc::VCO_IN1_GATE);
		mod2ReadPanelStyle(root, panelStyle);
	}

	void process(const ProcessArgs& args) override {
		// Octave button: cycle 0 → 1 → 2 → 3 (the core holds the rule, as in the firmware).
		if (octButton.process(params[OCT_PARAM].getValue() > 0.5f))
			octShift = sc::vcoNextOctave(octShift);

		// Wave select: same 6 ADC thresholds as the firmware A0 pot.
		core.waveIndex = sc::vcoWaveSelect(params[WAVE_PARAM].getValue());

		// POT3: pitch offset in the plain waves, FM depth in the FM waves.
		// The rule lives in the core so the firmware and the web module match.
		const sc::VcoPot3 pot3 = sc::vcoPot3(core.waveIndex, params[FM_PARAM].getValue());
		core.fmAmount = pot3.fmRad;

		// Base frequency from TUNE knob (320–410 Hz; the core holds the range).
		const float baseFreq = sc::vcoBaseFreq(params[TUNE_PARAM].getValue());

		// 1V/Oct: standard non-inverted (firmware used negative slope due to hardware
		// wiring; this port converges to standard so it tracks sequencers correctly).
		// POT3's pitch offset adds to the CV in octaves.
		const float cv = inputs[CV_INPUT].getVoltage();
		core.freq = clamp(baseFreq * std::pow(2.0f, octShift + pot3.pitchOct + cv), 1.0f, 20000.0f);

		// IN1: the Schmitt trigger finds the level and the rising edge, and the
		// voltage one sample before gives the edge's place between the two
		// samples. The core applies the mode.
		const float in1 = inputs[IN1_INPUT].getVoltage();
		const bool rose = in1Trigger.process(in1, 0.1f, 1.f);
		core.in1(in1Mode, in1Trigger.isHigh(), rose, sc::vcoSyncOffset(prevIn1, in1, 1.f));
		prevIn1 = in1;

		// One sample from the shared core: audio in -1..+1 → ±5 V (Vpp 10 V).
		outputs[AUDIO_OUTPUT].setVoltage(core.process(args.sampleTime) * 5.0f);

		// OCT light: brightness tracks the octave shift (the core holds the rule).
		lights[OCT_LIGHT].setBrightness(sc::vcoOctaveLed(octShift));
	}
};

struct VCOWidget : ModuleWidget {
	VCOWidget(VCO* module) {
		setModule(module);
		setMod2Panel(this, module, "res/mod2-vco.svg");
		// 4 HP Mod1/Mod2 panel — real hole centres (scripts/panels/tools/panel_map.py).
		addChild(createWidget<ScrewSilver>(Vec(box.size.x / 2 - RACK_GRID_WIDTH / 2, 0)));
		addChild(createWidget<ScrewSilver>(Vec(box.size.x / 2 - RACK_GRID_WIDTH / 2, RACK_GRID_HEIGHT - RACK_GRID_WIDTH)));

		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.03f, 21.7f)), module, VCO::WAVE_PARAM));
		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.04f, 40.06f)), module, VCO::TUNE_PARAM));
		addParam(createParamCentered<RoundBlackKnob>(mm2px(Vec(10.04f, 58.42f)), module, VCO::FM_PARAM));
		addParam(createParamCentered<VCVButton>(mm2px(Vec(5.19f, 78.57f)), module, VCO::OCT_PARAM));
		addChild(createLightCentered<MediumLight<GreenLight>>(mm2px(Vec(5.34f, 87.92f)), module, VCO::OCT_LIGHT));

		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(5.31f, 99.32f)), module, VCO::IN1_INPUT));
		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(14.71f, 99.3f)), module, VCO::IN2_INPUT));
		addOutput(createOutputCentered<PJ301MPort>(mm2px(Vec(5.31f, 112.28f)), module, VCO::AUDIO_OUTPUT));
		addInput(createInputCentered<PJ301MPort>(mm2px(Vec(14.71f, 112.28f)), module, VCO::CV_INPUT));
	}

	void appendContextMenu(Menu* menu) override {
		VCO* m = dynamic_cast<VCO*>(module);
		if (m) {
			// The firmware changes the mode with a long press; Rack has none.
			menu->addChild(new MenuSeparator);
			menu->addChild(createIndexPtrSubmenuItem("IN1 mode", {"Sync", "Gate"}, &m->in1Mode));
		}
		appendMod2PanelMenu(menu, module);
	}
};

Model* modelVCO = createModel<VCO, VCOWidget>("mod2-vco");
