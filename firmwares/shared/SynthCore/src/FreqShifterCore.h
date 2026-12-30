#pragma once

// Freq Shifter — Bode-style single-sideband frequency shifter core.
//
// Used by:
//   - firmwares/hagiwo-mod2/mod2-freq-shifter/mod2-freq-shifter.ino
//   - rack-plugins/src/mod2-freq-shifter.cpp
//   - web/modules/mod2-freq-shifter.cpp
//
// Very Buchla: shifts every partial by a fixed Hz amount (not a ratio), so a
// harmonic source turns inharmonic — a barberpole shimmer at small shifts,
// clangor at large ones. This is a Bode/Hilbert single-sideband modulator, not
// ring modulation: ring mod produces BOTH sum and difference sidebands, an SSB
// shifter keeps only one.
//
// Signal path:
//   1. A wide-band Hilbert transform splits the input into two quadrature
//      copies I and Q (90 deg apart). It is built from a two-path IIR
//      phase-difference network: two cascades of second-order allpasses (the
//      z^-2 "polyphase halfband" form  A(z) = (a - z^-2)/(1 - a z^-2)), plus a
//      one-sample delay on the first path. The 8 fixed coefficients below are
//      Olli Niemitalo's 8th-order set; each section uses the square of its
//      published value. Measured, the two branches stay within 1 deg of 90 deg
//      from about 0.00044*fs up to 0.49*fs (16 Hz at 36,621 Hz, 21 Hz at
//      48 kHz, 42 Hz at 96 kHz, 85 Hz at 192 kHz), and the unwanted sideband is 44 to 74 dB
//      down for a sine from 100 Hz to 10 kHz. Because the coefficients are
//      fixed (not recomputed per rate), the network is cheap and behaves the
//      same relative to the sample rate on every target: only its low edge
//      in Hz moves with the rate.
//   2. A quadrature carrier e^{j*theta} is advanced by phasor rotation (a
//      complex multiply per sample + a cheap renormalisation) instead of a
//      sinf() per sample — one cos/sin pair is taken only when the shift
//      frequency changes. This also gives sub-Hz precision for slow barberpole
//      shifts without a wide phase accumulator.
//   3. SSB combine:  USB = I*cos + Q*sin  (shift up by |f|)
//                    LSB = I*cos - Q*sin  (shift down by |f|)
//      (Q leads I by 90 deg, so the signs are the reverse of the textbook's.)
//      The `sideband` control crossfades USB<->LSB; at 0.5 the Q term cancels
//      and only I*cos survives, i.e. plain amplitude/ring-mod (both sidebands).
//   4. A feedback path (shifted output soft-limited + DC-blocked back into the
//      input) spirals the barberpole — the magic of the effect. A sine at f
//      gives copies at f + n*shift, each smaller by the feedback amount.
//      The loop has no delay line: its only delay is one sample plus the
//      allpass network's group delay (2.6 ms at 100 Hz, 0.3 ms at 1 kHz). A
//      two-sample average in the loop keeps it stable at full feedback.
//
// A gentle ~30 Hz input high-pass tames the allpass network's image leakage
// below ~50 Hz (the README's open question — the HP is the chosen answer, and
// it is applied in the shared core so firmware and Rack behave identically).
//
// Pure C++: depends only on sc_math.h / sc_dsp.h (<math.h>/<stdint.h>). No
// Arduino.h, rack.hpp or Pico SDK; float only, no heap, no STL — compiles on
// AVR, RP2350 and the desktop.
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. Derived from
// firmwares/hagiwo-mod2/mod2-freq-shifter/mod2-freq-shifter.ino, an original
// maddie synths firmware by Madelyn Yeary, released under CC0 1.0.

#include <math.h>
#include <stdint.h>

#include "sc_dsp.h"
#include "sc_math.h"

