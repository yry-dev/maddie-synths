# MOD2 FX — multi-algorithm effects platform

> **Status: implemented (v1.0).** `mod2-fx.ino` hosts all 16 algorithms behind
> `sc::FxPlatformCore` (`firmwares/shared/SynthCore/src/FxPlatformCore.h`), shared
> with the VCV Rack port `rack-plugins/src/mod2-fx.cpp`. This folder also holds the
> shared hardware notes that all the individual `mod2-*` FX plans reference.

One firmware, many effects: the MOD2 answer to an FX Aid / Pico DSP. The button cycles
algorithms, the LED identifies the current one by blink pattern, and every algorithm
uses the identical control mapping so each effect is immediately familiar.

Planned algorithm set (each also has its own standalone-firmware plan folder):
delay, tape echo, reverb (hall/plate), chorus/ensemble, flanger, phaser, bitcrusher,
distortion, wavefolder, resonator, karplus, comb, ring mod, pitch shift, freeze,
glitch delay.

## Shared hardware notes (read this first — applies to all mod2 FX plans)

MOD2 (Seeed Xiao RP2350) has **no dedicated audio input**. I/O is: 3 pots (A0/A1/A2),
2 digital gate ins (GPIO7/GPIO0), 1 CV in on A2 **shared with POT3**, button, LED, and
one 10-bit dual-slice PWM audio out at ~36.6 kHz.

**Audio input plan:** sample the CV jack (A2) with the RP2350 ADC at the audio rate
(~36.6 kHz, synced to the PWM interrupt). Consequences:

- **POT3 is unavailable** as a knob while audio is patched (same ADC node). All FX
  control maps therefore use only POT1 + POT2 live, plus a shift layer.
- **Wet/dry convention:** hold BUTTON + turn POT1 = wet/dry mix (shift layer), value
  persisted to flash. Short press = algorithm/mode change, long press = per-effect
  action (tap, freeze, etc.). Keep this identical across every FX firmware.
- **Open hardware question (blocking):** the CV front end was designed for slow CV —
  verify its input bias, AC behaviour, bandwidth and headroom for ±5 V audio before
  committing. May need a small mod or an adapter (see `hardware/2020-adapter/`).
  Signal will be 12-bit unipolar at the ADC; remove DC with a one-pole high-pass in
  software and dither/noise-shape back out to the 10-bit PWM.

**Budgets** (apply to every plan): RP2350 @ 150 MHz, single-precision FPU, ~520 KB SRAM.
At 36.6 kHz / 16-bit mono, usable delay memory after code/stack is roughly 400 KB ≈ 5.5 s.
Per-sample budget ≈ 4 000 cycles — comfortable for everything except reverb/granular/
spectral, which need block processing and careful memory layout (see those plans).

## Control mapping (identical for every algorithm)

| Control | Function |
|---|---|
| POT1 (A0) | Main parameter (time / rate / amount) |
| POT2 (A1) | Character (feedback / depth / tone) |
| BUTTON + POT1 | Wet/dry mix (shift layer, saved) |
| CV jack (A2) | **Audio input** |
| IN1 (GPIO7) | Clock / tap / trigger (per algorithm) |
| IN2 (GPIO0) | Gate action: freeze / reverse / bypass (per algorithm) |
| BUTTON short | Next algorithm |
| BUTTON long | Per-algorithm action |
| LED | Algorithm ID blink code; activity while running |

**Levels.** Each algorithm's wet signal goes through a fixed trim (firmware 1.3),
so that with both knobs at the center and full wet the algorithms play within
3 dB of the input. Two sub-modes miss: the second Chorus at -3.4 dB and
Resonator Comb at -4.1 dB, where a louder trim would clip. Resonator Modal's
level depends on the pitch (a tone on one of its modes rings louder than the
input, a tone between them nearly vanishes), so it has no trim. A strike of
Resonator or Karplus is compared by its peak: its peaks already match or pass a
half-scale sine's. The table, the method and the measured numbers are in
`kFxWetTrim` in `FxPlatformCore.h`.

