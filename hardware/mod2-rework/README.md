# MOD2 schematic

A KiCad 10 copy of the HAGIWO MOD2 schematic. `mod2.png` is HAGIWO's own
drawing (KiCad 7, rev A, 2025-03-29). `gen.py` redraws it part for part: the
same references, values and nets, with each block where the image has it.
Two things are not HAGIWO's: J5, a second power header, and the LED, which
is a WS2812B. There is no PCB.

## Files

| File | Contents |
|---|---|
| `mod2.png` | The source image. |
| `gen.py` | The generator. Edit this, not the schematic. |
| `mod2.kicad_sch` | The schematic, one A4 sheet. Generated. |
| `mod2.kicad_pro` | The project. Generated. |
| `sym-lib-table` | Points KiCad at `../lib/maddie.kicad_sym`. Generated. |
| `fp-lib-table` | Points KiCad at `../lib/maddie.pretty`. Generated. |

## Shared library

Four symbols come from the shared library, `hardware/lib/maddie.kicad_sym`:

| Part | Symbol | Notes |
|---|---|---|
| U3 | `maddie:XIAO_RP2350` | The 14 edge pads, with HAGIWO's pin names and the pad numbers of the Seeed footprint. No footprint. |
| U1, U2 | `maddie:TL072` | A flat copy of KiCad's TL072. KiCad's own is a derived symbol, and ERC reports a mismatch for it. No footprint. |
| J1 | `maddie:ER_BusHeader_16` | A copy of the bus board's header symbol (`hardware/eurorack-busboard`). Footprint `maddie:ER_BusHeader_2x08_Shrouded`. |
| J5 | `maddie:JST_PH_1x05_Vertical` | The bus board's JST PH header (B5B-PH-K-S). Footprint `maddie:CONN-TH_B5B-PH-K-S-LF-SN`. |

Every other symbol is a stock KiCad one. `gen.py` reads these four from the
library; it does not write the library.

## Build

```sh
python3 gen.py
kicad-cli sch erc --severity-all --exit-code-violations mod2.kicad_sch
```

`gen.py` writes the four generated files. Then it exports the netlist with `kicad-cli`
and compares it with `EXPECT`, a net table typed by hand from the image. If
one net differs, the script stops and prints that net. `--no-check` skips the
comparison. ERC must report 0 violations.

A second run writes the same bytes, so `git diff` shows only real changes.

The root `.gitignore` has the rule `*gen.py`. Add the script with
`git add -f gen.py`.

## Power input: J1 or J5

J5 is not in HAGIWO's drawing. It lets the board take the 5-pin JST PH cable
of the m-power bus board (`hardware/eurorack-v2`) in place of the 16-pin
ribbon cable.

| J5 pin | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|
| Rail | -12V | GND | +12V | GND | +5V |

J5 is in parallel with J1. Its ±12V pins join J1 ahead of D1 and D2 (nets
`+12V_IN` and `-12V_IN`), so the two diodes guard both headers. Fit J1 or J5.
If you fit both, connect only one cable: with two cables the two supplies
are joined through the board.

## LED: WS2812B

D9 is a WS2812B addressable RGB LED. HAGIWO's board has a plain LED on GPIO5
through 3.3k.

- GPIO5 drives the data pin (DIN) through R24, now 470R. DOUT is open.
- D10 (1N4148WS) feeds the LED from +5V, and C21 (0.1u) bypasses it. A
  WS2812 reads a data bit as high from 0.7 x VDD. That is 3.5 V on +5V, more
  than a 3.3 V pin gives. With D10 the LED supply is about 4.2 V and the
  threshold is about 3.0 V, so GPIO5 drives the LED with no level shifter.
- D9 has KiCad's 5050 footprint (`LED_SMD:LED_WS2812B_PLCC4_5.0x5.0mm_P3.2mm`),
  which the stock symbol brings. Change it if the panel needs another package.

**Firmware.** No MOD2 firmware in this repo can drive this LED yet. Each one
sets a brightness on GPIO5 with PWM (`LED_PIN`, `initPwmOutput10bit`). A
WS2812 needs its one-wire data protocol. A board built from this schematic
has a dark LED until the firmware has a WS2812 driver.

## Differences from the image

J5 and the LED change nets. None of the other differences does.

- The power block has four `PWR_FLAG` symbols. ERC needs them, because each
  rail comes in through a connector.
- J1 shows the Eurorack rail names beside the pin numbers. The image shows
  only the numbers. The symbol names pins 7 and 8 GND, but HAGIWO leaves
  them open, and so does this sheet.
- J1, J5 and D9 have footprints, which their library symbols bring. No other
  part has one, because the image gives none.
- The two input nets ahead of D1 and D2 have the labels `+12V_IN` and
  `-12V_IN`. The image gives them no name.

## Readings of the image

The image is 963 x 673 pixels, so three details are a judgement:

- **Pot ends.** Pin 3 of RV1, RV2 and RV3 goes to +3.3V and pin 1 to ground.
  The digits are a few pixels high. This order also makes a clockwise turn
  raise the voltage.
- **JP2.** The image draws the solder jumper across C18 as bridged, so the
  output is DC coupled.
- **Net after D1.** The image has no power symbol on the +12V rail after D1.
  KiCad names that net from a pin.

## Circuit

- **MCU.** Seeed XIAO RP2350 (U3). The +5V bus pins feed its 5V pad. Its 3.3V
  pin supplies the pots and the clamp diodes (C19 0.1u, C20 10u).
- **POT1, POT2.** 100k across +3.3V, wiper through 10k to A0 or A1, 0.1u to
  ground.
- **POT3 and CV.** These share A2. U1A buffers the POT3 wiper. The CV jack
  goes through 10k + 100k into 220k, then U1B buffers it. U2A is an inverting
  summer of both (10k each, 10k feedback) with an offset from -12V through
  33k + 1k. Its output goes through 1k to A2, with 22n to ground and a
  Schottky pair to ground and +3.3V.
- **IN1, IN2.** 4.7k pull-down, 3.3k in series, Schottky pair, then GPIO7
  (IN1) or GPIO0 (IN2).
- **OUT.** GPIO1 carries 10-bit PWM. Two RC stages filter it: 1k with 10n
  (15.9 kHz), or 1k with 10n + 22n (5.0 kHz) when JP1 joins pins 2 and 3.
  C15 is not fitted. C18 (1u) with R20 (100k) blocks DC unless JP2 bridges
  it. U2B has a gain of 1 + 68k/33k = 3.06, then 1k to the jack.
- **LED.** A WS2812B on GPIO5 (see above).
- **Switch.** GPIO6 to ground through 1k and SW1, with 0.1u across them.
- **Power.** J1 is the Eurorack 16-pin header: 1-2 are -12V, 3-6 are ground,
  9-10 are +12V, 11-12 are +5V. Pins 7, 8 and 13-16 are open. D1 and D2
  (1N4148WS) are in series with +12V and -12V. Each rail has 10u + 0.1u, and
  each TL072 has 0.1u on each supply pin. J5 is a second input (see above).
