/* Butterfly 

Description: 
Butterfly is a Lorenz Attractor module that is great for organic, non-repeating CV movement, chaotic but not random.  
This system inspired the popular 'butterfly effect' metaphor, where small changes can lead 
to dramatically different outcomes.” https://en.wikipedia.org/wiki/Lorenz_system 

Key Variables:
  A0 → Sigma (flow strength / controls how fast x and y try to equalize/ also mapped to stepSize)
  A1 → Rho   (divergence / higher = stronger pull from center -> more chaos, from calm to chaos)
  A2 → Beta  (damping / controls how sharply z grows or decays)

      ╔═══════════╗
      ║ BUTTERFLY ║ 
      ║  Lorenz   ║
      ╠═══════════╣
      ║           ║
      ║   (A0)    ║   SIGMA — flow strength
      ║   SIGMA   ║           (x/y equalize + step size)
      ║           ║
      ║   (A1)    ║   RHO   — divergence (calm → chaos)
      ║    RHO    ║
      ║           ║
      ║   (A2)    ║   BETA  — damping (z growth/decay)
      ║   BETA    ║
      ║           ║
      ║    [·]    ║   LED (D3) — blinks at step rate
      ║   (BTN)   ║   BTN (D4) — normal / slow mode
      ║           ║
      ╠═══════════╣
      ║ F1     F2 ║   F1 (A3/D17) IN  — TRIG (reset)
      ║ (o)   (o) ║   F2 (D9)    OUT  — X axis (PWM CV)
      ║           ║
      ║ F3     F4 ║   F3 (D10)   OUT  — Y axis (PWM CV)
      ║ (o)   (o) ║   F4 (D11)   OUT  — Z axis (PWM CV)
      ║           ║
      ╚═══════════╝
Version History: 
  - 1.0 Forked from Robert Heel (rob-scape): https://github.com/rob-scape/hgw-mod1-firmwares/
  - 1.1 Refactored for maddie synths
  
  License: 
  MIT License
  
  Hardware: 
  HAGIWO MOD1 (Arduino Nano)
*/


#include <Arduino.h>
#include <EEPROM.h>
#include <Mod1Common.h>
#include <LorenzCore.h>  // Shared Lorenz core (also used by the VCV Rack port)

#define EEPROM_ADDR 0  // Address to store slowMode

const int potSigmaPin = mod1::PIN_POT1;
const int potRhoPin = mod1::PIN_POT2;
const int potBetaPin = mod1::PIN_POT3;

const int triggerPin = mod1::PIN_F1;
const int pinF2 = mod1::PIN_F2;
const int pinF3 = mod1::PIN_F3;
const int pinF4 = mod1::PIN_F4;

const int ledPin = mod1::PIN_LED;
const int buttonPin = mod1::PIN_BUTTON;

// slow and normal mode
bool slowMode = false;
mod1::DebouncedInput buttonDebounce(50, HIGH);
mod1::EdgeInput triggerEdge(LOW);

// Lorenz state lives in the shared core; dt is kept for the LED blink timing.
sc::LorenzCore core;
float dt = 0.01;

void setup() {
   Serial.begin(9600); // for debug open the serial port at 9600 bps:
  // Setup input pins
  pinMode(potSigmaPin, INPUT);
  pinMode(potRhoPin, INPUT);
  pinMode(potBetaPin, INPUT);

  pinMode(ledPin, OUTPUT);
  pinMode(buttonPin, INPUT_PULLUP);
  // trigger-in to reset attractor
  pinMode(triggerPin, INPUT);  // or INPUT_PULLUP if signal is open when idle

  // Setup PWM pins as outputs
  pinMode(pinF2, OUTPUT);
  pinMode(pinF3, OUTPUT);
  pinMode(pinF4, OUTPUT);

  // Restore the slow-mode flag that the button saves, so the mode survives a
  // power cycle. Only 1 means slow: a blank EEPROM reads 0xFF and stays off.
  slowMode = (EEPROM.read(EEPROM_ADDR) == 1);

  // --- Timer1 (16-bit) PWM Setup for F2 (D9) & F3 (D10) ---
  // Fast PWM, 8-bit
  TCCR1A = _BV(COM1A1) | _BV(COM1B1) | _BV(WGM10);
  TCCR1B = _BV(WGM12) | _BV(CS10); // No prescale, ~31.4kHz PWM

  // --- Timer2 (8-bit) PWM Setup for F4 (D11) ---
  // Fast PWM on OC2A (D11), prescaler 8 (~7.8kHz)
  TCCR2A = _BV(COM2A1) | _BV(WGM21) | _BV(WGM20);
  TCCR2B = _BV(CS21);

  // Initialize OCR registers to mid-value
  OCR1A = 128;
  OCR1B = 128;
  OCR2A = 128;
}

unsigned long lastBlinkTime = 0;
bool ledState = false;

void loop() {
  buttonDebounce.update((uint8_t)digitalRead(buttonPin), millis());
  if (buttonDebounce.fell()) {
    slowMode = !slowMode;
    EEPROM.write(EEPROM_ADDR, slowMode ? 1 : 0);
    Serial.print("Slow mode: ");
    Serial.println(slowMode ? "ON" : "OFF");
  }

  // input trigger rising edge to reset attractor
  triggerEdge.update((uint8_t)digitalRead(triggerPin));
  if (triggerEdge.rose()) {
    // Rising edge detected — reset attractor
    core.reset();
  }

  // Read pots (normalised 0..1) and map to Lorenz parameters via the shared
  // core, then take one Euler step. dt is kept for the LED blink timing below.
  const float pot1 = analogRead(potSigmaPin) / 1023.0f;
  const float pot2 = analogRead(potRhoPin) / 1023.0f;
  const float pot3 = analogRead(potBetaPin) / 1023.0f;
  const sc::LorenzParams lp = sc::lorenzMapParams(pot1, pot2, pot3, slowMode);
  dt = lp.dt;
  core.step(lp.sigma, lp.rho, lp.beta, lp.dt);

  // Map Lorenz outputs to PWM range
  int pwmX = constrain(mapFloat(core.x, -30, 30, 0, 255), 0, 255);
  int pwmY = constrain(mapFloat(core.y, -30, 30, 0, 255), 0, 255);
  int pwmZ = constrain(mapFloat(core.z, 0, 50, 0, 255), 0, 255);

  // Output PWM signals
  OCR1A = pwmX; // F2 - D9
  OCR1B = pwmY; // F3 - D10
  OCR2A = pwmZ; // F4 - D11

  // LED blink on D3
  // The core gives the period in ms as a float. ceilf keeps the whole-ms period
  // that Arduino's integer map() gave here before.
  const unsigned long blinkInterval = (unsigned long)ceilf(sc::lorenzBlinkMs(dt));

  unsigned long now = millis();
  if (now - lastBlinkTime > blinkInterval) {
  ledState = !ledState;
  digitalWrite(ledPin, ledState);
  lastBlinkTime = now;
}

  // No delay for responsiveness
}


// Helper function to map float like Arduino's map()
float mapFloat(float x, float in_min, float in_max, float out_min, float out_max) {
  return (x - in_min) * (out_max - out_min) / (in_max - in_min) + out_min;
}

