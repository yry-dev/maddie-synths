#include "plugin.hpp"

/*
	Plugin entry point — init() registers every module Model with Rack. The
	commented-out entries below are deliberately excluded from the build; see the
	inline notes and WIP_SOURCES in rack-plugins/Makefile.

	License:
	MIT License, Copyright (c) 2026 Madelyn Yeary — see rack-plugins/LICENSE.md.
*/

Plugin* pluginInstance;

void init(Plugin* p) {
	pluginInstance = p;

	// Add modules here
	p->addModel(modelButterfly);
	p->addModel(modelClaves);
	// mod1 batch
	p->addModel(modelEg);
	p->addModel(modelDualADEnv);
	p->addModel(modelLFO);
	p->addModel(modelEuclidean);
	p->addModel(modelLogicPair);
	p->addModel(modelRandomCV);
	p->addModel(modelRandomLag);
	p->addModel(modelTriggerBurst);
	p->addModel(modelTapTempo);
	p->addModel(modelTerrainLFO);
	// mod2 batch
	p->addModel(modelVCO);
	p->addModel(modelSquareVCO);
	p->addModel(modelClap);
	p->addModel(modelHihat);
	p->addModel(modelKick);
	p->addModel(modelFMDrum);
	p->addModel(modelFlux);
	p->addModel(modelSpiral);
	p->addModel(modelAcid303);
	// rabid.audio ports
	p->addModel(modelRabidClk);
	// mod2-breakbeats and mod2-sample need a generated sample.h (Patreon-gated,
	// license-restricted PCM data) that is kept out of this public repo, so they
	// are excluded from the build. See plugin.hpp for how to re-enable them.
	// p->addModel(modelBreakbeats);
	// p->addModel(modelSample);
	// mod2-tides (Tiny Tides) and mod2-braids (Tiny Braids) need the external
	// Mutable Instruments libraries (not vendored — see plugin.hpp and the
	// root README.md).
	p->addModel(modelTinyTides);
	p->addModel(modelTinyBraids);
	// mod2 effects: maddie synths originals, reviewed and moved out of the WIP
	// list below.
	p->addModel(modelTremolo);
	p->addModel(modelWavefolder);
	p->addModel(modelDistortion);
	p->addModel(modelBitcrusher);
	p->addModel(modelRingMod);
	p->addModel(modelFilter);
	p->addModel(modelDynamics);
	p->addModel(modelChorus);
	p->addModel(modelFlanger);
	p->addModel(modelPhaser);
	p->addModel(modelComb);
	p->addModel(modelFreqShifter);
	p->addModel(modelKarplus);
	p->addModel(modelReverb);
	p->addModel(modelDelay);
	p->addModel(modelGlitchDelay);
	p->addModel(modelGranular);
	p->addModel(modelStutter);
	p->addModel(modelTapeEcho);
	p->addModel(modelFreeze);
	p->addModel(modelReverseDelay);
	p->addModel(modelPitchShifter);
	p->addModel(modelResonator);
	p->addModel(modelSpectralFreeze);
	// WIP: the modules below are Claude-generated maddie synths originals (no
	// upstream Hagiwo/Rob Scape firmware) and are excluded from the build for
	// now. To re-enable one: uncomment it here and in plugin.hpp, remove its
	// .cpp from WIP_SOURCES in the Makefile, and move its entry from
	// "wipModules" back to "modules" in the root plugin.json.
	// p->addModel(modelTapeEcho);
	// p->addModel(modelDelay);
	// p->addModel(modelResonator);
	// mod2 FX batch (WIP: all Claude-generated originals, see note above)
	// p->addModel(modelFreeze);
	// p->addModel(modelKarplus);
	// p->addModel(modelStutter);
	// p->addModel(modelGlitchDelay);
	// p->addModel(modelReverb);
	// p->addModel(modelPitchShifter);
	// p->addModel(modelGranular);
	// p->addModel(modelSpectralFreeze);
	// p->addModel(modelFx);
	p->addModel(modelQuant);
	p->addModel(modelArp);
	p->addModel(modelGeiger);
	p->addModel(modelDivMult);
	p->addModel(modelMemoir);
	p->addModel(modelSwitchblade);
	p->addModel(modelMotif);
	p->addModel(modelTardy);
	p->addModel(modelBooker);
	p->addModel(modelByte);
	p->addModel(modelCrackle);
	p->addModel(modelDroplets);
	p->addModel(modelChordal);
	// SCAFFOLD:addModel (new addModel calls inserted above this line)

	// Any other plugin initialization may go here.
	// As an alternative, consider lazy-loading assets and lookup tables when
	// your module is created to reduce startup time of Rack.
}
