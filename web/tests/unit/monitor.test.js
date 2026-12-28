import { describe, expect, it } from 'vitest'
import {
  GATE_HOLD_SECONDS,
  MONITOR_BASE_HZ,
  MONITOR_LEVEL,
  MONITOR_MAX_HZ,
  MONITOR_MIN_HZ,
  MONITOR_SPAN_OCTAVES,
  MonitorTone,
  defaultMonitor,
  monitorChoices,
  monitorFrequency,
} from '../../src/lib/monitor.js'
import { BLOCK } from '../../src/lib/sources.js'

const SR = 48000

// Output jacks as their JSON files describe them.
const BIPOLAR = { index: 0, kind: 'cv', range: [-5, 5] }
const UNIPOLAR = { index: 2, kind: 'cv', range: [0, 10] }
const GATE = { index: 3, kind: 'gate', range: [0, 10] }

// Run the tone over `input` (one value per sample, or a function of the
// sample number) in blocks, as the worklet does.
function run(tone, input, jack, samples) {
  const out = new Float32Array(samples)
  const block = new Float32Array(BLOCK)
  const buf = new Float32Array(BLOCK)
  for (let start = 0; start < samples; start += BLOCK) {
    const n = Math.min(BLOCK, samples - start)
    for (let i = 0; i < n; i++) block[i] = typeof input === 'function' ? input(start + i) : input
    tone.fill(buf, input === null ? null : block, jack, n)
    out.set(buf.subarray(0, n), start)
  }
  return out
}

function risingZeroCrossings(samples) {
  let n = 0
  for (let i = 1; i < samples.length; i++) if (samples[i - 1] < 0 && samples[i] >= 0) n++
  return n
}

function worstDiff(a, b) {
  let worst = 0
  for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]))
  return worst
}

const peak = (xs) => xs.reduce((m, v) => Math.max(m, Math.abs(v)), 0)

// The largest change from one sample to the next. A click is a large step.
function largestStep(xs) {
  let m = 0
  for (let i = 1; i < xs.length; i++) m = Math.max(m, Math.abs(xs[i] - xs[i - 1]))
  return m
}

describe('monitorFrequency', () => {
  it('plays the base pitch at the middle of the range, and the range spans the octave span', () => {
    expect(monitorFrequency(0, [-5, 5])).toBe(MONITOR_BASE_HZ)
    expect(monitorFrequency(5, [0, 10])).toBe(MONITOR_BASE_HZ)
    const half = 2 ** (MONITOR_SPAN_OCTAVES / 2)
    expect(monitorFrequency(5, [-5, 5])).toBeCloseTo(MONITOR_BASE_HZ * half, 6)
    expect(monitorFrequency(-5, [-5, 5])).toBeCloseTo(MONITOR_BASE_HZ / half, 6)
    expect(monitorFrequency(10, [0, 10])).toBeCloseTo(MONITOR_BASE_HZ * half, 6)
    expect(monitorFrequency(0, [0, 10])).toBeCloseTo(MONITOR_BASE_HZ / half, 6)
  })

  it('keeps a Z-like CV (6 to 8 V on a 0..10 V jack) off the clamps, rising with the voltage', () => {
    let last = 0
    for (let v = 6; v <= 8; v += 0.25) {
      const f = monitorFrequency(v, [0, 10])
      expect(f).toBeGreaterThan(MONITOR_MIN_HZ)
      expect(f).toBeLessThan(MONITOR_MAX_HZ)
      expect(f).toBeGreaterThan(last)
      last = f
    }
    // 0.3 octave per volt on a 10 V range.
    expect(monitorFrequency(8, [0, 10]) / monitorFrequency(7, [0, 10])).toBeCloseTo(2 ** 0.3, 6)
  })

  it('stays between the guard pitches, also outside the range and for a non-number', () => {
    expect(monitorFrequency(100, [0, 10])).toBe(MONITOR_MAX_HZ)
    expect(monitorFrequency(-100, [0, 10])).toBe(MONITOR_MIN_HZ)
    expect(monitorFrequency(Infinity, [0, 10])).toBe(MONITOR_MAX_HZ)
    expect(monitorFrequency(NaN, [0, 10])).toBe(MONITOR_MIN_HZ)
  })
})

