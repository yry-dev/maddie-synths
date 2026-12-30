#pragma once

// Spectral Freeze — FFT-domain infinite sustain / phase-vocoder freeze core.
//
// Used by:
//   - firmwares/hagiwo-mod2/mod2-spectral-freeze/mod2-spectral-freeze.ino
//   - rack-plugins/src/mod2-spectral-freeze.cpp
//
// Freeze the *spectrum* rather than the waveform: an STFT analyses the input,
// and on freeze the per-bin magnitudes are held while each bin's phase keeps
// advancing (by the frequency the bin measured before the freeze, plus optional
// random jitter). The result is an endless, motionless-yet-alive pad captured
// from any instant of sound. Resynthesis is an inverse FFT + windowed
// 75%-overlap-add, so the unfrozen path reconstructs the input to unity, and
// the freeze engages with a click-free Cartesian-domain crossfade.
//
// Each spectral peak advances by its measured frequency (its phase change over
// one hop), and the bins around it keep their phase offset to it (identity
// phase locking). The old centre-frequency advance put a frozen 440 Hz sine on
// the nearest bin centres: -43 cents at 36,621 Hz, -73 cents at 48 kHz, +110
// cents at 96 kHz, 4 dB quieter, with the bins beating 22 dB deep. Now a frozen
// sine holds its level and its pitch: within 0.01 cent from 440 Hz up at 36,621
// to 48 kHz, 0.2 cent at 110 Hz on the hardware (2 cents at 48 kHz, where
// 110 Hz is only 2.3 bins from DC), with a level ripple under 0.5 dB, and no
// change in level after 10 minutes.
//
// Signal flow (classic phase vocoder):
//   input --window--> FFT --[hold mag / advance phase]--> IFFT --window--> OLA
//
// Structure (README: 1024-pt FFT, Hann, hop 256 = 75% overlap):
//   - N = 1024 point complex radix-2 FFT (twiddle + window tables filled by
//     init(); NO compile-time float tables, NO heap, NO STL).
//   - Hop H = 256 samples. Latency = N = 1024 samples (28.0 ms at 36,621 Hz,
//     21.3 ms at 48 kHz, 10.7 ms at 96 kHz): the unfrozen output is the input
//     delayed by exactly N samples, to -132 dB.
//   - The frame is set in samples, so the frame length in ms and the bin width
//     in Hz move with the sample rate (35.8 Hz bins at 36,621 Hz, 46.9 Hz at
//     48 kHz, 93.8 Hz at 96 kHz). Every time and rate that the hop sets (the
//     freeze attack, the AVG smoothing, the DRIFT walk, the capture crossfade,
//     the shimmer and the LED) scales with the hop length, so it keeps its
//     value in seconds; the tilt keeps its pivot and slope in Hz. At
//     kSpectralHwRate all of them are exactly the old per-hop constants.
//   - Per-hop cost (one FFT + one IFFT + per-bin mag/phase) lands in one
//     sample, every 256 samples. The firmware runs it in loop() behind ring
//     buffers (see the .ino), so the audio interrupt never waits for it; loop()
//     runs on core 0 with the interrupt, not on the second core. In VCV Rack
//     and in the web module, process() runs the whole frame inline at the hop
//     boundary: 12 to 18 us on a desktop CPU, in one sample.
//
// Pure C++: depends only on sc_math.h / sc_dsp.h (<math.h>/<stdint.h>). No
// Arduino.h, rack.hpp or Pico SDK; float only, no heap, no STL. (This is a
// MOD2/desktop-only engine — far too heavy for the AVR MOD1 target — but it
// still follows the SynthCore portability rules.)
//
// License:
// MIT License, Copyright (c) 2026 Madelyn Yeary — see LICENSE.md in this
// library. Derived from
// firmwares/hagiwo-mod2/mod2-spectral-freeze/mod2-spectral-freeze.ino, an
// original maddie synths firmware by Madelyn Yeary, released under CC0 1.0.

#include <math.h>
#include <stdint.h>
#include "sc_math.h"
#include "sc_dsp.h"

