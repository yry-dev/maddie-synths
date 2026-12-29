/* VCO

Description:
Six-waveform VCO with PolyBLEP anti-aliasing and V/oct tracking. Waveforms:
0 Sine, 1 Triangle, 2 Square, 3 Saw, 4 FM-4x, 5 FM-2x. A 1-pole RC
low-pass softens residual PWM/alias noise. Coarse tune on POT2; a
negative-slope 1 V/oct CV on A2. A short press of the button steps the
octave 0/+1/+2/+3, and the LED shows the octave by brightness.
Shared VcoCore drives synthesis (sample-rate independent); ISR-driven audio.

IN1 has two modes. A long press of the button (500 ms) changes the mode:
  - Sync (the default): a rising edge on IN1 restarts the wave at phase 0.
    Patch a master oscillator into IN1 and turn TUNE for a sync sweep.
  - Gate: the output sounds while IN1 is high, with a short ramp at each
    edge so that the gate does not click.
After a long press the LED blinks once for sync or twice for gate, then
shows the octave again. The firmware saves the mode in flash; it does not
save the octave. Sync is the default because an unpatched IN1 reads low,
and gate mode would then give silence.

HAGIWO's firmware does not have these features. IN1 sync, IN1 gate, the
long press and the octave LED are additions in this fork.

POT3 has two roles, set by the wave (sc::vcoPot3 in VcoCore.h):
  - Sine, triangle, square, saw: pitch offset. Clockwise raises the pitch,
    over about 4.94 octaves; fully clockwise (A2 reads 0) is no offset.
  - FM 4x, FM 2x: FM depth, 0 to 4 rad. Clockwise gives deeper FM.
    The pitch offset is 0, the same as POT3 fully clockwise in a plain wave.

Hardware limit: POT3 and the CV jack are one signal on A2 (the hardware sums
them). So in the FM waves a voltage on the CV jack also sets FM depth, and
the pitch comes from Tune and the octave button only.

Key Variables:
  A0 -> Waveform select (Sin/Tri/Squ/Saw/FM-4x/FM-2x)
  A1 -> Coarse tune
  A2 -> Pitch offset + V-oct, or FM depth in the FM waves (shared with CV)

      ╔═══════════╗
      ║    VCO    ║
      ║oscillator ║
      ╠═══════════╣
      ║           ║
      ║   (A0)    ║   POT1 (A0) - waveform select (6)
      ║   WAVE    ║
      ║           ║
      ║   (A1)    ║   POT2 (A1) - coarse tune
      ║   TUNE    ║
      ║           ║
      ║   (A2)    ║   POT3 (A2) - pitch / V-oct; FM depth in FM waves
      ║   FREQ    ║
      ║           ║
      ║    [·]    ║   LED (GPIO5) - octave by brightness; blinks the IN1 mode
      ║   (BTN)   ║   BTN (GPIO6) - short: octave 0,+1,+2,+3
      ║           ║                 long (500 ms): IN1 mode sync / gate
      ║           ║
      ╠═══════════╣
      ║ I1     I2 ║   IN1 (GPIO7) - hard sync (rising edge) or gate (level)
      ║ (o)   (o) ║   IN2 (GPIO0) - N/A
      ║           ║
      ║ CV    OUT ║   CV  (A2)    - V/oct; FM depth in FM waves (shared POT3)
      ║ (o)   (o) ║   OUT (GPIO1) - PWM audio (~36.6 kHz)
      ║           ║
      ╚═══════════╝

Version History:
  - 1.0 VCO firmware by Hagiwo
  - 1.1 Forked and refactored for maddie synths
  - 1.2 Ported DSP to shared VcoCore (no behaviour change)
  - 1.3 POT3 sets FM depth (0-4 rad) in the FM waves; pitch in the others
  - 1.4 IN1 hard sync or gate, chosen by a long press and saved in flash;
        the LED shows the octave (additions; not in HAGIWO's firmware)

License:
CC0 1.0 Universal (CC0 1.0) Public Domain Dedication
You can copy, modify, distribute and perform the work, even for commercial
purposes, all without asking permission.

Hardware:
HAGIWO MOD2 (Seeed Xiao RP2350)
*/

#include <Arduino.h>
#include "hardware/pwm.h"
#include "hardware/irq.h"
#include <math.h>
#include <EEPROM.h>      // RP2350 Arduino core maps on-board flash as EEPROM
#include <Mod2Common.h>  // Shared MOD2 pin map, PWM-audio setup and helpers
#include <VcoCore.h>     // Shared VCO voice (also used by rack-plugins/src/mod2-vco.cpp)

