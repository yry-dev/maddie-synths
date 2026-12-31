import { describe, expect, it } from 'vitest'
import { SAMPLE_RATE, emptyBank, fillSlot } from '../../src/lib/sample-bank.js'
import { sanitizeName, writeSampleHeader } from '../../src/lib/sample-header.js'

// The bytes of one slot array, read back from the header text.
function arrayBytes(header, name) {
  const m = header.match(new RegExp(`const uint8_t ${name}\\[(\\d+)\\] PROGMEM = \\{([^}]*)\\};`))
  if (!m) return null
  const bytes = m[2].match(/0x[0-9a-f]{2}/g).map((h) => parseInt(h, 16))
  return { declared: Number(m[1]), bytes }
}

function lens(header) {
  const m = header.match(/const uint32_t sampleLens\[18\] = \{([^}]*)\};/)
  return m[1].match(/\d+/g).map(Number)
}

describe('writeSampleHeader', () => {
  const bank = fillSlot(
    fillSlot(emptyBank(), 0, { name: 'kick.wav', pcm: new Uint8Array([0x01, 0x02, 0xff, 0x7f]) }),
    17,
    { name: 'long.flac', pcm: new Uint8Array(100).map((_, i) => i) },
  )
  const header = writeSampleHeader(bank)

  it('declares the symbols that the firmware and the Rack module read', () => {
    expect(header).toContain('#include <stdint.h>')
    expect(header).toContain('#include <pgmspace.h>')
    expect(header).toContain('const uint8_t* const samples[18] = {')
    expect(header).toContain('const uint32_t sampleLens[18] = {')
    for (let n = 1; n <= 18; n++)
      expect(header).toMatch(new RegExp(`const uint8_t sample${String(n).padStart(2, '0')}\\[`))
    const list = header.match(/samples\[18\] = \{([^}]*)\}/)[1].match(/sample\d\d/g)
    expect(list).toEqual(Array.from({ length: 18 }, (_, i) => `sample${String(i + 1).padStart(2, '0')}`))
  })

  it('writes each slot as its PCM bytes, in order', () => {
    expect(arrayBytes(header, 'sample01')).toEqual({ declared: 4, bytes: [0x01, 0x02, 0xff, 0x7f] })
    const last = arrayBytes(header, 'sample18')
    expect(last.declared).toBe(100)
    expect(last.bytes).toEqual(Array.from({ length: 100 }, (_, i) => i))
  })

  it('gives an empty slot a two-byte array and length 0', () => {
    expect(arrayBytes(header, 'sample02')).toEqual({ declared: 2, bytes: [0, 0] })
    expect(lens(header)).toEqual([2, ...Array(16).fill(0), 50])
  })

  it('opens with a table of slot, seconds and file name', () => {
    const comment = header.slice(0, header.indexOf('*/'))
    expect(comment).toContain(`${SAMPLE_RATE} Hz`)
    expect(comment).toMatch(/\* {4}1 {5}0\.000 {2}kick\.wav/)
    expect(comment).toMatch(/\* {4}2 {9}- {2}\(empty\)/)
    expect(comment).toMatch(/\* {3}18 {5}0\.001 {2}long\.flac/)
  })

  it('treats a slot that failed to decode as empty', () => {
    const h = writeSampleHeader(fillSlot(emptyBank(), 5, { name: 'bad.txt', error: 'no' }))
    expect(h).not.toContain('bad.txt')
    expect(lens(h)[5]).toBe(0)
  })

  it('refuses a bank of the wrong size', () => {
    expect(() => writeSampleHeader([null])).toThrow(RangeError)
  })

  it('keeps a hostile file name inside the comment', () => {
    const h = writeSampleHeader(fillSlot(emptyBank(), 0, { name: 'a*/ int x; /*b\n#error', pcm: new Uint8Array(2) }))
    // Exactly one comment close: the one that ends the table.
    expect(h.split('*/').length).toBe(2)
    expect(h.split('/*').length).toBe(2)
    expect(h).not.toMatch(/^#error/m)
  })
})

describe('sanitizeName', () => {
  it('keeps an ordinary name', () => {
    expect(sanitizeName('Kick 01 (dry).wav')).toBe('Kick 01 (dry).wav')
    expect(sanitizeName('snäre.aiff')).toBe('snäre.aiff')
  })

  it('breaks comment marks and removes control characters', () => {
    for (const name of ['*/', '/*', '*/*/', '/*/', '**//', 'a\r\nb', 'x\u2028y', 'tab\there', '\u0000']) {
      const s = sanitizeName(name)
      expect(s).not.toContain('*/')
      expect(s).not.toContain('/*')
      expect(s).not.toMatch(/[\u0000-\u001f\u007f\u2028\u2029]/)
    }
  })

  it('never cuts a surrogate pair in half', () => {
    const s = sanitizeName('a' + '\u{1f941}'.repeat(80))
    expect(Array.from(s).length).toBe(60)
    expect(s).toBe('a' + '\u{1f941}'.repeat(56) + '...')
    // No lone surrogate is left.
    expect(s).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/)
  })

  it('shortens a long name', () => {
    const s = sanitizeName('x'.repeat(200))
    expect(s.length).toBe(60)
    expect(s.endsWith('...')).toBe(true)
  })
})