namespace sc {

// Freeze character (BUTTON short-press cycles these on hardware).
enum SpectralFreezeMode : uint8_t {
  SPFREEZE_SINGLE = 0,  // single captured frame (crispest)
  SPFREEZE_AVG = 1,     // ~4-frame averaged spectrum (smoother, less flutter)
  SPFREEZE_DRIFT = 2,   // slow bounded random walk of the bin magnitudes (alive)
  SPFREEZE_MODE_COUNT = 3
};

// POT1 -> per-bin phase-randomisation (shimmer/animation) depth, radians per
// hardware hop (7 ms; setRate() scales it to other hop lengths).
inline float spectralShimmerRad(float pot01) {
  return 0.6f * clampf(pot01, 0.0f, 1.0f);  // 0 = coherent tone .. ~0.6 rad jitter
}

// POT2 -> spectral tilt slope in nepers across the band (center 0.5 = flat,
// 0 = dark/low tilt, 1 = bright/high tilt). The gain is 0 dB at the pivot,
// 9155 Hz (a quarter of the hardware rate), and +/-6.1 dB at 0 Hz and at
// 18.3 kHz: 12 dB from edge to edge. The tilt also shapes the live signal.
inline float spectralTiltSlope(float pot01) {
  return (clampf(pot01, 0.0f, 1.0f) - 0.5f) * 2.0f * 1.40f;
}

// BUTTON+POT2 -> freeze engage crossfade ("attack/blend") time, 5 ms (snap)
// .. ~2 s (slow swell), exponential taper. 0.3 ~= the old 30 ms. A release
// does not use it: the live spectrum comes back within one frame.
inline float spectralAttackSec(float pot01) {
  return 0.005f * powf(400.0f, clampf(pot01, 0.0f, 1.0f));
}

// The MOD2 hardware audio rate, 150 MHz / 4096 (mod2::AUDIO_FS; a core cannot
// include Mod2Common). The per-hop constants below were tuned at this rate.
constexpr float kSpectralHwRate = 150000000.0f / 4096.0f;

struct SpectralFreezeCore {
  // ---- fixed structure (README: 1024 / hop 256 / 75% overlap) -------------
  static const int N = 1024;         // FFT size
  static const int H = 256;          // hop (75% overlap)
  static const int HALF = N / 2;     // Nyquist bin index
  static const int NB = N / 2 + 1;   // number of unique bins (DC..Nyquist)
  static const int LAT = N;          // reconstruction latency (samples, measured)

  // ---- parameters (write directly; see the mappers above) -----------------
  float shimmer = 0.0f;   // POT1 phase jitter depth (radians per 7 ms hop)
  float tiltSlope = 0.0f; // POT2 spectral tilt (nepers, +/- across band)
  float wet = 1.0f;       // MIX: 0 dry .. 1 frozen/live texture
  float attackSec = 0.03f;// BUTTON+POT2: freeze engage crossfade time
  uint8_t mode = SPFREEZE_SINGLE;
  bool freeze = false;    // IN2 freeze gate

  // ---- precomputed tables (filled by init()) ------------------------------
  float window[N];        // periodic Hann (analysis == synthesis window)
  float wr[HALF];         // twiddle cos(2*pi*t/N)
  float wi[HALF];         // twiddle sin(2*pi*t/N)
  uint16_t brev[N];       // bit-reversal permutation
  float nomOmega[NB];     // nominal per-hop phase advance per bin (radians)
  float normFreq[NB];     // bin centre over the hardware Nyquist, 0..1 (tilt)
  float invNorm = 1.0f;   // 1 / overlap-add COLA constant

  // ---- STFT state ---------------------------------------------------------
  float gInFIFO[N];       // sliding input frame (linear, shifted by H each hop)
  float gOutAccum[N];     // overlap-add accumulator (shifted by H each hop)
  float gOutHop[H];       // finalised output samples for the current hop
  float re[N], im[N];     // FFT workspace (also carries the live spectrum)
  float frozenMag[NB];    // held magnitude spectrum
  float capturedMag[NB];  // reference for DRIFT mean-reversion
  float phaseAcc[NB];     // running synthesis phase per bin
  float prevPhase[NB];    // live phase of each bin in the previous frame
  float omega[NB];        // measured phase advance per hop of each bin
  float basePhase[NB];    // frozen phase before shimmer (peaks advance it)
  float refPhase[NB];     // live phase at the freeze or capture (locking)
  float jitter[NB];       // each bin's shimmer random walk (radians)
  uint16_t peakOf[NB];    // the spectral peak each bin is locked to
  float freezeMix = 0.0f; // 0 live .. 1 frozen (smoothed per hop, anti-click)
  int rover = 0;          // sample cursor within the current hop (0..H-1)
  bool prevFreeze = false;
  int captureXfade = 0;   // hops left in a spectral-domain capture crossfade
  uint32_t rng = 0x1234abcdUL;
  float shimmerLfo = 0.0f;// 0..1 LED breathe phase (advances with shimmer)
  float ledEnv = 0.0f;    // smoothed input envelope for the unfrozen LED
  bool pendingCapture = false;

