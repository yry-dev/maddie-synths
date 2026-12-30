/*
 * The mod2-sample sample bank as the Sample bank builder holds it: 18 slots,
 * the size limit, and the slot that the unit's controls select. Pure
 * functions, so Vitest can test them without a browser.
 *
 * A bank is an array of SLOT_COUNT entries. An entry is null (an empty slot)
 * or an object with at least `name` (the source file name) and `pcm` (a
 * Uint8Array of 16-bit little-endian PCM at SAMPLE_RATE). A slot whose file
 * did not decode holds `{ name, error }` and no `pcm`. The functions here
 * never change the array that they get: each one returns a new array, so Vue
 * sees every change.
 */

// The firmware selects a slot with two pots: GROUP (POT2) picks one of three
// sample groups, and INDEX (POT3) picks one of six slots in that group.
export const GROUP_COUNT = 3
export const INDEX_COUNT = 6
export const SLOT_COUNT = GROUP_COUNT * INDEX_COUNT

// The firmware plays one sample on each PWM wrap interrupt: 150 MHz system
// clock / 4096 PWM steps = 36,621.09375 Hz. A sample at any other rate plays
// at the wrong pitch, so the builder converts every file to this rate.
export const SAMPLE_RATE = 150_000_000 / 4096

export const BYTES_PER_SAMPLE = 2

// The flash that the firmware and the bank share. The XIAO RP2350 has 2 MB
// (2,097,152 bytes) of flash. The repo builds with the default "2MB (no FS)"
// layout, which gives the sketch 2,088,960 bytes and keeps the 8 KB above
// them for the EEPROM emulation. 2,088,960 is the `upload.maximum_size` in
// arduino-pico's boards.txt, the number that arduino-cli checks.
export const FLASH_BYTES = 2_088_960

// Room for the firmware itself. `make mod2-sample` with an empty bank (the
// 18 two-byte placeholder arrays, see sample-header.js) measured 53,180
// bytes of program storage with arduino-pico 5.7.0. A newer core or a
// firmware change can grow that, so keep 128 KiB (131,072 bytes), about two
// and a half times the measured size. The bank then gets 1,957,888 bytes,
// 26.7 seconds at SAMPLE_RATE.
export const FIRMWARE_RESERVE_BYTES = 128 * 1024

// The most PCM bytes that one sample bank may hold. The builder refuses to
// make a sample header above this.
export const BANK_LIMIT_BYTES = FLASH_BYTES - FIRMWARE_RESERVE_BYTES

export function emptyBank() {
  return Array(SLOT_COUNT).fill(null)
}

// The slot number that the reader sees and the sample header names: 1 to 18.
export const slotNumber = (slot) => slot + 1

function checkSlot(slot) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= SLOT_COUNT) {
    throw new RangeError(`slot must be an integer from 0 to ${SLOT_COUNT - 1}, not ${slot}`)
  }
}

// Put `entry` into one slot. Whatever was there goes.
export function fillSlot(bank, slot, entry) {
  checkSlot(slot)
  const next = bank.slice()
  next[slot] = entry
  return next
}

// Put each entry into the next empty slot, from slot 0 up, in order. Entries
// with no empty slot left do not go in; `left` counts them, so the page can
// say so.
export function fillEmptySlots(bank, entries) {
  const next = bank.slice()
  let i = 0
  for (let slot = 0; slot < SLOT_COUNT && i < entries.length; slot++) {
    if (next[slot] === null) next[slot] = entries[i++]
  }
  return { bank: next, left: entries.length - i }
}

// Move one slot onto another. When the target holds a sound, the two swap, so
// a drag never loses a sound.
export function moveSlot(bank, from, to) {
  checkSlot(from)
  checkSlot(to)
  const next = bank.slice()
  next[to] = bank[from]
  next[from] = bank[to]
  return next
}

export function clearSlot(bank, slot) {
  return fillSlot(bank, slot, null)
}

// The length of one slot in 16-bit samples, the unit of `sampleLens` in the
// sample header. An empty slot or a slot that failed to decode has length 0.
export const slotSamples = (entry) => (entry?.pcm ? entry.pcm.length / BYTES_PER_SAMPLE : 0)

export const bytesToSeconds = (bytes) => bytes / BYTES_PER_SAMPLE / SAMPLE_RATE

export const slotSeconds = (entry) => slotSamples(entry) / SAMPLE_RATE

// Used and free space of a bank against BANK_LIMIT_BYTES. `free` is negative
// when the bank is over the limit, and `overSeconds` then says how much sound
// to take out, rounded up to the next tenth of a second so that removing that
// much is always enough.
export function bankSize(bank) {
  const usedBytes = bank.reduce((sum, entry) => sum + (entry?.pcm ? entry.pcm.length : 0), 0)
  const freeBytes = BANK_LIMIT_BYTES - usedBytes
  const over = freeBytes < 0
  return {
    usedBytes,
    freeBytes,
    usedSeconds: bytesToSeconds(usedBytes),
    freeSeconds: bytesToSeconds(freeBytes),
    over,
    overSeconds: over ? Math.ceil(bytesToSeconds(-freeBytes) * 10) / 10 : 0,
  }
}

// The slot that the unit plays, as selectSampleIndex() in mod2-sample.ino
// computes it: group * 6 + index, and IN2 high adds 6. A slot number past the
// last slot wraps into the first group (index % 6), so group 3 with IN2 high
// plays slots 1 to 6 again. `group` is 0 to 2 and `index` 0 to 5; the result
// is 0 to 17.
export function selectedSlot(group, index, in2High) {
  let slot = group * INDEX_COUNT + index
  if (in2High) {
    slot += INDEX_COUNT
    if (slot >= SLOT_COUNT) slot %= INDEX_COUNT
  }
  return slot
}
