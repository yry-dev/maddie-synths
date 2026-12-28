import { describe, expect, it } from 'vitest'
import { canShareHole, controlLabel, controlPage, controlVisible, holeClashes, holeKey } from '../../src/lib/pages.js'

const knob = (index, x, y, page) => ({ index, name: `Knob ${index}`, type: 'knob', x, y, ...(page && { page }) })
const settings = [{ index: 0, name: 'Bank', default: 0, choices: ['Bank 1', 'Bank 2'] }]

describe('paged controls', () => {
  it('reads a page only with an integer setting and value', () => {
    expect(controlPage(knob(0, 1, 2))).toBe(null)
    expect(controlPage(knob(0, 1, 2, { setting: 0, value: 1 }))).toEqual({ setting: 0, value: 1 })
    expect(controlPage(knob(0, 1, 2, { setting: '0', value: 1 }))).toBe(null)
    expect(controlPage(knob(0, 1, 2, { setting: 0, value: 0.5 }))).toBe(null)
  })

  it('shows a paged control only while its setting holds its value', () => {
    const a = knob(0, 10, 20, { setting: 0, value: 0 })
    const b = knob(3, 10, 20, { setting: 0, value: 1 })
    expect([controlVisible(a, { 0: 0 }), controlVisible(b, { 0: 0 })]).toEqual([true, false])
    expect([controlVisible(a, [1]), controlVisible(b, [1])]).toEqual([false, true])
    // A control with no page shows on every page.
    expect(controlVisible(knob(6, 5, 5), { 0: 1 })).toBe(true)
  })

  it('gives paged controls on one hole one key', () => {
    expect(holeKey(knob(0, 10, 20))).toBe(holeKey(knob(3, 10, 20)))
    expect(holeKey(knob(0, 10, 20))).not.toBe(holeKey(knob(1, 10, 21)))
  })

  it('names the page in the accessible name of a paged control', () => {
    expect(controlLabel(knob(3, 10, 20, { setting: 0, value: 1 }), settings)).toBe('Knob 3 (Bank 2)')
    expect(controlLabel(knob(6, 5, 5), settings)).toBe('Knob 6')
    // A page with no matching choice keeps the plain name.
    expect(controlLabel(knob(3, 10, 20, { setting: 2, value: 1 }), settings)).toBe('Knob 3')
  })

  it('lets two controls share a hole only on different values of one setting', () => {
    const a = knob(0, 10, 20, { setting: 0, value: 0 })
    expect(canShareHole(a, knob(3, 10, 20, { setting: 0, value: 1 }))).toBe(true)
    expect(canShareHole(a, knob(3, 10, 20, { setting: 0, value: 0 }))).toBe(false)
    expect(canShareHole(a, knob(3, 10, 20, { setting: 1, value: 1 }))).toBe(false)
    expect(canShareHole(a, knob(3, 10, 20))).toBe(false)
    expect(holeClashes([a, knob(3, 10, 20, { setting: 0, value: 1 }), knob(6, 5, 5)])).toEqual([])
    expect(holeClashes([knob(0, 10, 20), knob(1, 10, 20)])).toEqual(['0/1'])
    // Centres less than 1 mm apart are one hole, paged or not.
    expect(holeClashes([knob(0, 10.03, 21.7), knob(1, 10.04, 21.9)])).toEqual(['0/1'])
    expect(holeClashes([knob(0, 10, 20), knob(1, 10, 21.2)])).toEqual([])
    expect(
      holeClashes([knob(0, 10, 20, { setting: 0, value: 0 }), knob(3, 10.01, 20, { setting: 0, value: 1 })]),
    ).toEqual(['0/3'])
  })
})