  // ---- rate-dependent constants (setRate(), when dt changes) --------------
  float rateDt = 0.0f;      // the dt these were computed for
  float hopScale = 1.0f;    // hop length over the hardware hop length
  float avgCoef = 0.25f;    // AVG smoothing per hop (~4 frames at the hardware)
  float driftRevert = 0.002f; // DRIFT mean reversion per hop
  float jitterScale = 1.0f; // sqrt(hopScale): random walks keep their rate
  int captureHops = 4;      // capture crossfade length (4 hops = 28 ms)
  float ledCoef = 0.001f;   // LED envelope one-pole per sample

  // -------------------------------------------------------------------------
  void init() {
    for (int i = 0; i < N; i++)
      window[i] = 0.5f - 0.5f * cosf(kTwoPi * (float)i / (float)N);
    for (int t = 0; t < HALF; t++) {
      wr[t] = cosf(kTwoPi * (float)t / (float)N);
      wi[t] = sinf(kTwoPi * (float)t / (float)N);
    }
    // Bit-reversal table for radix-2 (log2 N = 10 for N = 1024).
    int bits = 0;
    for (int t = N; t > 1; t >>= 1) bits++;
    for (int i = 0; i < N; i++) {
      uint32_t x = (uint32_t)i, r = 0;
      for (int b = 0; b < bits; b++) { r = (r << 1) | (x & 1u); x >>= 1; }
      brev[i] = (uint16_t)r;
    }
    for (int k = 0; k < NB; k++) {
      // Centre-bin phase advance over one hop, wrapped to (-pi, pi].
      float w = fmodf(kTwoPi * (float)k * (float)H / (float)N, kTwoPi);
      if (w > kPi) w -= kTwoPi;
      nomOmega[k] = w;
    }
    setRate(1.0f / kSpectralHwRate);
    // COLA constant: sum of window^2 over the hop grid (1.5 for Hann@75%).
    float c = 0.0f;
    for (int j = 0; j < N / H; j++) {
      float w = window[(j * H) % N];
      c += w * w;
    }
    invNorm = (c > 1e-6f) ? (1.0f / c) : 1.0f;
    reset();
  }

  void reset() {
    for (int i = 0; i < N; i++) { gInFIFO[i] = 0.0f; gOutAccum[i] = 0.0f; }
    for (int i = 0; i < H; i++) gOutHop[i] = 0.0f;
    for (int k = 0; k < NB; k++) {
      frozenMag[k] = 0.0f; capturedMag[k] = 0.0f; phaseAcc[k] = 0.0f;
      prevPhase[k] = 0.0f; omega[k] = nomOmega[k];
      basePhase[k] = 0.0f; refPhase[k] = 0.0f; jitter[k] = 0.0f;
      peakOf[k] = (uint16_t)k;
    }
    freezeMix = 0.0f;
    rover = 0;
    prevFreeze = false;
    captureXfade = 0;
    pendingCapture = false;
    shimmerLfo = 0.0f;
    ledEnv = 0.0f;
    rng = 0x1234abcdUL;
  }

  // Recompute the constants that depend on the sample rate. Each one equals
  // the old per-hop constant at kSpectralHwRate, and keeps its time in
  // seconds at any other rate. Runs at init() and when dt changes.
  void setRate(float dt) {
    rateDt = dt;
    hopScale = dt * kSpectralHwRate;
    // 1 / AUDIO_FS times AUDIO_FS rounds to one ulp off 1: make the hardware
    // use exactly the old constants.
    if (fabsf(hopScale - 1.0f) < 1e-6f) hopScale = 1.0f;
    if (hopScale == 1.0f) {
      avgCoef = 0.25f; driftRevert = 0.002f; ledCoef = 0.001f;
    } else {
      avgCoef = 1.0f - powf(0.75f, hopScale);
      driftRevert = 1.0f - powf(1.0f - 0.002f, hopScale);
      ledCoef = 1.0f - powf(1.0f - 0.001f, hopScale);
    }
    jitterScale = sqrtf(hopScale);
    captureHops = (int)(4.0f / hopScale + 0.5f);
    if (captureHops < 1) captureHops = 1;
    // The tilt's pivot and slope stay in Hz: the hardware's normFreq is
    // k / HALF, so a bin's frequency over the hardware Nyquist. Bins above
    // the hardware Nyquist (at a higher rate) keep the edge gain.
    for (int k = 0; k < NB; k++) {
      const float nf = (float)k / (float)HALF / hopScale;
      normFreq[k] = nf < 1.0f ? nf : 1.0f;
    }
  }