/* ============================== constants ============================== */
constexpr float SYS_CLK         = 150'000'000.0f; // 150 MHz default
constexpr int   PWM_WRAP_IRQ    = 4095;            // ≈36.6 kHz ISR rate
constexpr float FULL_SCALE      = 1023.0f;         // 10-bit PWM top
constexpr float MID_LEVEL       = FULL_SCALE / 2.0f;

/* frequency-calibration factor (edit here after measuring) */
const float     TUNE_CAL        = 0.992f;          // 1.000 = no correction

/* button timing, as in mod2-booker */
constexpr uint32_t LONG_PRESS_MS = 500;
constexpr uint32_t DEBOUNCE_MS   = 50;

/* Mode-change blinks. Each blink is BLINK_MS off, then BLINK_MS on. One more
   BLINK_MS off follows the last blink. The off time on each side keeps a lit
   octave LED from hiding the first or the last blink. */
constexpr uint32_t BLINK_MS = 200;

/* Flash wear: commit the mode only after the button has been quiet for a
   while, because EEPROM.commit() stalls the audio ISR for several ms. */
constexpr uint32_t SAVE_DEBOUNCE_MS = 1500;
constexpr int      EE_ADDR_IN1MODE  = 0;
constexpr int      EE_ADDR_MAGIC    = 1;
constexpr uint8_t  EE_MAGIC         = 0xC5;  // marks a slot we have written

/* ========================== hardware globals =========================== */
uint sliceAudio;  // PWM slice for audio out
uint sliceIRQ;    // PWM slice that triggers the ISR
uint sliceLED;    // PWM slice for the panel LED

float samplePeriod = 0.0f;  // seconds, set once in setup()

/* -------------------- shared DSP core --------------------------------- */
sc::VcoCore core;

/* Volatile shadows: loop() writes, ISR reads.  Mirrors the original
   volatile phaseStep / waveSel pattern used before the shared core. */
volatile float   g_vcoFreq  = 320.0f;
volatile uint8_t g_vcoWave  = 0;
volatile float   g_vcoFm    = 0.0f;
volatile uint8_t g_in1Mode  = sc::VCO_IN1_SYNC;

/* =======================================================================
 *  PWM interrupt service routine
 * ==================================================================== */
void __isr onPwmWrap()
{
  /* Pull the latest freq / wave / FM depth from the main-loop shadows. */
  core.freq      = g_vcoFreq;
  core.waveIndex = g_vcoWave;
  core.fmAmount  = g_vcoFm;

  /* The ISR reads IN1 once per sample; loop() does not read it. loop() is
     too slow to catch each edge of a sync master at audio rate. A digital pin cannot
     tell where between two samples the edge fell, so no offset goes to the
     core. The core applies the mode (sync on the edge, gate by the level). */
  static bool lastIn1 = false;
  const bool in1 = (digitalRead(mod2::IN1_PIN) == HIGH);
  core.in1(g_in1Mode, in1, in1 && !lastIn1);
  lastIn1 = in1;

  /* Render one sample (-1..+1) from the shared core. */
  const float s = core.process(samplePeriod);

  /* Write the sample to the active audio backend (PWM here). Swapping this one
     line to mod2::dacWrite(0, s) is all a firmware needs to migrate to the DAC. */
  mod2::audioWrite(sliceAudio, s);

  /* Clear IRQ flag. */
  pwm_clear_irq(sliceIRQ);
}

/* =======================================================================
 *  Hardware / PWM initialisation
 * ==================================================================== */
void setup()
{
  /* --- user inputs --------------------------------------------------- */
  pinMode(A0, INPUT);                             // wave select
  pinMode(A1, INPUT);                             // coarse tune
  pinMode(A2, INPUT);                             // POT3 + 1 V/Oct CV
  pinMode(mod2::BUTTON_PIN, INPUT_PULLUP);        // octave / IN1 mode button
  pinMode(mod2::IN1_PIN, INPUT);                  // sync or gate in

  /* --- restore the IN1 mode. The magic byte keeps a blank flash page (it
     reads back as 0xFF) from being taken for a saved mode. A stored value
     that is not a mode reads as sync. --------------------------------- */
  EEPROM.begin(64);
  uint8_t magic = 0;
  EEPROM.get(EE_ADDR_MAGIC, magic);
  if (magic == EE_MAGIC) {
    uint8_t stored = 0;
    EEPROM.get(EE_ADDR_IN1MODE, stored);
    g_in1Mode = (stored == sc::VCO_IN1_GATE) ? sc::VCO_IN1_GATE : sc::VCO_IN1_SYNC;
  }

  /* Set the gate for the restored mode before reset(). reset() sets the gate
     gain from core.gate, so gate mode with IN1 low starts silent and does
     not ramp down from full level at power-up. */
  core.gate = (g_in1Mode != sc::VCO_IN1_GATE) ||
              (digitalRead(mod2::IN1_PIN) == HIGH);
  core.reset();

  sliceLED = mod2::initPwmOutput10bit(mod2::LED_PIN);

  /* --- sample period from hardware constants. It comes first because the
     interrupt reads it as soon as the PWM starts. ---------------------- */
  samplePeriod = 1.0f / (SYS_CLK / (PWM_WRAP_IRQ + 1));

  /* --- audio PWM + ~36.6 kHz wrap-IRQ setup (shared) ---------------- */
  mod2::initAudioPwm(sliceAudio, sliceIRQ, onPwmWrap);
}

