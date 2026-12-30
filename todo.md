# Web module backlog

The goal: every MOD2 effect has a web module. A web module must mirror a Rack
module that is in the Rack build, so each effect must leave the WIP list
first. Do the items in order, one at a time.

## Steps for each effect

1. Review the core against the firmware. The core must hold all the DSP, and
   the sketch and the Rack module must both include it.
2. Build the firmware: `make <name>`.
3. Move the module into the Rack build through the three WIP places:
   `WIP_SOURCES` in `rack-plugins/Makefile`, `plugin.hpp` and `plugin.cpp`,
   and `wipModules` to `modules` in the root `plugin.json`. Remove the `WIP:`
   comment at the top of the Rack `.cpp`.
4. Check the panel SVG in `rack-plugins/res/`.
5. Run `scripts/new-web-module.fish <name>`. Copy `process()` into the glue,
   delete the `#error` line, and settle each `FILL IN` marker.
6. Set `defaultSource` to `"audio"` on the audio input in the JSON file.
7. Verify: `scripts/check-vcv.fish`, `make web`, then `pnpm test` and
   `pnpm format:check` in `web/`.
8. Listen to the module on the development page (`pnpm dev`).

## 0. Prerequisite

- [x] Add an audio source to the bench. The bench has clock, trigger, LFO,
      fixed voltage and note sequence sources, but none makes audio. An
      effect is silent without one.

## 1. Simple effects (no long buffer)

- [ ] mod2-tremolo (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-wavefolder (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-distortion (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-bitcrusher (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-ringmod (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-filter (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-dynamics (all steps done but step 8: listen in Rack and on the page)

## 2. Modulation effects (short delay line)

- [ ] mod2-chorus (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-flanger (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-phaser (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-comb (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-freq-shifter (all steps done but step 8: listen in Rack and on the page)

## 3. Resonators

- [ ] mod2-karplus (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-resonator (all steps done but step 8: listen in Rack and on the page)

## 4. Delays and reverb

- [ ] mod2-delay (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-tape-echo (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-reverse-delay (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-glitch-delay (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-reverb (all steps done but step 8: listen in Rack and on the page)

## 5. Buffer and spectral effects

- [ ] mod2-stutter (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-freeze (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-granular (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-pitch-shifter (all steps done but step 8: listen in Rack and on the page)
- [ ] mod2-spectral-freeze (all steps done but step 8: listen in Rack and on the page)

## 6. Platform

- [ ] mod2-fx (sixteen effects behind one panel; do it last, because it
      reuses the cores above)

## Not in this backlog

- mod2-breakbeats, mod2-sample, mod2-radio: each needs the gated `sample.h`.
  A web module would ship that PCM data to every reader.
- mod2-test: a hardware test sketch with no core and no Rack module.