**Clock on IN1.** Delay, Tape Echo and Glitch Delay take their time from a clock
on IN1, by the rule of the single delay firmwares: the clock sets the time while
its last edge is less than four periods old, then POT1 takes over. A clock that
comes back after a pause takes over at its second edge. Edges more than 2.5 s
apart are no clock. Every edge measures the period, in every algorithm, so the
interval of strikes or plucks sets the delay time after a switch to a delay.

## Timing switch

The switch `MOD2_TIMING_DEBUG` measures how long the audio interrupt takes on the
hardware. It is off by default; with it off, the firmware is byte for byte the same
as without it. To turn it on, set `#define MOD2_TIMING_DEBUG 1` near the top of
`mod2-fx.ino`, or pass the define to `arduino-cli` from the repo root:

```sh
arduino-cli compile --config-file arduino-cli.yaml \
  --fqbn rp2040:rp2040:seeed_xiao_rp2350 --libraries firmwares/shared \
  --build-property "compiler.cpp.extra_flags=-DMOD2_TIMING_DEBUG=1" \
  --output-dir dist/mod2-fx-timing firmwares/hagiwo-mod2/mod2-fx
```

Upload the build and open the USB serial port at 115200 baud (for example
`arduino-cli monitor -p <port> -c baudrate=115200`). Once a second the firmware
prints one line:

```text
isr us: worst <us> avg <us> (budget 27.3) algo <1-16> | worst by algo since boot: <16 values>
```

- `worst` and `avg`: the longest and the average time of one audio interrupt since
  the last line, in microseconds. Both start again after each line.
- `budget`: one audio period, 27.3 us at 36,621 Hz. An interrupt that takes longer
  delays the next one. `loop()` (the pots, the button, the flash saves) runs only in
  the time that the interrupts leave, so the average must stay well under it.
- `algo`: the blink code of the running algorithm (index + 1).
- `worst by algo since boot`: the longest interrupt of each algorithm, in blink-code
  order. Step through the algorithms to fill it in. The interrupt that swaps the
  algorithm clears the 2.5 s arena and counts for the incoming algorithm, so expect
  one long value for each algorithm you switched to.

The clock is `time_us_32()`, so each time has a resolution of 1 us; it does not
include the entry into the interrupt and the exit from it. With the switch on, the
firmware uses 1,064 bytes more flash and 88 bytes more RAM.

## Platform features (beyond individual effects)

- Preset storage: 8–16 slots in flash (algorithm + parameters), double-buffered writes.
- Smooth parameter interpolation everywhere (one-pole smoothing) — no zipper noise.
- Clock sync on IN1 for all time-based effects (delay, tremolo, glitch, stutter).
- All-pass through the MIDI-to-CV ecosystem: MIDI clock arrives as analog clock on IN1.

## Implementation plan

1. Build the individual effects first as standalone firmwares (see the per-effect
   folders); each puts its DSP in `firmwares/shared/SynthCore/src/<Name>Core.h`
   (pure C++, no Arduino deps) so it is reusable here **and** in VCV Rack ports.
2. Define a tiny common interface (`process(in) -> out`, `setParam(i, v)`, `trigger()`)
   so cores are swappable behind the button.
3. mod2-fx itself is then mostly glue: algorithm table, LED blink codes, preset
   storage, shared ADC/PWM plumbing from `Mod2Common`.
4. Flash-size check per algorithm added; drop to a curated set if RAM contends
   (delay-line memory cannot be shared between simultaneous algorithms, but only one
   runs at a time — reuse one big arena buffer).

## Roadmap (from the brainstorm)

- v1 Essentials: delay, distortion, bitcrusher, chorus, resonator
- v2 Performance: tape echo, flanger, phaser, ring mod, wavefolder
- v3 Ambient: hall/plate reverb, reverse delay, freeze, glitch delay
- v4 Experimental: granular, pitch shift, spectral freeze, multi-tap delay