namespace sc {

// Shift range (BUTTON short-press cycles these on hardware).
enum FreqShifterRange : uint8_t {
  FREQSHIFT_20 = 0,    // +/-20 Hz  — slow barberpole phasing
  FREQSHIFT_200 = 1,   // +/-200 Hz — inharmonic shimmer
  FREQSHIFT_1000 = 2,  // +/-1 kHz  — full clangor
  FREQSHIFT_RANGE_COUNT = 3
};

// Range select -> maximum |shift| in Hz.
inline float freqShifterRangeHz(uint8_t range) {
  const float r[3] = {20.0f, 200.0f, 1000.0f};
  return r[range < FREQSHIFT_RANGE_COUNT ? range : FREQSHIFT_1000];
}

// POT1 -> signed shift in Hz. Bipolar: pot=0.5 is 0 Hz (centre detent), with a
// signed-square taper so there is fine control near zero (slow barberpole) and
// coarse control toward the extremes. `rangeHz` from freqShifterRangeHz().
inline float freqShifterShiftHz(float pot01, float rangeHz) {
  // clampNanHi: a NaN pot must not reach the carrier as a NaN shift.
  float v = clampNanHi(pot01, 0.0f, 1.0f) * 2.0f - 1.0f;  // -1 .. +1
  const float detent = 0.02f;
  if (v > -detent && v < detent) return 0.0f;         // centre detent = 0 Hz
  // Rescale past the detent so the range stays continuous, then square-taper.
  float s = (v > 0.0f ? v - detent : v + detent) / (1.0f - detent);
  return s * fabsf(s) * rangeHz;
}

// POT2 -> feedback amount (0 .. 0.98; kept below 1 so the spiral stays stable).
inline float freqShifterFeedback(float pot01) {
  return clampNanHi(pot01, 0.0f, 1.0f) * 0.98f;
}

// --------------------------------------------------
// Second-order z^-2 allpass: A(z) = (a - z^-2)/(1 - a z^-2), the polyphase
// halfband form. |a| < 1 -> stable, magnitude flat.
// --------------------------------------------------
struct AllpassZ2 {
  float a = 0.0f;
  float x1 = 0.0f, x2 = 0.0f, y1 = 0.0f, y2 = 0.0f;

  void reset() { x1 = x2 = y1 = y2 = 0.0f; }

  inline float process(float x) {
    // y[n] = a*(x[n] + y[n-2]) - x[n-2]
    float y = a * (x + y2) - x2;
    // In silence the state would decay into the subnormal range and stay
    // there. Below 1e-18 it snaps to 0, as the PhaserCore.h stages do.
    if (fabsf(y) < 1e-18f) y = 0.0f;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    return y;
  }
};

// Niemitalo 8th-order halfband coefficients, split into the two allpass paths.
// Path 0 -> in-phase (I); path 1 (+ a one-sample delay) -> quadrature (Q).
// These are the a values for the (a - z^-2)/(1 - a z^-2) sections above.
constexpr float kHilbertA0[4] = {0.6923877778065425f, 0.9360654322959897f,
                                 0.9882295226342303f, 0.9987488452737916f};
constexpr float kHilbertA1[4] = {0.4021921162426558f, 0.8561710882420950f,
                                 0.9722909545651841f, 0.9952884791278916f};

struct FreqShifterCore {
  // Parameters (write directly; see the mappers above).
  float shiftHz = 0.0f;    // signed carrier frequency (Hz); + = up, - = down
  float feedback = 0.0f;   // 0 .. ~0.98
  float sideband = 0.0f;   // 0 up (USB) .. 0.5 both (ring-mod) .. 1 down (LSB)
  float wet = 1.0f;        // 0 dry .. 1 fully wet
  bool flip = false;       // IN1 gate: negate the shift direction
  uint8_t range = FREQSHIFT_1000;  // FreqShifterRange (informational; POT maps it)

  // State — Hilbert network.
  AllpassZ2 apI[4];
  AllpassZ2 apQ[4];
  float iDelay = 0.0f;     // one-sample delay on the I path

  // State — quadrature carrier (phasor rotation).
  float carCos = 1.0f, carSin = 0.0f;  // current carrier e^{j theta}
  float rotCos = 1.0f, rotSin = 0.0f;  // per-sample rotation increment
  float rotHzUsed = 1e30f;             // shift the increment was computed for

  // State — smoothing + feedback.
  float shiftSm = 0.0f;    // smoothed shift (Hz)
  float sideSm = 0.0f;     // smoothed sideband blend
  float wetSm = 1.0f;      // smoothed mix
  float fbState = 0.0f;    // last shifted sample fed back
  float fbPrev = 0.0f;     // the sample before it, for the Nyquist zero
  float inHpLp = 0.0f;     // input high-pass (one-pole LP subtracted)
  DcBlocker fbDc;          // DC block in the feedback loop

  void reset() {
    for (int i = 0; i < 4; i++) {
      apI[i].reset();
      apQ[i].reset();
    }
    iDelay = 0.0f;
    carCos = 1.0f;
    carSin = 0.0f;
    rotCos = 1.0f;
    rotSin = 0.0f;
    rotHzUsed = 1e30f;
    shiftSm = 0.0f;
    sideSm = 0.0f;
    wetSm = wet;
    fbState = 0.0f;
    fbPrev = 0.0f;
    inHpLp = 0.0f;
    fbDc = DcBlocker();
    // Niemitalo's sections use the square of each published coefficient.
    // With the plain value the phase error reached 4 deg at 1 kHz and 13 deg
    // at 5 kHz at 48 kHz.
    for (int i = 0; i < 4; i++) {
      apI[i].a = kHilbertA0[i] * kHilbertA0[i];
      apQ[i].a = kHilbertA1[i] * kHilbertA1[i];
    }
  }

