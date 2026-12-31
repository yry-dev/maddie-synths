---
status: proposed
---

# The sample bank lives in a flash region, not in the program

A reader must be able to put their own sample bank on a mod2-sample unit with no toolchain. We decided that the firmware reads its bank from a fixed region of flash, and that the Sample bank builder writes the reader's bank into a copy of a prebuilt firmware UF2 file. The reader drags that one file onto the unit. We chose this because a sample bank is data: no part of it needs a compiler.

The status is "proposed" until a test on a real XIAO RP2350 shows that the boot ROM accepts a firmware UF2 file with bank blocks added.

## Considered Options

- **Write the bank into a prebuilt UF2 file (chosen).** It works in every browser, with no driver and no new dependency. The reader flashes the unit in the usual way.
- **Run arduino-cli in a Linux system in the browser.** We rejected it. The toolchain is more than 250 MB to download. v86 cannot run its 64-bit programs. CheerpX is 5 to 10 times slower than native, and to host it yourself needs a paid license. We found no project that compiles a Pico sketch in a browser.
- **Flash from the page with WebUSB.** We put it off. It works only in Chromium browsers, Windows can need a driver, and it needs a second runtime dependency. It can use the same flash region later.
- **Show a USB drive from the unit and read WAV files from it.** We rejected it. The board's largest filesystem is 1 MB, and the firmware would need a FAT filesystem and a WAV reader.

## Consequences

- The firmware has two bank paths. With a sample header in the firmware folder, the build compiles that bank in. With none, the firmware reads the flash region. The sample header stays for readers who build from source.
- The flash region starts at a fixed address. That address sets the largest size of the firmware for good: to move it breaks every bank file made before.
- The region starts with a marker, a format version, the slot count, the sample rate, and a start and a length for each slot. A unit with no valid marker plays nothing and blinks its LED slowly. HAGIWO's firmware has no such state.
- The embed build ships the firmware UF2 file next to the page, so the page and the firmware always agree on the format. The web build therefore needs the Arduino toolchain.
- The standard RP2350 workaround block in a UF2 file erases the last 4 KB of flash, which is the EEPROM area. mod2-sample stores nothing there. A later module that uses both a bank region and EEPROM must leave that block out of a bank-only file.
