#pragma once

// Claves percussion voice — the shared core of the Claves module.
//
// Used by:
//   - firmwares/hagiwo-mod2/mod2-claves/mod2-claves.ino  (renders TABLE_SZ samples per strike)
//   - rack-plugins/src/mod2-claves.cpp                   (renders live, one sample per process)
//   - web/modules/mod2-claves.cpp                        (the web module, compiled to wasm)
//
// clavesMapParams() holds the knob ranges, so all three targets map the knobs
// the same way.
//
// A strike is a fixed-length window (kStrikeDuration seconds) of a sine<->triangle
// morph multiplied by an exponential-decay envelope, with a raised-cosine fade
// over the final 5% to kill the click. Both platforms drive it one sample at a
// time, passing their own dt, so it is sample-rate independent.
//
// Pure C++: depends only on sc_math.h. No Arduino / Rack / Pico SDK.
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. Derived from firmwares/hagiwo-mod2/mod2-claves/mod2-claves.ino,
// HAGIWO's CC0 1.0 firmware; CC0 places no conditions on derivative works.

#include "sc_math.h"

namespace sc {

// Strike length in seconds. Mirrors the firmware's 8192-sample table at the
// MOD2 audio rate (AUDIO_FS = 150 MHz / 4096 = 36621.09375 Hz), derived from
// the same constants so dt/strikeDuration is exactly 1/8192 during the
// firmware table fill. Kept as a constant so the VCV Rack port produces an
// identically-long strike at any host sample rate.
constexpr float kClavesStrikeDuration = (8192.0f * 4096.0f) / 150000000.0f;  // ~0.2237 s

// Where the anti-click tail fade begins, as a fraction of the strike.
constexpr float kClavesFadeStart = 0.95f;

// Sine/triangle morph at normalised phase `phase01` (0..1). morph=0 -> sine,
// morph=1 -> triangle (triangle built as (2/pi)*asin(sin)). This is the exact
// waveform shared by firmware and VCV Rack.
inline float sineTriMorph(float phase01, float morph) {
  const float ph = phase01 * kTwoPi;
  const float s = sinf(ph);
  const float t = (2.0f / kPi) * asinf(clampf(s, -1.0f, 1.0f));
  return s * (1.0f - morph) + t * morph;
}

// One rendered sample: audio in -1..+1 and the envelope value in 0..1 (the
// firmware uses the latter for LED brightness).
struct ClavesFrame {
  float audio;
  float env;
};

// The values a strike takes from the three knobs and the pitch CV.
struct ClavesParams {
  float decayRate;  // envelope decay, 1..10
  float waveMorph;  // 0 = sine, 1 = triangle
  float freq;       // oscillator frequency (Hz), 1..1500
};

// Map the controls to a strike. The caller passes the knobs as 0..1 with
// clockwise = more, and the pitch CV in volts.
//   decay01 -> decayRate 1..10
//   wave01  -> waveMorph 0..1
//   pitch01 -> 0..5 "volts" of pitch; the CV adds 1 V/oct on top, and
//              freq = 50 Hz * 2^level, kept in 1..1500 Hz
// The firmware passes 0 V for the CV, because its pitch pot and CV share one
// pin. It inverts that reading first, because the hardware inverts the pot.
inline ClavesParams clavesMapParams(float decay01, float wave01, float pitch01, float cvVolts) {
  ClavesParams p;
  p.decayRate = 1.0f + 9.0f * decay01;
  p.waveMorph = wave01;
  const float level = pitch01 * 5.0f + cvVolts;
  p.freq = clampNanHi(50.0f * powf(2.0f, level), 1.0f, 1500.0f);
  return p;
}

struct ClavesCore {
  bool playing = false;
  float strikePhase = 0.0f;  // 0..1 across the strike window
  float oscPhase = 0.0f;     // 0..1 oscillator phase
  float decayRate = 5.0f;    // envelope decay (1..10)
  float waveMorph = 0.0f;    // 0 = sine, 1 = triangle
  float freq = 200.0f;       // oscillator frequency (Hz)

  // Begin a new strike with freshly sampled controls.
  void strike(float decayRate_, float waveMorph_, float freqHz) {
    decayRate = decayRate_;
    waveMorph = waveMorph_;
    freq = freqHz;
    strikePhase = 0.0f;
    oscPhase = 0.0f;
    playing = true;
  }

  void reset() {
    playing = false;
    strikePhase = 0.0f;
    oscPhase = 0.0f;
  }

  // Render one sample and advance by `dt` seconds. Returns silence once the
  // strike window has elapsed (and clears `playing`). `strikeDuration` is the
  // window length in seconds (default kClavesStrikeDuration).
  ClavesFrame process(float dt, float strikeDuration = kClavesStrikeDuration) {
    ClavesFrame f;
    f.audio = 0.0f;
    f.env = 0.0f;
    if (!playing) return f;

    float env = expf(-decayRate * strikePhase);
    float y = sineTriMorph(oscPhase, waveMorph) * env;

    // Raised-cosine fade over the final 5% to prevent a click.
    if (strikePhase >= kClavesFadeStart) {
      const float mu = (strikePhase - kClavesFadeStart) / (1.0f - kClavesFadeStart);
      const float fade = 1.0f - raisedCosine(mu);
      y *= fade;
      env *= fade;
    }

    f.audio = y;
    f.env = env;

    // Advance oscillator (wrapped) and the strike window.
    oscPhase += freq * dt;
    oscPhase -= floorf(oscPhase);
    strikePhase += dt / strikeDuration;
    if (strikePhase >= 1.0f) {
      playing = false;
      f.audio = 0.0f;
      f.env = 0.0f;
    }
    return f;
  }
};

}  // namespace sc