describe('monitor choices', () => {
  const cv = { index: 0, kind: 'cv' }
  const gate = { index: 2, kind: 'gate' }
  const audio = { index: 1, kind: 'audio' }

  it('offers CV and gate outputs only', () => {
    expect(monitorChoices([cv, audio, gate])).toEqual([cv, gate])
  })

  it('is off for a web module with an audio output, else the first CV or gate output', () => {
    expect(defaultMonitor([audio])).toBe(null)
    expect(defaultMonitor([audio, cv])).toBe(null)
    expect(defaultMonitor([gate, cv])).toBe(2)
    expect(defaultMonitor([])).toBe(null)
  })
})

describe('MonitorTone', () => {
  it('plays the CV as a pitch over the jack range', () => {
    const atMid = risingZeroCrossings(run(new MonitorTone(SR), 0, BIPOLAR, SR))
    const atTop = risingZeroCrossings(run(new MonitorTone(SR), 10, UNIPOLAR, SR))
    expect(Math.abs(atMid - MONITOR_BASE_HZ)).toBeLessThanOrEqual(1)
    expect(Math.abs(atTop - MONITOR_BASE_HZ * 2 ** 1.5)).toBeLessThanOrEqual(1)
  })

  it('keeps a modest level', () => {
    const out = run(new MonitorTone(SR), 0, BIPOLAR, SR / 2)
    expect(peak(out)).toBeLessThanOrEqual(MONITOR_LEVEL + 1e-6)
    expect(peak(out.subarray(SR / 4))).toBeGreaterThan(0.95 * MONITOR_LEVEL)
  })

  it('fades in at the start and fades out when the monitor turns off, with no click', () => {
    const tone = new MonitorTone(SR)
    const start = run(tone, 0, BIPOLAR, SR / 10)
    // A full-level sine at 220 Hz changes by about 0.0144 per sample. A jump
    // from silence to full level would change by up to 0.5.
    expect(largestStep(start)).toBeLessThan(0.02)
    expect(Math.abs(start[0])).toBeLessThan(0.01)
    const stop = run(tone, null, null, SR / 10)
    expect(largestStep(stop)).toBeLessThan(0.02)
    // After 100 ms of fade (20 time constants) the tone is silent.
    expect(peak(stop.subarray(stop.length - BLOCK))).toBeLessThan(1e-4)
  })

  it('plays a gate output only while the gate is open', () => {
    // 100 ms open, 100 ms closed, 100 ms open.
    const gate = (i) => (i < SR / 10 || i >= SR / 5 ? 10 : 0)
    const out = run(new MonitorTone(SR), gate, GATE, (3 * SR) / 10)
    const open = out.subarray(SR / 20, SR / 10)
    const closed = out.subarray(SR / 10 + SR / 20, SR / 5)
    expect(peak(open)).toBeGreaterThan(0.9 * MONITOR_LEVEL)
    expect(peak(closed)).toBeLessThan(0.01)
    expect(largestStep(out)).toBeLessThan(0.02)
    expect(Math.abs(risingZeroCrossings(open) - MONITOR_BASE_HZ / 20)).toBeLessThanOrEqual(1)
  })

  it('is silent for an audio output or with no input', () => {
    expect(peak(run(new MonitorTone(SR), 1, { index: 1, kind: 'audio' }, SR / 10))).toBe(0)
    expect(peak(run(new MonitorTone(SR), null, null, SR / 10))).toBe(0)
  })

  it('keeps its last pitch while it fades out', () => {
    const tone = new MonitorTone(SR)
    // +4 V on a +/-5 V jack: well above the base pitch.
    run(tone, 4, BIPOLAR, SR / 2)
    const high = MONITOR_BASE_HZ * 2 ** 1.2
    expect(tone.freq).toBeCloseTo(high, 6)
    // The first 10 ms of the fade-out still has most of its level.
    const fade = run(tone, null, null, SR / 100)
    expect(tone.freq).toBeCloseTo(high, 6)
    expect(Math.abs(risingZeroCrossings(fade) - high / 100)).toBeLessThanOrEqual(1)
  })

  it('closes the gate when the monitor moves to another jack', () => {
    const tone = new MonitorTone(SR)
    run(tone, 10, GATE, SR / 10)
    expect(tone.gateOpen).toBe(true)
    // 0.5 V is between the thresholds: it neither opens nor closes a gate. On
    // a new jack the gate starts closed, so the tone fades out.
    const other = { ...GATE, index: 4 }
    const out = run(tone, 0.5, other, SR / 10)
    expect(tone.gateOpen).toBe(false)
    expect(peak(out.subarray(out.length - BLOCK))).toBeLessThan(0.01)
  })

  // A train of `ms`-long 10 V triggers, one every `every` samples from sample
  // 0, as a function of the sample number.
  const triggers = (ms, every) => (i) => (i % every < (ms * SR) / 1000 ? 10 : 0)

  it('holds the tone after a short trigger, so 1, 2 and 5 ms triggers sound', () => {
    for (const ms of [1, 2, 5]) {
      const out = run(new MonitorTone(SR), triggers(ms, SR), GATE, SR / 10)
      const hold = Math.round(GATE_HOLD_SECONDS * SR)
      // Near full level by the end of the hold, then a fade with no click.
      expect(peak(out.subarray(0, hold)), `${ms} ms`).toBeGreaterThan(0.8 * MONITOR_LEVEL)
      expect(peak(out.subarray(hold + SR / 40, hold + SR / 20)), `${ms} ms`).toBeLessThan(0.01)
      expect(largestStep(out), `${ms} ms`).toBeLessThan(0.02)
    }
  })

  it('plays a gate longer than the hold exactly as before', () => {
    // A tone with no hold is the tone before this change.
    for (const ms of [12, 30, 100]) {
      const gate = triggers(ms, SR / 5)
      const plain = new MonitorTone(SR)
      plain.holdMax = 0
      const want = run(plain, gate, GATE, SR / 2)
      expect(worstDiff(run(new MonitorTone(SR), gate, GATE, SR / 2), want), `${ms} ms`).toBe(0)
    }
  })

  it('keeps a fast trigger train as separate notes: the hold is at most half the time between rises', () => {
    // Tap Tempo x16 at 120 BPM: a 1 ms trigger every 31.25 ms.
    const every = Math.round(0.03125 * SR)
    const out = run(new MonitorTone(SR), triggers(1, every), GATE, SR / 2)
    for (let k = 2; k < 14; k++) {
      const note = out.subarray(k * every, (k + 1) * every)
      expect(peak(note), `note ${k}`).toBeGreaterThan(0.8 * MONITOR_LEVEL)
      expect(peak(note.subarray(every - BLOCK / 4)), `end of note ${k}`).toBeLessThan(0.15 * MONITOR_LEVEL)
    }
    // Rises 10 ms apart get a hold of 5 ms.
    const tone = new MonitorTone(SR)
    run(tone, triggers(1, SR / 100), GATE, SR / 100 + 1)
    expect(tone.holdLeft).toBe(SR / 200)
  })

  it('keeps the 1 V and 0.1 V gate thresholds', () => {
    const below = run(new MonitorTone(SR), (i) => (i < SR / 1000 ? 0.99 : 0), GATE, SR / 20)
    expect(peak(below)).toBe(0)
    const at = run(new MonitorTone(SR), (i) => (i < SR / 1000 ? 1 : 0), GATE, SR / 20)
    expect(peak(at)).toBeGreaterThan(0.8 * MONITOR_LEVEL)
  })

  it('clears the hold when the monitor moves to another jack', () => {
    const tone = new MonitorTone(SR)
    run(tone, triggers(1, SR), GATE, BLOCK)
    expect(tone.holdLeft).toBeGreaterThan(0)
    // One block on the new jack: the old hold would still have 448 samples.
    const first = run(tone, 0.5, { ...GATE, index: 4 }, BLOCK)
    expect(tone.holdLeft).toBe(0)
    expect(tone.gateOpen).toBe(false)
    // The tone fades from the first sample on the new jack.
    expect(Math.abs(first[BLOCK - 1])).toBeLessThan(0.6 * MONITOR_LEVEL)
    const out = run(tone, 0.5, { ...GATE, index: 4 }, SR / 10)
    expect(peak(out.subarray(out.length - BLOCK))).toBeLessThan(0.01)
  })

  it('never holds on a CV jack', () => {
    const tone = new MonitorTone(SR)
    run(tone, triggers(1, SR / 10), UNIPOLAR, SR / 5)
    expect(tone.holdLeft).toBe(0)
  })

  it('makes no NaN from a NaN on its input', () => {
    const out = run(new MonitorTone(SR), NaN, BIPOLAR, SR / 10)
    expect(out.every((v) => Number.isFinite(v))).toBe(true)
  })
})
