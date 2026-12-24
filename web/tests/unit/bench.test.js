import { describe, expect, it } from 'vitest'
import { BenchEngine, normalizeControl } from '../../src/lib/bench.js'
import { BLOCK } from '../../src/lib/sources.js'

// A stand-in for a web module's wasm exports. It records each call and lays
// its jack buffers out in a small memory, as the real glue does.
function fakeWebModule() {
  const memory = new WebAssembly.Memory({ initial: 1 })
  const calls = []
  const settings = {}
  const controls = {}
  let lastIn1 = null
  return {
    memory,
    calls,
    controls,
    lastIn1: () => lastIn1,
    wm_init: (sr) => calls.push(['init', sr]),
    wm_set_control: (i, v) => {
      controls[i] = v
      calls.push(['control', i, v])
    },
    wm_set_setting: (i, v) => (settings[i] = v),
    wm_get_setting: (i) => settings[i] ?? 0,
    wm_input: (i) => 4096 + i * BLOCK * 4,
    wm_output: (i) => 8192 + i * BLOCK * 4,
    wm_light: () => 0.5,
    wm_process(n) {
      calls.push(['process', n, controls[3]])
      lastIn1 = new Float32Array(memory.buffer, 4096, n).slice()
    },
  }
}

const desc = {
  controls: [
    { index: 0, type: 'knob', min: 0, max: 23, default: 15, snap: true },
    { index: 1, type: 'knob', min: 0, max: 1, default: 0.5 },
    { index: 3, type: 'button' },
  ],
  settings: [{ index: 1, default: 2 }],
  lights: [{ index: 0 }],
  inputs: [{ index: 0, kind: 'trigger' }],
  outputs: [{ index: 0, kind: 'audio' }],
}

describe('normalizeControl', () => {
  it('scales the JSON range to 0..1 and rounds a snapped control', () => {
    expect(normalizeControl(desc.controls[0], 15.4)).toBeCloseTo(15 / 23, 6)
    expect(normalizeControl(desc.controls[1], 2)).toBe(1)
    expect(normalizeControl(desc.controls[2], 0.7)).toBe(1)
  })

  it('makes a latch 0 or 1', () => {
    const latch = { index: 4, type: 'latch', default: 0 }
    expect(normalizeControl(latch, 0.7)).toBe(1)
    expect(normalizeControl(latch, 0.2)).toBe(0)
  })
})

describe('BenchEngine latch', () => {
  it('sends a latch at once and keeps it after a block', () => {
    const wm = fakeWebModule()
    const latchDesc = { ...desc, controls: [{ index: 3, type: 'latch', default: 1 }] }
    const engine = new BenchEngine(wm, latchDesc, 48000)
    expect(wm.controls[3]).toBe(1)
    engine.setControl(3, 0)
    expect(wm.controls[3]).toBe(0)
    engine.process()
    engine.process()
    expect(wm.controls[3]).toBe(0)
  })
})

describe('BenchEngine', () => {
  it('sends the JSON defaults on start', () => {
    const wm = fakeWebModule()
    const engine = new BenchEngine(wm, desc, 44100)
    expect(wm.calls[0]).toEqual(['init', 44100])
    expect(wm.controls[0]).toBeCloseTo(15 / 23, 6)
    expect(wm.controls[1]).toBe(0.5)
    expect(engine.settings()).toEqual([2])
    expect(engine.lights()).toEqual([0.5])
  })

  it('fills each input jack from its source before it processes', () => {
    const wm = fakeWebModule()
    const engine = new BenchEngine(wm, desc, 48000)
    engine.setSource(0, 'voltage', { volts: 3 })
    engine.process()
    expect(wm.lastIn1().every((v) => v === 3)).toBe(true)
  })

  it('keeps a quick button press for one block', () => {
    const wm = fakeWebModule()
    const engine = new BenchEngine(wm, desc, 48000)
    // Press and release before any block runs: the wasm must still see 1.
    engine.setControl(3, 1)
    engine.setControl(3, 0)
    engine.process()
    const processed = wm.calls.filter((c) => c[0] === 'process')
    expect(processed.at(-1)[2]).toBe(1)
    expect(wm.controls[3]).toBe(0)
  })

  it('releases a held button at once after a block has seen it', () => {
    const wm = fakeWebModule()
    const engine = new BenchEngine(wm, desc, 48000)
    engine.setControl(3, 1)
    engine.process()
    engine.setControl(3, 0)
    expect(wm.controls[3]).toBe(0)
  })

  it('fires a manual trigger on the next block', () => {
    const wm = fakeWebModule()
    const engine = new BenchEngine(wm, desc, 48000)
    engine.setSource(0, 'trigger')
    engine.process()
    expect(wm.lastIn1()[0]).toBe(0)
    engine.fire(0)
    engine.process()
    expect(wm.lastIn1()[0]).toBe(10)
  })

  it('keeps an LFO running when only its parameters change', () => {
    const wm = fakeWebModule()
    const engine = new BenchEngine(wm, desc, 48000)
    engine.setSource(0, 'lfo', { rate: 1, level: 1 })
    const before = engine.sources.get(0)
    for (let i = 0; i < 40; i++) engine.process()
    const last = wm.lastIn1().at(-1)
    engine.setSource(0, 'lfo', { rate: 1, level: 1, shape: 0 })
    expect(engine.sources.get(0)).toBe(before)
    engine.process()
    // A fresh LFO would restart at 0 V. This one goes on from where it was.
    expect(wm.lastIn1()[0]).toBeCloseTo(last, 2)
    expect(wm.lastIn1()[0]).toBeGreaterThan(0.5)
  })

  it('makes a new source when the kind changes', () => {
    const wm = fakeWebModule()
    const engine = new BenchEngine(wm, desc, 48000)
    engine.setSource(0, 'lfo')
    const lfo = engine.sources.get(0)
    engine.setSource(0, 'voltage', { volts: 2 })
    expect(engine.sources.get(0)).not.toBe(lfo)
    expect(engine.sources.get(0).kind).toBe('voltage')
  })

  it('stops with a clear message when a jack index has no buffer', () => {
    const wm = fakeWebModule()
    wm.wm_input = () => 0
    const bad = { ...desc, slug: 'test-module', inputs: [{ index: 9, name: 'Nowhere', kind: 'cv' }] }
    expect(() => new BenchEngine(wm, bad, 48000)).toThrow(/test-module: the web module has no input jack 9/)
  })
})