  // 0..1 brightness for the panel LED — rotates at the carrier (shift) rate;
  // visibly spins for slow barberpole shifts, solid-looking above.
  float ledLevel() const { return 0.5f + 0.5f * carSin; }

  // Advance one sample of `dt` seconds and return the wet/dry output.
  float process(float in, float dt) {
    // A NaN or infinite sample would stay in the allpass states for good
    // (see audioIn in sc_math.h).
    in = audioIn(in);

    // --- smooth the user params (no zipper, especially on shift) ---------
    // Each smoother snaps to its target when it is near: one whose target is
    // 0 would otherwise decay into the subnormal range and stay there. The
    // shift snap also stops the sinf/cosf pair below once the glide ends.
    const float pc = onePoleCoef(30.0f, dt);
    shiftSm += (shiftHz - shiftSm) * pc;
    if (fabsf(shiftHz - shiftSm) < 1e-4f) shiftSm = shiftHz;
    sideSm += (sideband - sideSm) * pc;
    if (fabsf(sideband - sideSm) < 1e-6f) sideSm = sideband;
    // The mix is smoothed too. The shifted signal is not in phase with the
    // input, so a mix jump from 0 to 1 stepped the output by up to 8.9 V.
    wetSm += (wet - wetSm) * pc;
    if (fabsf(wet - wetSm) < 1e-6f) wetSm = wet;

    // --- gentle ~30 Hz input high-pass (hides sub-50 Hz image leakage) ---
    inHpLp += (in - inHpLp) * pc;
    if (fabsf(inHpLp) < 1e-18f) inHpLp = 0.0f;  // no subnormals in silence
    const float hp = in - inHpLp;

    // --- feedback into the Hilbert input --------------------------------
    const float x = hp + feedback * fbState;

    // --- Hilbert transform: two allpass cascades, I delayed one sample --
    // The one-sample delay belongs on the kHilbertA0 path. On the other
    // path the error grew with frequency: 19 deg at 1 kHz and 88 deg at
    // 5 kHz at 48 kHz, so the unwanted sideband was only 17 dB down at 1 kHz.
    float iNew = x;
    for (int k = 0; k < 4; k++) iNew = apI[k].process(iNew);
    const float iSig = iDelay;  // z^-1 on the I path
    iDelay = iNew;
    float qSig = x;
    for (int k = 0; k < 4; k++) qSig = apQ[k].process(qSig);

    // --- carrier phasor: recompute the rotation increment only when the
    //     (smoothed) shift changed, then rotate + renormalise ------------
    const float f = flip ? -shiftSm : shiftSm;
    if (fabsf(f - rotHzUsed) > 1e-3f) {
      const float ang = kTwoPi * f * dt;
      rotCos = cosf(ang);
      rotSin = sinf(ang);
      rotHzUsed = f;
    }
    const float nc = carCos * rotCos - carSin * rotSin;
    const float ns = carSin * rotCos + carCos * rotSin;
    // Cheap magnitude renormalisation (Newton step for 1/sqrt near 1).
    const float corr = 1.5f - 0.5f * (nc * nc + ns * ns);
    carCos = nc * corr;
    carSin = ns * corr;

    // --- single-sideband combine ----------------------------------------
    const float usb = iSig * carCos + qSig * carSin;  // shift up by |f|
    const float lsb = iSig * carCos - qSig * carSin;  // shift down by |f|
    // Soft-saturate the shifted signal: the SSB combine (and any feedback
    // buildup) can transiently exceed +/-1, and softSat keeps the barberpole
    // spiral bounded and musical (nearly linear at normal levels).
    const float shifted = softSat(usb + (lsb - usb) * sideSm);

    // --- feedback state: DC-block the (already limited) output -----------
    // In silence the DC blocker's state would decay into the subnormal range
    // and stay there. Below 1e-18 it snaps to 0, as in PhaserCore.h.
    float fb = fbDc.process(shifted);
    if (fabsf(fb) < 1e-18f) fb = fbDc.y1 = 0.0f;
    // The two-sample average puts a zero at Nyquist. Near Nyquist the
    // Hilbert pair is not in quadrature, so a tone at fs/2 - shift came back
    // with a gain above 1. With strong feedback and some up shifts (for
    // example 325 Hz at 48 kHz) the loop then held a tone at fs/2 - shift
    // for good. In the loop the average costs 0.7 dB at fs/8 (6 kHz at
    // 48 kHz) and 3 dB at fs/4.
    fbState = 0.5f * (fb + fbPrev);
    fbPrev = fb;

    return in + (shifted - in) * wetSm;
  }
};

}  // namespace sc