  // Wrap a phase into (-pi, pi]. The inputs here are finite and within a
  // few turns, so the loops run at most twice.
  static float wrapPi(float x) {
    while (x > kPi) x -= kTwoPi;
    while (x <= -kPi) x += kTwoPi;
    return x;
  }

  // Lock each bin to its nearest spectral peak of capturedMag (identity phase
  // locking, Laroche and Dolson 1999). A peak is larger than the two bins on
  // each side. The DC and Nyquist bins are never peaks and are not compared:
  // a low tone whose energy sat mostly in the DC bin froze as a steady DC
  // offset (-2.1 V for a 110 Hz sine at 192 kHz). Without the lock, each bin of one sine advances at its own
  // slightly different measured rate, and over 10 minutes a frozen 440 Hz
  // sine lost 3.9 dB as the bins drifted out of phase.
  void findPeaks() {
    int last = -1;
    for (int k = 0; k < NB; k++) {
      if (isPeak(k)) last = k;
      peakOf[k] = (uint16_t)(last < 0 ? k : last);
    }
    int next = -1;
    for (int k = NB - 1; k >= 0; k--) {
      if (isPeak(k)) next = k;
      if (next < 0) continue;
      const int prev = isPeak(peakOf[k]) ? peakOf[k] : -1;
      if (prev < 0 || next - k < k - prev) peakOf[k] = (uint16_t)next;
    }
  }
  bool isPeak(int k) const {
    if (k <= 0 || k >= HALF) return false;
    const float m = capturedMag[k];
    if (m <= 0.0f) return false;
    if (k >= 2 && !(m > capturedMag[k - 1])) return false;
    if (k >= 3 && !(m > capturedMag[k - 2])) return false;
    if (k + 1 < HALF && !(m >= capturedMag[k + 1])) return false;
    if (k + 2 < HALF && !(m >= capturedMag[k + 2])) return false;
    return true;
  }

  // Request a fresh spectrum grab (IN1, "capture"): crossfades the held
  // spectrum toward the current live spectrum in the frequency domain.
  void triggerCapture() { pendingCapture = true; }

  // 0..1 panel LED brightness: solid & shimmer-breathing when frozen, a dim
  // input-follower otherwise (README: "solid when frozen; shimmer modulates").
  float ledLevel() const {
    if (freeze)
      return 0.6f + 0.4f * (0.5f - 0.5f * cosf(kTwoPi * shimmerLfo));
    return 0.05f + 0.9f * ledEnv;
  }

  // -------------------------------------------------------------------------
  // Complex radix-2 FFT (in place). inverse=false: forward, e^{-i...};
  // inverse=true: e^{+i...} and 1/N scaling.
  void cfft(float* xr, float* xi, bool inverse) {
    for (int i = 0; i < N; i++) {
      int j = brev[i];
      if (j > i) {
        float t = xr[i]; xr[i] = xr[j]; xr[j] = t;
        t = xi[i]; xi[i] = xi[j]; xi[j] = t;
      }
    }
    for (int len = 2; len <= N; len <<= 1) {
      int half = len >> 1;
      int tstep = N / len;
      for (int i = 0; i < N; i += len) {
        for (int j = 0; j < half; j++) {
          int t = j * tstep;
          float c = wr[t];
          float s = inverse ? wi[t] : -wi[t];  // twiddle = c + i s
          int a = i + j, b = a + half;
          float vr = xr[b] * c - xi[b] * s;
          float vi = xr[b] * s + xi[b] * c;
          xr[b] = xr[a] - vr; xi[b] = xi[a] - vi;
          xr[a] += vr;        xi[a] += vi;
        }
      }
    }
    if (inverse) {
      const float g = 1.0f / (float)N;
      for (int i = 0; i < N; i++) { xr[i] *= g; xi[i] *= g; }
    }
  }

