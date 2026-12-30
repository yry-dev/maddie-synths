#pragma once

// SynthCore shared DSP building blocks.
//
// Pure ports of the platform-agnostic DSP that the MOD2 firmwares previously
// reached only through Mod2Common (which drags in Arduino.h + the Pico SDK).
// Moving the maths here lets the VCV Rack ports reuse the exact same filters,
// soft-clippers and noise as the firmware, instead of each module re-deriving a
// biquad. Depends only on sc_math.h -> <math.h>/<stdint.h>; float, no heap, no
// STL. Compiles on AVR, RP2350 and the desktop.
//
// The firmware keeps using mod2:: for hardware (PWM/IRQ setup, pins); these
// sc:: versions are the shareable signal-processing half.
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. The blocks lifted out of Mod2Common originate in HAGIWO's CC0 1.0
// MOD2 firmware; CC0 places no conditions on derivative works.

#include "sc_math.h"

namespace sc {

// --------------------------------------------------
// xorshift32 PRNG (deterministic, platform-identical). Seed with any non-zero.
// --------------------------------------------------
inline uint32_t xorshift32(uint32_t& state) {
  state ^= state << 13;
  state ^= state >> 17;
  state ^= state << 5;
  return state;
}

// One white-noise sample in -1..+1 from an xorshift state (replaces rand()-based
// fills so firmware and Rack get identical noise from the same seed).
inline float noise1f(uint32_t& state) {
  return (float)(xorshift32(state) >> 8) * (2.0f / 16777216.0f) - 1.0f;
}

// Triangular-PDF (TPDF) dither in the open interval (-1, +1), from two
// independent uniforms subtracted. Add one *LSB-scaled* sample to a signal just
// before quantising it (e.g. the 10-bit PWM DAC): it decorrelates the
// quantisation error from the signal, trading gritty, program-dependent
// quantisation distortion for a benign, constant low-level hiss. TPDF (2 LSB
// p-p) also flattens noise modulation, which RPDF (1 LSB) does not.
inline float tpdfDither(uint32_t& state) {
  const float a = (float)(xorshift32(state) >> 8) * (1.0f / 16777216.0f);  // [0,1)
  const float b = (float)(xorshift32(state) >> 8) * (1.0f / 16777216.0f);  // [0,1)
  return a - b;
}

// --------------------------------------------------
// 2-pole biquad band-pass (RBJ cookbook, constant skirt, peak gain = Q).
// Identical maths to mod2::Biquad.
// --------------------------------------------------
struct Biquad {
  float b0 = 0, b1 = 0, b2 = 0, a1 = 0, a2 = 0;
  float x1 = 0, x2 = 0, y1 = 0, y2 = 0;

  void reset() { x1 = x2 = y1 = y2 = 0; }

  // Band-pass at centre frequency `fc` (Hz), quality `q`, sample rate `fs` (Hz).
  void setBandpass(float fc, float q, float fs) {
    float w0 = kTwoPi * fc / fs;
    float sw = sinf(w0), cw = cosf(w0);
    float alpha = sw / (2.0f * q);
    float nb0 = q * alpha, nb2 = -q * alpha;
    float na0 = 1.0f + alpha, na1 = -2.0f * cw, na2 = 1.0f - alpha;
    float ia0 = 1.0f / na0;
    b0 = nb0 * ia0;
    b1 = 0.0f;
    b2 = nb2 * ia0;
    a1 = na1 * ia0;
    a2 = na2 * ia0;
  }

  inline float process(float x0) {
    float y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
    return y0;
  }
};

// --------------------------------------------------
// tanh soft-clip, normalised to reach +/-1 at the input extremes.
// `rate` controls hardness (larger = harder). Matches mod2::softClipTanh.
// --------------------------------------------------
inline float softClipTanh(float x, float rate) {
  return tanhf(rate * x) / tanhf(rate);
}

// Cubic soft-saturator / smooth limiter, saturates to +/-1. Matches mod2::softSat.
inline float softSat(float x) {
  if (x > 3.0f) return 1.0f;
  if (x < -3.0f) return -1.0f;
  float x2 = x * x;
  return x * (27.0f + x2) / (27.0f + 9.0f * x2);
}

// --------------------------------------------------
// One-pole DC-blocking high-pass. Matches mod2::DcBlocker.
// --------------------------------------------------
struct DcBlocker {
  float x1 = 0, y1 = 0;
  float alpha = 0.998f;
  inline float process(float in) {
    float out = in - x1 + alpha * y1;
    x1 = in;
    y1 = out;
    return out;
  }
};

// The MOD2 audio rate, 150 MHz / 4096 (mod2::AUDIO_FS; this header cannot
// include Mod2Common).
constexpr float kMod2AudioFs = 150000000.0f / 4096.0f;  // 36621.09 Hz

// --------------------------------------------------
// The MOD2 effects' input DC blocker, for a host at any rate (the Rack
// modules and the web glue). Each MOD2 effect firmware puts its ADC input
// through a DcBlocker at kMod2AudioFs: alpha 0.998, a corner of 11.67 Hz.
// This filter keeps that corner, and the gain of 2 / (1 + 0.998) above it,
// at every rate. The firmware keeps its own DcBlocker unchanged. A new
// sample time only gives a new coefficient on the next sample; the state
// carries on (a Rack sample-rate change does not clear it).
// --------------------------------------------------
struct InputDcBlocker {
  float x1 = 0.0f, y1 = 0.0f;
  float alpha = 0.998f;  // pole at the current rate
  float gain = 1.0f;     // keeps the hardware's gain above the corner
  float dt = -1.0f;      // sample time that alpha and gain were made for

