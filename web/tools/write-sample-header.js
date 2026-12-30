// Write a sample header for the mod2-sample firmware build.
//
//   node web/tools/write-sample-header.js <out/sample.h>          an empty bank
//   node web/tools/write-sample-header.js --tones <out/sample.h>  18 short tones
//
// The firmware cannot compile without a sample.h, and the real sample banks
// may not go in the repo. So `make mod2-sample` and CI (_firmware.yml) write
// an empty bank to a build folder and put that folder on the include path,
// when the firmware folder has no sample.h of its own. --tones writes 18 sine
// tones of 0.1 s (one pitch per slot), to check that a full header compiles
// too.
//
// It uses the same header writer as the Sample bank builder
// (src/lib/sample-header.js), so the firmware build checks the format that
// readers download. It needs only node: no pnpm install.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { monoToPcm } from '../src/lib/sample-pcm.js'
import { SAMPLE_RATE, SLOT_COUNT, emptyBank } from '../src/lib/sample-bank.js'
import { writeSampleHeader } from '../src/lib/sample-header.js'

const args = process.argv.slice(2)
const tones = args[0] === '--tones'
const out = tones ? args[1] : args[0]
if (!out || args.length !== (tones ? 2 : 1)) {
  console.error('usage: node web/tools/write-sample-header.js [--tones] <out/sample.h>')
  process.exit(2)
}

function tone(slot) {
  // A semitone apart from 220 Hz, so each slot sounds different on a unit.
  const freq = 220 * 2 ** (slot / 12)
  const mono = new Float32Array(Math.round(SAMPLE_RATE * 0.1))
  for (let i = 0; i < mono.length; i++) mono[i] = Math.sin((2 * Math.PI * freq * i) / SAMPLE_RATE)
  return { name: `tone ${Math.round(freq)} Hz`, pcm: monoToPcm(mono) }
}

const bank = tones ? Array.from({ length: SLOT_COUNT }, (_, slot) => tone(slot)) : emptyBank()
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, writeSampleHeader(bank))
console.log(`${out}: ${tones ? `${SLOT_COUNT} test tones` : 'an empty sample bank'}`)
