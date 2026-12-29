#pragma once

// Lorenz-attractor voice — the shared core of the Butterfly module.
//
// Used by:
//   - firmwares/hagiwo-mod1/mod1-butterfly/mod1-butterfly.ino  (one Euler step per loop)
//   - rack-plugins/src/mod1-butterfly.cpp                      (sub-stepped at audio rate)
//   - web/modules/mod1-butterfly.cpp                           (the web module, compiled to wasm)
//
// The core holds the parameter map, the blink period and the Euler step. Each
// caller keeps its own blink timer.
//
// Pure C++: depends only on sc_math.h. No Arduino / Rack / Pico SDK.
//
// License:
// MIT License, Copyright (c) 2025 Robert Heel, Copyright (c) 2026 Madelyn
// Yeary — see LICENSE.md in this library. Derived from
// firmwares/hagiwo-mod1/mod1-butterfly/mod1-butterfly.ino, itself
// forked from Robert Heel's MIT-licensed hgw-mod1-firmwares
// (github.com/rob-scape/hgw-mod1-firmwares) — MIT to MIT, so both notices
// above travel with this header.

#include "sc_math.h"

namespace sc {

// Lorenz parameters mapped from the three panel pots, plus the integration step
// size selected by POT1 (firmware's select3FromAdc on the same pot).
struct LorenzParams {
  float sigma;
  float rho;
  float beta;
  float dt;
};

// Map the normalised panel controls (0..1) to Lorenz parameters, exactly like
// mod1-butterfly: POT1 -> sigma (and step size), POT2 -> rho, POT3 -> beta.
// `slow` is the latched slow-mode toggle. Pass adc/1023 from firmware or the
// raw 0..1 knob value from VCV Rack — both produce identical results.
inline LorenzParams lorenzMapParams(float pot1, float pot2, float pot3, bool slow) {
  LorenzParams p;
  p.sigma = mapClampf(pot1, 0.0f, 1.0f, slow ? 1.0f : 5.0f, slow ? 10.0f : 20.0f);
  p.rho = mapClampf(pot2, 0.0f, 1.0f, 20.0f, 50.0f);
  p.beta = mapClampf(pot3, 0.0f, 1.0f, 1.0f, 4.0f);

  const uint8_t stepMode = select3(pot1);
  if (slow) {
    p.dt = (stepMode == 0) ? 0.0001f : (stepMode == 1) ? 0.0005f : 0.001f;
  } else {
    p.dt = (stepMode == 0) ? 0.001f : (stepMode == 1) ? 0.005f : 0.01f;
  }
  return p;
}

// Blink period of the LED in ms for the step size `dt` (seconds). A bigger step
// runs the attractor faster, so the LED blinks faster: 500 ms at a dt of 50 us
// down to 50 ms at 10 ms. The result is not rounded. The firmware rounds it up to
// a whole ms.
inline float lorenzBlinkMs(float dt) {
  return clampf(mapf(dt * 1e6f, 50.0f, 10000.0f, 500.0f, 50.0f), 50.0f, 500.0f);
}

// The attractor state. x/y are naturally bipolar (~+/-30), z is unipolar
// (~0..50). reset() restores the firmware's power-on seed.
struct LorenzCore {
  float x = 0.1f;
  float y = 0.0f;
  float z = 0.0f;

  void reset() {
    x = 0.1f;
    y = 0.0f;
    z = 0.0f;
  }

  // Advance the system by one Euler step of size `dt`. Self-heals to the seed
  // if extreme settings blow the state up to NaN/Inf.
  inline void step(float sigma, float rho, float beta, float dt) {
    const float dx = sigma * (y - x);
    const float dy = x * (rho - z) - y;
    const float dz = x * y - beta * z;
    x += dx * dt;
    y += dy * dt;
    z += dz * dt;
    if (!isFiniteF(x) || !isFiniteF(y) || !isFiniteF(z)) reset();
  }
};

}  // namespace sc