  void reset() { x1 = y1 = 0.0f; }

  float process(float in, float dtNow) {
    if (dtNow != dt) {
      dt = dtNow;
      alpha = expf(logf(0.998f) * kMod2AudioFs * dt);
      gain = (1.0f + alpha) / (1.0f + 0.998f);
    }
    // audioIn() first: a NaN, an infinity or a huge sample becomes 0 and
    // never reaches the state.
    in = audioIn(in);
    const float out = in - x1 + alpha * y1;
    x1 = in;
    // In silence the state decays toward 0; snap it there before it turns
    // subnormal.
    y1 = fabsf(out) < 1e-20f ? 0.0f : out;
    return y1 * gain;
  }
};

// --------------------------------------------------
// The clock rule of the MOD2 clocked delays (delay, glitch delay, tape echo,
// reverse delay), for the Rack modules and the web glue. A period is the
// number of samples from one rising edge to the next, if it is under
// `limit`. The clock sets the time from its second edge on. When its last
// edge is kLostPeriods periods old, or `limit` samples old, it lets go and
// forgets the period: a clock that comes back takes over again at its
// second edge. Time counts in whole samples: a float sum of dt drifts.
// --------------------------------------------------
struct ClockFollower {
  static constexpr uint32_t kLostPeriods = 4;
  uint32_t since = UINT32_MAX;  // samples since the last edge (UINT32_MAX: none)
  uint32_t period = 0;          // samples between the last two edges (0: none)

  void reset() {
    since = UINT32_MAX;
    period = 0;
  }

  // Advance one sample; `edge` is a rising edge on this sample. Returns true
  // while the clock sets the time.
  bool process(bool edge, uint32_t limit) {
    if (since != UINT32_MAX) since++;
    if (edge) {
      // The first edge only starts the count. An edge `limit` samples or more
      // after the last one is no period, and the old period must not lead on.
      period = since < limit ? since : 0;
      since = 0;
    } else if (since != UINT32_MAX &&
               (since >= limit || (period > 0 && since >= kLostPeriods * period))) {
      reset();
    }
    return period > 0;
  }
};

// --------------------------------------------------
// The MOD2 LED blink code: after a button press, the LED flashes a count
// (for example the new mode's number, mode + 1), 120 ms on and 120 ms off.
// A dark phase follows the last flash too, so the count reads as n dark
// gaps when the LED was lit before the press. Then the LED goes back to its
// normal display. Time is in seconds, so the sketch's loop() can pass the
// milliseconds that passed, and a Rack module or the web glue its dt per
// sample or per block.
// --------------------------------------------------
struct BlinkCode {
  static constexpr float kPhaseSec = 0.12f;
  static constexpr uint8_t kMaxFlashes = 127;  // 2 * 127 phases fit a uint8_t
  uint8_t phasesLeft = 0;  // phases still to show; even = on, 0 = no blink
  float phaseSec = 0.0f;   // seconds left in this phase

  void start(uint8_t flashes) {
    if (flashes > kMaxFlashes) flashes = kMaxFlashes;
    phasesLeft = (uint8_t)(2 * flashes);
    phaseSec = kPhaseSec;
  }
  void reset() { phasesLeft = 0; }
  bool active() const { return phasesLeft > 0; }

  // Advance `dt` seconds. A NaN dt ends the blink: every comparison with a
  // NaN is false, so without this check the blink would hold for good.
  void process(float dt) {
    if (phasesLeft == 0) return;
    if (dt != dt) {
      phasesLeft = 0;
      return;
    }
    phaseSec -= dt;
    while (phaseSec <= 0.0f && phasesLeft > 0) {
      phasesLeft--;
      phaseSec += kPhaseSec;
    }
  }

