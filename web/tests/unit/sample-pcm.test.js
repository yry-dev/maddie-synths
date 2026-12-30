import { describe, expect, it } from 'vitest'
import { NORMALIZE_PEAK, fromPcm16, mixToMono, monoToPcm, normalize, peak, toPcm16 } from '../../src/lib/sample-pcm.js'

const f32 = (...v) => Float32Array.from(v)

describe('mixToMono', () => {
  it('averages the channels', () => {
    expect(Array.from(mixToMono([f32(1, 0.5, -1), f32(0, 0.5, 1)]))).toEqual([0.5, 0.5, 0])
  })

  it('copies one channel and gives nothing for no channels', () => {
    const ch = f32(0.25, -0.25)
    const out = mixToMono([ch])
    out[0] = 9
    expect(ch[0]).toBe(0.25)
    expect(mixToMono([]).length).toBe(0)
  })
})

describe('normalize', () => {
  it('scales the peak to 95% and keeps the shape', () => {
    const out = normalize(f32(0.1, -0.5, 0.25))
    expect(peak(out)).toBeCloseTo(NORMALIZE_PEAK, 6)
    expect(out[0] / out[1]).toBeCloseTo(-0.2, 6)
  })

  it('leaves a peak below one 16-bit step as it is', () => {
    const faint = f32(1 / 65536, -1 / 40000)
    expect(Array.from(normalize(faint))).toEqual(Array.from(faint))
    // One step and above is sound, and is scaled.
    expect(peak(normalize(f32(1 / 32768)))).toBeCloseTo(NORMALIZE_PEAK, 6)
  })

  it('leaves silence silent and does not change its input', () => {
    expect(Array.from(normalize(f32(0, 0)))).toEqual([0, 0])
    const input = f32(0.5)
    normalize(input)
    expect(input[0]).toBe(0.5)
  })
})

describe('16-bit PCM', () => {
  it('writes signed little-endian pairs', () => {
    expect(Array.from(toPcm16(f32(0, 1, -1, 0.5)))).toEqual([0x00, 0x00, 0xff, 0x7f, 0x01, 0x80, 0x00, 0x40])
  })

  it('clips values outside -1 to 1', () => {
    expect(Array.from(toPcm16(f32(2, -3)))).toEqual([0xff, 0x7f, 0x01, 0x80])
  })

  it('reads back what it wrote', () => {
    const back = fromPcm16(toPcm16(f32(0.5, -0.25, 0)))
    expect(back[0]).toBeCloseTo(0.5, 4)
    expect(back[1]).toBeCloseTo(-0.25, 4)
    expect(back[2]).toBe(0)
  })

  it('reads a view into a larger buffer at its offset', () => {
    const buf = new Uint8Array([9, 0x00, 0x40, 9])
    expect(fromPcm16(buf.subarray(1, 3))[0]).toBe(0.5)
  })

  it('normalizes only when asked', () => {
    const quiet = f32(0.1, -0.1)
    expect(peak(fromPcm16(monoToPcm(quiet)))).toBeCloseTo(0.95, 3)
    expect(peak(fromPcm16(monoToPcm(quiet, false)))).toBeCloseTo(0.1, 3)
  })
})
