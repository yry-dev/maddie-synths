import { describe, expect, it } from 'vitest'
import { RollingScope, Scope, traceRange, traceY } from '../../src/lib/scope.js'
import { controlText, dragValue, knobAngle, validLatchChoices } from '../../src/lib/controls.js'

describe('Scope', () => {
  it('starts each frame at a rising zero crossing', () => {
    const scope = new Scope({ windowSamples: 64, points: 32, holdoff: 10 })
    const block = new Float32Array(128)
    // A sine with a 40-sample period, starting at a phase that is not zero.
    let frame = null
    for (let b = 0; b < 4 && !frame; b++) {
      for (let i = 0; i < 128; i++) block[i] = Math.sin((2 * Math.PI * (b * 128 + i + 7)) / 40)
      frame = scope.push(block)
    }
    expect(frame).toHaveLength(32)
    expect(frame[0]).toBeGreaterThanOrEqual(0)
    expect(frame[0]).toBeLessThan(0.2)
    expect(frame[1]).toBeGreaterThan(frame[0])
  })

  it('still sends frames for a flat signal', () => {
    const scope = new Scope({ windowSamples: 64, points: 32, holdoff: 0 })
    const block = new Float32Array(128).fill(2)
    const frames = [scope.push(block), scope.push(block)].filter(Boolean)
    expect(frames.length).toBeGreaterThan(0)
    expect(frames[0].every((v) => v === 2)).toBe(true)
  })
})

describe('RollingScope', () => {
  it('sends the last window in time order, newest sample last', () => {
    const scope = new RollingScope({ windowSamples: 64, points: 64, every: 128 })
    const block = new Float32Array(128)
    for (let i = 0; i < 128; i++) block[i] = i
    const frame = scope.push(block)
    expect(frame).toHaveLength(64)
    expect(frame[0]).toBe(64)
    expect(frame[63]).toBe(127)
  })

  it('keeps the largest sample of each group of `decimate` and waits `every` samples between frames', () => {
    const scope = new RollingScope({ windowSamples: 256, points: 64, every: 256 })
    const block = new Float32Array(128)
    let t = 0
    const next = () => {
      for (let i = 0; i < 128; i++) block[i] = t++
      return scope.push(block)
    }
    expect(next()).toBe(null)
    const frame = next()
    expect(frame[63]).toBe(255)
    expect(frame[62]).toBe(251)
  })

  it('shows a 1 ms pulse in a two-second window', () => {
    const sr = 48000
    const scope = new RollingScope({ windowSamples: 2 * sr, points: 512, every: sr / 30 })
    const block = new Float32Array(128)
    let t = 0
    let frame = null
    for (let b = 0; b < sr / 128; b++) {
      // A 10 V pulse, 1 ms (48 samples) long, at 0.5 s.
      for (let i = 0; i < 128; i++, t++) block[i] = t >= sr / 2 && t < sr / 2 + sr / 1000 ? 10 : 0
      frame = scope.push(block) ?? frame
    }
    expect(Math.max(...frame)).toBe(10)
  })
})

describe('trace range', () => {
  it('takes the range from the JSON file', () => {
    expect(traceRange({ kind: 'cv', range: [0, 10] })).toEqual([0, 10])
  })

  it('falls back to the jack kind for a missing or bad range', () => {
    expect(traceRange({ kind: 'audio' })).toEqual([-5, 5])
    expect(traceRange({ kind: 'gate' })).toEqual([0, 10])
    expect(traceRange({ kind: 'cv' })).toEqual([-10, 10])
    expect(traceRange({ kind: 'cv', range: [5, -5] })).toEqual([-10, 10])
    expect(traceRange({ kind: 'other' })).toEqual([-10, 10])
  })

  it('maps volts to a height from 0 to 1 and stops at the edges', () => {
    expect(traceY([-5, 5], 0)).toBe(0.5)
    expect(traceY([0, 10], 10)).toBe(1)
    expect(traceY([0, 10], -3)).toBe(0)
    expect(traceY([0, 10], 12)).toBe(1)
  })
})

describe('knob controls', () => {
  const knob = { min: 0, max: 1, default: 0.5 }
  const chord = { min: 0, max: 23, snap: true, choices: Array.from({ length: 24 }, (_, i) => `c${i}`) }

  it('turns clockwise as the value rises: low values point left, high values right', () => {
    expect(knobAngle(knob, 0)).toBeCloseTo(-0.83 * 180, 6)
    expect(knobAngle(knob, 1)).toBeCloseTo(0.83 * 180, 6)
    expect(knobAngle(knob, 0.5)).toBeCloseTo(0, 6)
    expect(knobAngle(knob, 0.75)).toBeGreaterThan(knobAngle(knob, 0.25))
    expect(knobAngle(chord, 0)).toBeCloseTo(-0.83 * 180, 6)
    expect(knobAngle(chord, 23)).toBeCloseTo(0.83 * 180, 6)
  })

  it('raises the value on an upward drag and clamps it', () => {
    expect(dragValue(knob, 0.5, -100)).toBeCloseTo(1, 6)
    expect(dragValue(knob, 0.5, 1000)).toBe(0)
    expect(dragValue(knob, 0.5, -100, true)).toBeCloseTo(0.55, 6)
  })

  it('names a snapped choice and formats a unit', () => {
    expect(controlText(chord, 14.6)).toBe('c15')
    expect(controlText({ min: 0, max: 1, unit: '%', displayScale: 100 }, 0.5)).toBe('50 %')
  })
})

describe('latch controls', () => {
  it('says on or off for a latch with no choices', () => {
    const latch = { type: 'latch', default: 0 }
    expect(controlText(latch, 0)).toBe('off')
    expect(controlText(latch, 1)).toBe('on')
  })

  it('names the state from its choices: index 0 is off, index 1 is on', () => {
    const latch = { type: 'latch', default: 0, choices: ['8 steps', '16 steps'] }
    expect(controlText(latch, 0)).toBe('8 steps')
    expect(controlText(latch, 1)).toBe('16 steps')
    expect(controlText(latch, 0.4)).toBe('8 steps')
    expect(controlText(latch, 0.6)).toBe('16 steps')
  })

  it('says on or off when the choices are bad', () => {
    expect(controlText({ type: 'latch', choices: 'ab' }, 0)).toBe('off')
    expect(controlText({ type: 'latch', choices: 'ab' }, 1)).toBe('on')
    expect(controlText({ type: 'latch', choices: ['a'] }, 1)).toBe('on')
  })

  it('accepts only exactly two non-empty strings as choices', () => {
    for (const bad of [['a'], ['a', 'b', 'c'], ['', 'x'], ['  ', 'x'], 'ab', [1, 2], null]) {
      expect(validLatchChoices(bad), JSON.stringify(bad)).toBe(false)
    }
    expect(validLatchChoices(['8 steps', '16 steps'])).toBe(true)
  })
})
