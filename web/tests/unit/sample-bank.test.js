import { describe, expect, it } from 'vitest'
import {
  BANK_LIMIT_BYTES,
  FIRMWARE_RESERVE_BYTES,
  FLASH_BYTES,
  SAMPLE_RATE,
  SLOT_COUNT,
  bankSize,
  bytesToSeconds,
  clearSlot,
  emptyBank,
  fillEmptySlots,
  fillSlot,
  moveSlot,
  selectedSlot,
  slotSamples,
  slotSeconds,
} from '../../src/lib/sample-bank.js'

const entry = (name, bytes = 4) => ({ name, pcm: new Uint8Array(bytes) })
const names = (bank) => bank.map((e) => e?.name ?? null)

describe('sample bank constants', () => {
  it('has 18 slots at the firmware PWM interrupt rate', () => {
    expect(SLOT_COUNT).toBe(18)
    expect(SAMPLE_RATE).toBe(36621.09375)
  })

  it('keeps the firmware reserve out of the flash that the sketch may use', () => {
    expect(FLASH_BYTES).toBe(2_088_960)
    expect(BANK_LIMIT_BYTES).toBe(FLASH_BYTES - FIRMWARE_RESERVE_BYTES)
    // The measured firmware with an empty bank is 53,180 bytes; the reserve
    // must stay well above it.
    expect(FIRMWARE_RESERVE_BYTES).toBeGreaterThan(2 * 53_180)
  })
})

describe('slot model', () => {
  it('starts with 18 empty slots', () => {
    expect(emptyBank()).toEqual(Array(18).fill(null))
  })

  it('fills one slot and leaves the old bank as it was', () => {
    const bank = emptyBank()
    const next = fillSlot(bank, 4, entry('kick'))
    expect(next[4].name).toBe('kick')
    expect(bank[4]).toBe(null)
    expect(fillSlot(next, 4, entry('snare'))[4].name).toBe('snare')
  })

  it('refuses a slot number outside the bank', () => {
    expect(() => fillSlot(emptyBank(), 18, entry('x'))).toThrow(RangeError)
    expect(() => fillSlot(emptyBank(), -1, entry('x'))).toThrow(RangeError)
    expect(() => moveSlot(emptyBank(), 0, 1.5)).toThrow(RangeError)
  })

  it('fills the next empty slots in order and counts what is left', () => {
    let bank = fillSlot(emptyBank(), 1, entry('b'))
    const { bank: next, left } = fillEmptySlots(bank, [entry('a'), entry('c'), entry('d')])
    expect(names(next).slice(0, 5)).toEqual(['a', 'b', 'c', 'd', null])
    expect(left).toBe(0)

    bank = emptyBank().map((_, i) => (i === 17 ? null : entry(`s${i}`)))
    const full = fillEmptySlots(bank, [entry('x'), entry('y'), entry('z')])
    expect(full.bank[17].name).toBe('x')
    expect(full.left).toBe(2)
  })

  it('moves a slot to an empty slot and swaps two filled slots', () => {
    const bank = fillSlot(fillSlot(emptyBank(), 0, entry('a')), 2, entry('c'))
    const moved = moveSlot(bank, 0, 5)
    expect([moved[0], moved[5].name]).toEqual([null, 'a'])
    const swapped = moveSlot(bank, 0, 2)
    expect([swapped[0].name, swapped[2].name]).toEqual(['c', 'a'])
    expect(moveSlot(bank, 2, 2)).toEqual(bank)
  })

  it('clears a slot', () => {
    const bank = fillSlot(emptyBank(), 3, entry('a'))
    expect(clearSlot(bank, 3)[3]).toBe(null)
    expect(bank[3].name).toBe('a')
  })
})

describe('size', () => {
  it('measures slots in 16-bit samples and seconds', () => {
    expect(slotSamples(null)).toBe(0)
    expect(slotSamples({ name: 'bad', error: 'no' })).toBe(0)
    expect(slotSamples(entry('a', 10))).toBe(5)
    const oneSecond = entry('a', Math.round(SAMPLE_RATE) * 2)
    expect(slotSeconds(oneSecond)).toBeCloseTo(1, 4)
    expect(bytesToSeconds(SAMPLE_RATE * 2)).toBe(1)
  })

  it('reports used and free space against the limit', () => {
    const bank = fillSlot(fillSlot(emptyBank(), 0, entry('a', 1000)), 9, entry('b', 2000))
    const size = bankSize(bank)
    expect(size.usedBytes).toBe(3000)
    expect(size.freeBytes).toBe(BANK_LIMIT_BYTES - 3000)
    expect(size.over).toBe(false)
    expect(size.overSeconds).toBe(0)
    expect(size.usedSeconds + size.freeSeconds).toBeCloseTo(bytesToSeconds(BANK_LIMIT_BYTES), 9)
  })

  it('is full at exactly the limit and over one sample past it', () => {
    expect(bankSize(fillSlot(emptyBank(), 0, entry('a', BANK_LIMIT_BYTES))).over).toBe(false)
    const over = bankSize(fillSlot(emptyBank(), 0, entry('a', BANK_LIMIT_BYTES + 2)))
    expect(over.over).toBe(true)
    // One sample over still asks for a tenth of a second: never less than
    // what must go.
    expect(over.overSeconds).toBe(0.1)
  })

  it('rounds the seconds to remove up, so removing them is enough', () => {
    const extra = Math.round(SAMPLE_RATE * 2 * 1.23)
    const size = bankSize(fillSlot(emptyBank(), 0, entry('a', BANK_LIMIT_BYTES + extra)))
    expect(size.overSeconds).toBe(1.3)
    expect(size.overSeconds).toBeGreaterThanOrEqual(bytesToSeconds(-size.freeBytes))
  })
})

describe('selectedSlot', () => {
  it('is group * 6 + index with IN2 low', () => {
    expect(selectedSlot(0, 0, false)).toBe(0)
    expect(selectedSlot(1, 2, false)).toBe(8)
    expect(selectedSlot(2, 5, false)).toBe(17)
  })

  it('adds 6 with IN2 high and wraps past slot 18 as the firmware does', () => {
    expect(selectedSlot(0, 3, true)).toBe(9)
    expect(selectedSlot(1, 5, true)).toBe(17)
    // 12 + 6 = 18 is past the last slot: 18 % 6 = 0.
    expect(selectedSlot(2, 0, true)).toBe(0)
    expect(selectedSlot(2, 5, true)).toBe(5)
  })

  it('always gives a slot in the bank', () => {
    for (let g = 0; g < 3; g++) {
      for (let i = 0; i < 6; i++) {
        for (const in2 of [false, true]) {
          const slot = selectedSlot(g, i, in2)
          expect(slot).toBeGreaterThanOrEqual(0)
          expect(slot).toBeLessThan(SLOT_COUNT)
        }
      }
    }
  })
})
