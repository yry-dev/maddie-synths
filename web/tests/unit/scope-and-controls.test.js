import { describe, expect, it } from 'vitest'
import { Scope } from '../../src/lib/scope.js'
import { controlText, dragValue, knobAngle } from '../../src/lib/controls.js'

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

describe('knob controls', () => {
  const knob = { min: 0, max: 1, default: 0.5 }
  const chord = { min: 0, max: 23, snap: true, choices: Array.from({ length: 24 }, (_, i) => `c${i}`) }

  it('draws the Reversed<> sweep: low values point right, high values left', () => {
    expect(knobAngle(knob, 0)).toBeCloseTo(0.83 * 180, 6)
    expect(knobAngle(knob, 1)).toBeCloseTo(-0.83 * 180, 6)
    expect(knobAngle(knob, 0.5)).toBeCloseTo(0, 6)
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