  // -------------------------------------------------------------------------
  // Heavy per-hop frame work: analyse the current input frame, build the
  // synthesis spectrum (freeze / tilt / shimmer), inverse-FFT and overlap-add.
  void computeFrame() {
    // --- analysis: window the sliding frame, forward FFT -------------------
    for (int i = 0; i < N; i++) { re[i] = gInFIFO[i] * window[i]; im[i] = 0.0f; }
    cfft(re, im, false);

    // --- freeze engage edge: snapshot the reference for DRIFT --------------
    const bool engage = freeze && !prevFreeze;
    if (engage) {
      for (int k = 0; k < NB; k++) capturedMag[k] = frozenMag[k];
    }
    const bool doCapture = pendingCapture;
    pendingCapture = false;
    if (doCapture) captureXfade = captureHops;  // spectral-domain crossfade

    // --- freeze crossfade amount (per-hop step toward the gate) ------------
    // The ramp moves once per hop. kHopSec is the hardware hop (H/AUDIO_FS ~
    // 7 ms); hopScale stretches it to this rate's hop, so the attack keeps its
    // time in seconds. OLA smooths it into a click-free fade.
    static const float kHopSec = 0.007f;  // nominal hardware hop length
    float coef = kHopSec * hopScale / (attackSec > 1e-4f ? attackSec : 1e-4f);
    if (coef > 1.0f) coef = 1.0f;

    const float xfadeStep = (captureXfade > 0) ? (1.0f / (float)captureXfade) : 0.0f;

    for (int k = 0; k < NB; k++) {
      const float liveMag = sqrtf(re[k] * re[k] + im[k] * im[k]);
      const float livePhase = atan2f(im[k], re[k]);
      // The bin's measured frequency: its phase change over one hop. The
      // change beyond the centre-bin advance is the offset from the bin
      // centre; with H = N/4 it is unambiguous up to +/-2 bins.
      // The DC and Nyquist bins are real, so their phase is 0 or pi: keep
      // their centre advance.
      const float liveOmega = (k == 0 || k == HALF)
          ? nomOmega[k]
          : wrapPi(nomOmega[k] + wrapPi(livePhase - prevPhase[k] - nomOmega[k]));
      prevPhase[k] = livePhase;

      if (!freeze) {
        // Track the live spectrum so a freeze always holds the latest sound.
        if (mode == SPFREEZE_AVG) {
          frozenMag[k] += (liveMag - frozenMag[k]) * avgCoef;  // ~4-frame smooth
          if (frozenMag[k] < 1e-20f) frozenMag[k] = 0.0f;  // no subnormal tail
        } else {
          frozenMag[k] = liveMag;
        }
        capturedMag[k] = frozenMag[k];
        phaseAcc[k] = livePhase;  // keep phase locked to live (identity resynth)
        basePhase[k] = livePhase;
        refPhase[k] = livePhase;
        jitter[k] = 0.0f;
        omega[k] = liveOmega;
      } else {
        // Optional IN1 capture: crossfade the held magnitude toward live.
        // The phases jump to the live frame at once.
        if (doCapture) { basePhase[k] = livePhase; refPhase[k] = livePhase; }
        if (captureXfade > 0) {
          frozenMag[k] += (liveMag - frozenMag[k]) * xfadeStep;
          omega[k] = liveOmega;
          // DRIFT walks around the new spectrum, not back to the old one.
          capturedMag[k] = frozenMag[k];
        }
        // DRIFT: gentle bounded random walk around the captured magnitude.
        if (mode == SPFREEZE_DRIFT) {
          const float noise = noise1f(rng);
          frozenMag[k] += (capturedMag[k] - frozenMag[k]) * driftRevert +
                          noise * capturedMag[k] * 0.02f * jitterScale;
          if (frozenMag[k] < 0.0f) frozenMag[k] = 0.0f;
          const float hi = capturedMag[k] * 1.6f;
          if (frozenMag[k] > hi) frozenMag[k] = hi;
        }
      }
    }

    if (freeze) {
      if (engage || captureXfade > 0) findPeaks();
      // Each peak advances at its measured rate. In the capture hop the
      // phases already are the live frame's, so they do not advance.
      if (!doCapture) {
        for (int k = 0; k < NB; k++)
          if (peakOf[k] == k) basePhase[k] = wrapPi(basePhase[k] + omega[k]);
      }
      // Every other bin keeps the phase offset to its peak that it had at
      // the freeze, so the bins of one partial stay coherent. The shimmer
      // adds a random walk to each bin on top of the lock.
      for (int k = 0; k < NB; k++) {
        const int p = peakOf[k];
        if (p != k)
          basePhase[k] = wrapPi(basePhase[p] + refPhase[k] - refPhase[p]);
        if (shimmer > 0.0f && k != 0 && k != HALF)
          jitter[k] = wrapPi(jitter[k] + shimmer * jitterScale * noise1f(rng));
        phaseAcc[k] = wrapPi(basePhase[k] + jitter[k]);
      }
    }
    if (captureXfade > 0) captureXfade--;

    // Compute the freeze mix per hop (Cartesian blend of live vs frozen).
    // We ramp a member so successive hops step smoothly.
    const float mixTarget = freeze ? 1.0f : 0.0f;
    freezeMix += (mixTarget - freezeMix) * coef;
    if (fabsf(mixTarget - freezeMix) < 1e-6f) freezeMix = mixTarget;  // no subnormal tail

    // --- build the synthesis spectrum (DC..Nyquist), tilt-shaped -----------
    for (int k = 0; k < NB; k++) {
      const float g = expf(tiltSlope * (normFreq[k] - 0.5f));  // spectral tilt
      const float fr = frozenMag[k] * cosf(phaseAcc[k]);
      const float fi = frozenMag[k] * sinf(phaseAcc[k]);
      float sr = (re[k] + (fr - re[k]) * freezeMix) * g;
      float si = (im[k] + (fi - im[k]) * freezeMix) * g;
      if (k == 0 || k == HALF) si = 0.0f;  // keep DC/Nyquist real
      re[k] = sr; im[k] = si;
    }
    // Hermitian mirror so the inverse transform is purely real.
    for (int k = 1; k < HALF; k++) {
      re[N - k] = re[k];
      im[N - k] = -im[k];
    }

    // --- inverse FFT + windowed overlap-add --------------------------------
    cfft(re, im, true);
    for (int i = 0; i < N; i++)
      gOutAccum[i] += re[i] * window[i] * invNorm;

    // Finalise this hop's H output samples (they now carry all overlapping
    // frames), then slide the accumulator and input frame down by one hop.
    for (int i = 0; i < H; i++) gOutHop[i] = gOutAccum[i];
    for (int i = 0; i < N - H; i++) {
      gInFIFO[i] = gInFIFO[i + H];
      gOutAccum[i] = gOutAccum[i + H];
    }
    for (int i = N - H; i < N; i++) { gInFIFO[i] = 0.0f; gOutAccum[i] = 0.0f; }
  }