  // The LED level: the blink while it runs, else `normal`.
  float level(float normal) const {
    if (phasesLeft == 0) return normal;
    return (phasesLeft & 1) ? 0.0f : 1.0f;
  }
};

// --------------------------------------------------
// Fixed 2-pole low-pass used to smooth the PWM output before the DAC.
// Matches mod2::OutputLpBiquad (same hard-coded coefficients).
// --------------------------------------------------
struct OutputLpBiquad {
  float x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  inline float process(float in) {
    constexpr float B0 = 0.1518f, B1 = 0.3036f, B2 = 0.1518f;
    constexpr float A1 = -0.5765f, A2 = 0.1838f;
    float out = B0 * in + B1 * x1 + B2 * x2 - A1 * y1 - A2 * y2;
    x2 = x1;
    x1 = in;
    y2 = y1;
    y1 = out;
    return out;
  }
};

// --------------------------------------------------
// Mono delay line over a caller-provided int16 buffer (no heap, per the
// SynthCore rules): the firmware hands it a static SRAM arena, the Rack ports
// hand it a vector sized for the engine sample rate. int16 storage keeps the
// memory budget identical on both platforms (and matches the PWM path's
// resolution). Fractional read with linear interpolation. Shared by
// DelayFxCore and TapeEchoCore.
// --------------------------------------------------
struct DelayLine {
  int16_t* buf = nullptr;
  uint32_t len = 0;       // capacity in samples
  uint32_t writeIdx = 0;  // next slot to be written

  void init(int16_t* b, uint32_t n) {
    buf = b;
    len = n;
    writeIdx = 0;
    clear();
  }

  void clear() {
    for (uint32_t i = 0; i < len; i++) buf[i] = 0;
  }

  // Push one sample (clamped to -1..+1).
  inline void write(float x) {
    x = clampf(x, -1.0f, 1.0f);
    buf[writeIdx] = (int16_t)(x * 32767.0f);
    if (++writeIdx >= len) writeIdx = 0;
  }

  // Read `delaySamples` behind the most recent write() (1 = last sample
  // written), fractional, linear interp. Valid range 1 .. len-2.
  inline float read(float delaySamples) const {
    delaySamples = clampf(delaySamples, 1.0f, (float)(len - 2));
    const uint32_t d0 = (uint32_t)delaySamples;
    const float fr = delaySamples - (float)d0;
    // writeIdx points at the NEXT slot, so "delay d0" lives at writeIdx - d0.
    uint32_t i0 = writeIdx + len - d0;
    if (i0 >= len) i0 -= len;
    uint32_t i1 = (i0 == 0) ? len - 1 : i0 - 1;  // one sample older
    const float s0 = (float)buf[i0] * (1.0f / 32768.0f);
    const float s1 = (float)buf[i1] * (1.0f / 32768.0f);
    return s0 + (s1 - s0) * fr;
  }
};

// --------------------------------------------------
// Drum accent (IN2), shared by kick, clap, hihat and fm-drum. A level above
// the threshold is "high", and a high accent cuts the output by 6 dB. The
// firmwares read IN2 as a digital pin, so they call only drumAccentGain.
// --------------------------------------------------
constexpr float kDrumAccentThresholdV = 1.0f;
constexpr float kDrumAccentGain = 0.5f;  // -6 dB

inline bool drumAccentHigh(float volts) {
  return volts > kDrumAccentThresholdV;
}

inline float drumAccentGain(bool high) {
  return high ? kDrumAccentGain : 1.0f;
}

// One-pole low-pass coefficient for cutoff `fc` (Hz) at timestep `dt`:
// y += (x - y) * onePoleCoef(fc, dt). Cheap and stable for fc*dt << 1.
inline float onePoleCoef(float fc, float dt) {
  const float a = kTwoPi * fc * dt;
  return a > 0.99f ? 0.99f : a;
}

// --------------------------------------------------
// Q12 fixed-point sample-playback helpers (for the sample-based voices).
// Match mod2:: equivalents.
// --------------------------------------------------
constexpr uint32_t FRAC_BITS = 12;
constexpr uint32_t FRAC_ONE = 1UL << FRAC_BITS;
constexpr uint32_t FRAC_MASK = FRAC_ONE - 1;

inline int16_t readPCM16LE(const uint8_t* base, uint32_t idx) {
  uint32_t byteIndex = idx << 1;
  return (int16_t)(base[byteIndex] | (base[byteIndex + 1] << 8));
}

inline int16_t lerpFixed(int16_t s1, int16_t s2, uint32_t frac) {
  return (int16_t)(((int32_t)s1 * (int32_t)(FRAC_ONE - frac) +
                    (int32_t)s2 * (int32_t)frac) >> FRAC_BITS);
}

}  // namespace sc
