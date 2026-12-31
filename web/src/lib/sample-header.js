/*
 * The sample header: one sample.h with all 18 slots of a mod2-sample sample
 * bank. The Sample bank builder offers it as a download, and
 * tools/write-sample-header.js writes an empty one for the firmware build.
 * Pure functions, so Vitest can test them and node can run them.
 *
 * No upstream sample.h is in the repo (HAGIWO's is on Patreon), so the format
 * comes from the code that reads it:
 *
 *   mod2-sample.ino           curSample = sample01;  (volatile const uint8_t*)
 *                             curSample = samples[idx];
 *                             curLen16  = sampleLens[idx];  (volatile uint32_t)
 *                             mod2::readPCM16LE(curSample, i)  (byte pairs, LE)
 *   rack-plugins/src/         const uint8_t* base = samples[idx];
 *     mod2-sample.cpp         uint32_t len = sampleLens[idx];
 *
 * So the header gives:
 *
 *   const uint8_t sample01[] PROGMEM = { ... };   one array per slot, 01 to 18
 *   const uint8_t* const samples[18] = { ... };
 *   const uint32_t sampleLens[18] = { ... };      length in 16-bit samples
 *
 * The Rack build finds <pgmspace.h> and PROGMEM in rack-plugins/src/compat/;
 * the firmware build gets them from the arduino-pico core. At namespace scope
 * a const array has internal linkage, so each file that includes the header
 * gets its own copy and the linker sees no clash.
 */

import { SAMPLE_RATE, SLOT_COUNT, slotNumber, slotSamples, slotSeconds } from './sample-bank.js'

// The longest file name that the comment table shows. A longer one is cut and
// ends in "...", so one odd name cannot make the table hard to read.
const NAME_MAX = 60

// A file name made safe for the C comment at the top of the header. A name
// comes from the reader's disk and can hold anything. "*/" would end the
// comment and turn the rest of the name into code; "/*" makes the compiler
// warn; a line break or other control character would break the table.
export function sanitizeName(name) {
  let s = String(name ?? '')
    // Control characters (line breaks, tabs, NUL and the like) become spaces.
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/\*\//g, '* /')
    .replace(/\/\*/g, '/ *')
    .trim()
  // Count code points, not UTF-16 units, so the cut never splits a surrogate
  // pair (an emoji, say) into half a character.
  const points = Array.from(s)
  if (points.length > NAME_MAX) s = `${points.slice(0, NAME_MAX - 3).join('')}...`
  return s
}

const pad2 = (n) => String(n).padStart(2, '0')
const arrayName = (slot) => `sample${pad2(slotNumber(slot))}`

// "0x00," for each byte value, made once. A full bank is two million bytes,
// so the writer must not format each byte again.
const HEX = Array.from({ length: 256 }, (_, b) => `0x${b.toString(16).padStart(2, '0')},`)
const BYTES_PER_LINE = 24

function commentTable(bank) {
  const rows = bank.map((entry, slot) => {
    const num = String(slotNumber(slot)).padStart(4)
    const seconds = slotSamples(entry) > 0 ? slotSeconds(entry).toFixed(3).padStart(8) : '       -'
    const name = slotSamples(entry) > 0 ? sanitizeName(entry.name) : '(empty)'
    return ` * ${num}  ${seconds}  ${name}`
  })
  return [
    '/*',
    ' * sample.h: a sample bank for the mod2-sample firmware.',
    ' * Made by the Sample bank builder (web/ in the maddie-synths repo).',
    ' *',
    ` * ${SLOT_COUNT} slots of 16-bit signed little-endian mono PCM at ${SAMPLE_RATE} Hz`,
    ' * (150 MHz / 4096, the firmware PWM interrupt rate). On the unit, slot =',
    ' * GROUP position * 6 + INDEX position + 1; IN2 high adds 6, and a number',
    ' * past 18 wraps to the first group.',
    ' *',
    ' * Slot   Seconds  Source file',
    ...rows,
    ' */',
  ]
}

function slotArray(entry, slot) {
  const samples = slotSamples(entry)
  if (samples === 0) {
    // C++ has no zero-length array, so an empty slot gets two zero bytes. Its
    // length in sampleLens is 0, so the firmware never reads them.
    return [`const uint8_t ${arrayName(slot)}[2] PROGMEM = { 0x00, 0x00 };  // empty`]
  }
  const pcm = entry.pcm
  const lines = [`const uint8_t ${arrayName(slot)}[${pcm.length}] PROGMEM = {`]
  for (let i = 0; i < pcm.length; i += BYTES_PER_LINE) {
    let line = '  '
    const end = Math.min(i + BYTES_PER_LINE, pcm.length)
    for (let j = i; j < end; j++) line += HEX[pcm[j]]
    lines.push(line)
  }
  lines.push('};')
  return lines
}

// The whole sample.h as one string. `bank` has SLOT_COUNT entries, as in
// sample-bank.js: null, or an object with `name` and `pcm`.
export function writeSampleHeader(bank) {
  if (bank.length !== SLOT_COUNT) throw new RangeError(`a bank has ${SLOT_COUNT} slots, not ${bank.length}`)
  const slots = bank.map((_, slot) => slot)
  return [
    ...commentTable(bank),
    '',
    '#pragma once',
    '',
    '#include <stdint.h>',
    '#include <pgmspace.h>',
    '',
    ...slots.flatMap((slot) => [...slotArray(bank[slot], slot), '']),
    `const uint8_t* const samples[${SLOT_COUNT}] = {`,
    ...slots.map((slot) => `  ${arrayName(slot)},`),
    '};',
    '',
    '// Length of each slot in 16-bit samples (bytes / 2). 0 is an empty slot.',
    `const uint32_t sampleLens[${SLOT_COUNT}] = {`,
    ...slots.map((slot) => `  ${slotSamples(bank[slot])},`),
    '};',
    '',
  ].join('\n')
}