  // -------------------------------------------------------------------------
  // Per-sample entry point (VCV Rack + host tests). Feeds one input sample,
  // runs the heavy frame at the hop boundary, and returns one output sample.
  // `dt` sets the rate-dependent constants (setRate()) when it changes.
  float process(float in, float dt) {
    // One NaN in a frame spreads to every bin, and AVG mode would then hold it
    // in frozenMag for good.
    in = audioIn(in);
    if (dt != rateDt && dt > 0.0f) setRate(dt);
    // LED envelope + shimmer LFO (cheap per-sample bookkeeping).
    const float a = fabsf(in);
    ledEnv += (a - ledEnv) * ledCoef;
    if (ledEnv < 1e-20f) ledEnv = 0.0f;  // no subnormal tail
    shimmerLfo += (0.15f + shimmer) * 0.0007f * hopScale;
    if (shimmerLfo >= 1.0f) shimmerLfo -= 1.0f;

    gInFIFO[rover + (N - H)] = in;   // write into the newest hop region
    float outSpec = gOutHop[rover];  // read the finalised output sample
    rover++;
    if (rover >= H) {
      computeFrame();
      prevFreeze = freeze;
      rover = 0;
    }

    // Denormal flush + wet/dry against the dry input.
    if (!(outSpec > 1e-25f) && !(outSpec < -1e-25f)) outSpec = 0.0f;
    float out = in + (outSpec - in) * clampf(wet, 0.0f, 1.0f);
    return clampf(out, -1.5f, 1.5f);
  }
};

}  // namespace sc
