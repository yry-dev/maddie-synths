# MOD2 Spectral Freeze — FFT-domain infinite sustain

> **Status: implemented.** Core (`shared/SynthCore/src/SpectralFreezeCore.h`),
> firmware sketch, and VCV Rack port done; prototyped/verified on the Rack side
> first (README point 5). Tier 4 (experimental), roadmap v4,
> CPU: **hard — ambitious but fun**, the moonshot of the FX set.
> Hardware/audio-in caveats: see `../mod2-fx/README.md`.

Freeze the *spectrum* rather than the waveform: capture magnitude + phase,
then resynthesize with randomized phase advance — an endless, motionless-yet-
alive pad from any instant of sound. Unlike `mod2-freeze`, there is no loop
point and no rhythm — pure suspended texture.

## Controls

| Control | Function |
|---|---|
| POT1 (A0) | Shimmer/animation: per-bin phase-randomization rate |
| POT2 (A1) | Spectral tilt / bandpass focus of the frozen spectrum |
| BUTTON + POT1 | Wet/dry (frozen vs live) |
| BUTTON + POT2 | Attack/blend time into freeze |
| CV (A2) | Audio input |
| IN1 | Capture trigger (grab a new spectrum, crossfade in spectral domain!) |
| IN2 | Freeze gate |
| BUTTON short | Mode: Single frame / 4-frame averaged (smoother) / Drifting (slow random bin walk) |
| LED | Solid when frozen; shimmer rate modulates brightness |

## Timing switch

The switch `MOD2_TIMING_DEBUG` measures one frame (one FFT and one IFFT hop, in
`loop()`) on the hardware and counts the ring-buffer faults. It is off by default;
with it off, the firmware is byte for byte the same as without it. To turn it on,
set `#define MOD2_TIMING_DEBUG 1` near the top of `mod2-spectral-freeze.ino`, or
pass the define to `arduino-cli` from the repo root:

```sh
arduino-cli compile --config-file arduino-cli.yaml \
  --fqbn rp2040:rp2040:seeed_xiao_rp2350 --libraries firmwares/shared \
  --build-property "compiler.cpp.extra_flags=-DMOD2_TIMING_DEBUG=1" \
  --output-dir dist/mod2-spectral-freeze-timing firmwares/hagiwo-mod2/mod2-spectral-freeze
```

Upload the build and open the USB serial port at 115200 baud (for example
`arduino-cli monitor -p <port> -c baudrate=115200`). Once a second the firmware
prints one line:

```text
frame us: worst <us> avg <us> (budget 6991) frames <count> | underruns <count> dropped <count>
```

- `worst` and `avg`: the longest and the average time of one frame since the last
  line, in microseconds. Both start again after each line. A frame includes the
  time that the audio interrupt takes from `loop()` while the frame runs.
- `budget`: a frame comes once a hop of 256 samples, 6.99 ms at 36,621 Hz. In that
  time `loop()` must also pass the 256 samples through the core and scan the panel,
  so the average frame must stay well under it.
- `frames`: the frames since the last line, about 143 a second.
- `underruns`: the samples since the last line for which the audio interrupt found
  the output ring empty and sent 0. The output ring starts empty and gains slack
  only while a frame runs, so a few underruns right after boot, or at a frame
  longer than any before, come from that. Underruns that keep coming mean that
  `loop()` does not keep up.
- `dropped`: the input samples since the last line that the interrupt lost because
  the input ring was full (`loop()` was 4,096 samples, 112 ms, behind).

The clock is `time_us_32()`, so each time has a resolution of 1 us. With the switch
on, the firmware uses 1,048 bytes more flash and 32 bytes more RAM.

## Implementation plan

1. Core in `firmwares/shared/SynthCore/src/SpectralFreezeCore.h`:
   - STFT: 1024-point FFT, Hann, 75% overlap (hop 256 ≈ 7 ms @ 36.6 kHz).
   - Freeze = hold bin magnitudes; each hop, advance each bin's phase by its
     nominal rate + random jitter scaled by POT1 (classic phase-vocoder freeze).
   - IFFT + overlap-add out.
2. Use the CMSIS-DSP q15/float radix FFT for RP2350 (M33 + FPU); 1024-pt float
   FFT per 256-sample hop must be profiled — **this is the go/no-go item**.
   Fallback: 512-point / 50% overlap (grainier but half the cost).
3. Run FFT work on **core 1** of the RP2350, ping-pong hop buffers to the audio
   ISR on core 0 — first firmware to need the second core; the pattern is
   reusable for future heavy FX.
4. Latency ≈ one window (28 ms) — irrelevant for a freeze effect.
5. Prototype entirely in the Rack port first; hardware port only after the
   sound is right.

**Budgets:** ~30 KB working RAM (buffers + twiddles) — fine. CPU is the whole
question; core-1 offload should make it comfortably feasible.

## Open questions

- CMSIS-DSP availability/ergonomics in the arduino-pico toolchain (else vendor a
  small radix-2 FFT).
- Whether Drifting mode should slowly crossfade between two captured frames.