/* =======================================================================
 *  Main loop — handle UI and update frequency
 * ==================================================================== */
void loop()
{
  /* --- A0 : wave select (thresholds match VcoCore::vcoWaveSelect) ---- */
  const uint8_t wave = sc::vcoWaveSelect(analogRead(A0) / 1023.0f);

  /* --- A1 : base frequency 320–410 Hz (sc::vcoBaseFreq) -------------- */
  const float baseFreq = sc::vcoBaseFreq(analogRead(A1) / 1023.0f);

  /* --- A2 : POT3 + CV. The hardware inverts this path, so invert the
     reading back: clockwise (and a higher CV) gives a higher pot3.
     sc::vcoPot3 gives a pitch offset in the plain waves (-4.98..0 oct
     before TUNE_CAL, the same as the old negative-slope CV) or the FM
     depth in the FM waves. -------------------------------------------- */
  const float pot3 = 1.0f - analogRead(A2) / 1023.0f;
  const sc::VcoPot3 p3 = sc::vcoPot3(wave, pot3);
  const float cvOct = p3.pitchOct * TUNE_CAL;

  /* --- push-button : short press steps the octave, long press changes
     the IN1 mode (the pattern of mod2-booker) ------------------------- */
  static int      lastBtn     = HIGH;
  static uint32_t btnDownTime = 0;
  static bool     btnHandled  = false;
  static uint8_t  octShift    = 0;
  static bool     pendingSave = false;
  static uint32_t saveDueAt   = 0;
  static uint8_t  blinkCount  = 0;  // blinks still to show; 0 = show octave
  static uint32_t blinkStart  = 0;

  const uint32_t now = millis();
  const int btn = digitalRead(mod2::BUTTON_PIN);

  if (lastBtn == HIGH && btn == LOW) {
    btnDownTime = now;
    btnHandled  = false;
  }

  /* The long press acts while the button is still down, so the blinks
     start without waiting for the release. */
  if (btn == LOW && !btnHandled && (now - btnDownTime >= LONG_PRESS_MS)) {
    g_in1Mode   = sc::vcoNextIn1Mode(g_in1Mode);
    btnHandled  = true;
    pendingSave = true;
    saveDueAt   = now + SAVE_DEBOUNCE_MS;
    blinkCount  = (g_in1Mode == sc::VCO_IN1_GATE) ? 2 : 1;
    blinkStart  = now;
  }

  /* The short press acts on release. A long press sets btnHandled, so its
     release does not step the octave. */
  if (lastBtn == LOW && btn == HIGH && !btnHandled &&
      (now - btnDownTime >= DEBOUNCE_MS)) {
    octShift = sc::vcoNextOctave(octShift);
  }

  lastBtn = btn;

  /* --- LED : the mode blinks, else the octave by brightness ---------- */
  float led = sc::vcoOctaveLed(octShift);
  if (blinkCount > 0) {
    const uint32_t t = now - blinkStart;
    if (t >= BLINK_MS * (2u * blinkCount + 1u)) {
      blinkCount = 0;                          // done; show the octave
    } else {
      /* Off for BLINK_MS, on for BLINK_MS, per blink; then off. */
      const uint32_t slot = t / BLINK_MS;
      led = (slot % 2u == 1u) ? 1.0f : 0.0f;
    }
  }
  pwm_set_chan_level(sliceLED, PWM_CHAN_B,
                     static_cast<uint16_t>(led * FULL_SCALE + 0.5f));

  /* --- deferred flash write (never in the ISR) ----------------------- */
  if (pendingSave && (int32_t)(now - saveDueAt) >= 0) {
    EEPROM.put(EE_ADDR_IN1MODE, (uint8_t)g_in1Mode);
    EEPROM.put(EE_ADDR_MAGIC, EE_MAGIC);
    EEPROM.commit();
    pendingSave = false;
  }

  /* --- final values → volatile shadows for the ISR ------------------ */
  g_vcoWave = wave;
  g_vcoFm   = p3.fmRad;
  g_vcoFreq = baseFreq * powf(2.0f, octShift + cvOct);
}
