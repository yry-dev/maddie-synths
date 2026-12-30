import { describe, expect, it } from 'vitest'
import {
  AUDIO_WAVES,
  BLOCK,
  GATE_VOLTS,
  createSource,
  createTransport,
  initialSourceKind,
  parseNotes,
  sourceKindsFor,
} from '../../src/lib/sources.js'

const SR = 48000

// Run a source for `blocks` blocks and return every sample.
function run(source, blocks, transport = createTransport(SR, 120)) {
  const all = []
  const buf = new Float32Array(BLOCK)
  for (let b = 0; b < blocks; b++) {
    source.fill(buf, BLOCK, transport)
    all.push(...buf)
    transport.advance(BLOCK)
  }
  return all
}

function risingEdges(samples, threshold = 1) {
  let edges = 0
  for (let i = 1; i < samples.length; i++) if (samples[i - 1] < threshold && samples[i] >= threshold) edges++
  return edges
}

describe('sourceKindsFor', () => {
  it('offers the note sequence only on a 1 V/oct jack', () => {
    expect(sourceKindsFor('voct')).toContain('sequence')
    expect(sourceKindsFor('trigger')).not.toContain('sequence')
    expect(sourceKindsFor('trigger')).toContain('clock')
    expect(sourceKindsFor('audio')).not.toContain('sequence')
  })

  it('offers the audio source only on an audio jack', () => {
    expect(sourceKindsFor('audio')).toContain('audio')
    for (const kind of ['cv', 'gate', 'trigger', 'voct']) expect(sourceKindsFor(kind)).not.toContain('audio')
  })
})

describe('initialSourceKind', () => {
  it('starts a jack on its defaultSource', () => {
    expect(initialSourceKind({ kind: 'trigger', defaultSource: 'clock' })).toBe('clock')
    expect(initialSourceKind({ kind: 'voct', defaultSource: 'sequence' })).toBe('sequence')
  })

  it('starts a jack with no defaultSource on Off', () => {
    expect(initialSourceKind({ kind: 'trigger' })).toBe('off')
  })

  it('starts on Off when the bench does not offer that kind for the jack', () => {
    // A note sequence makes sense only on a 1 V/oct jack.
    expect(initialSourceKind({ kind: 'cv', defaultSource: 'sequence' })).toBe('off')
    expect(initialSourceKind({ kind: 'trigger', defaultSource: 'drum machine' })).toBe('off')
    expect(initialSourceKind({ kind: 'trigger', defaultSource: 3 })).toBe('off')
  })
})

describe('off', () => {
  it('writes zeros', () => {
    expect(run(createSource('off'), 2).every((v) => v === 0)).toBe(true)
  })

  it('stands in for an unknown kind', () => {
    expect(createSource('nonsense').kind).toBe('off')
  })
})

describe('clock', () => {
  it('gives one gate for each beat at the bench tempo', () => {
    // 120 BPM is 2 beats a second, so 2.01 s holds five beats: 0, 0.5, 1, 1.5
    // and 2 s. The leading 0 lets the gate at sample 0 count as an edge.
    const blocks = Math.ceil((SR * 2.01) / BLOCK)
    const s = run(createSource('clock'), blocks)
    expect(risingEdges([0, ...s])).toBe(5)
  })

  it('holds the gate high for the width it is given', () => {
    const s = run(createSource('clock', { width: 25 }), Math.ceil(SR / 2 / BLOCK))
    const beat = SR / 2
    const high = s.slice(0, beat).filter((v) => v === GATE_VOLTS).length
    expect(high / beat).toBeCloseTo(0.25, 2)
  })

  it('follows a tempo change without a jump in the beat', () => {
    const t = createTransport(SR, 120)
    const src = createSource('clock')
    run(src, 10, t)
    const before = t.beat
    t.bpm = 240
    t.advance(BLOCK)
    expect(t.beat - before).toBeCloseTo((BLOCK * 4) / SR, 9)
  })
})

describe('manual trigger', () => {
  it('stays low until fired, then sends one 10 ms pulse', () => {
    const src = createSource('trigger')
    expect(run(src, 4).every((v) => v === 0)).toBe(true)
    src.fire()
    const s = run(src, 10)
    expect(s[0]).toBe(GATE_VOLTS)
    expect(s.filter((v) => v === GATE_VOLTS).length).toBe(Math.round(0.01 * SR))
    expect(risingEdges([0, ...s])).toBe(1)
  })
})

describe('LFO', () => {
  it('swings between plus and minus its level', () => {
    const s = run(createSource('lfo', { rate: 10, level: 2 }), Math.ceil(SR / BLOCK))
    expect(Math.max(...s)).toBeCloseTo(2, 2)
    expect(Math.min(...s)).toBeCloseTo(-2, 2)
  })

  it('runs at its rate', () => {
    const s = run(createSource('lfo', { rate: 5, shape: 3, level: 5 }), Math.ceil(SR / BLOCK))
    // The square starts high, so its rising edges in the first second come at
    // 0.2, 0.4, 0.6 and 0.8 s.
    expect(risingEdges(s.slice(0, SR), 0)).toBe(4)
  })
})

describe('audio', () => {
  const peak = (xs) => Math.max(...xs.map(Math.abs))

  it('starts an audio jack on its defaultSource', () => {
    expect(initialSourceKind({ kind: 'audio', defaultSource: 'audio' })).toBe('audio')
    expect(initialSourceKind({ kind: 'cv', defaultSource: 'audio' })).toBe('off')
  })

  it('keeps every wave within plus and minus its level, with no NaN', () => {
    for (let wave = 0; wave < AUDIO_WAVES.length; wave++) {
      const out = run(createSource('audio', { wave, level: 3, mode: 0 }), 50)
      expect(out.every(Number.isFinite)).toBe(true)
      expect(peak(out)).toBeLessThanOrEqual(3)
      expect(peak(out)).toBeGreaterThan(2)
    }
  })

  it('holds its amplitude when Steady', () => {
    const out = run(createSource('audio', { wave: 2, mode: 0 }), 400)
    expect(peak(out.slice(0, 4800))).toBeCloseTo(peak(out.slice(-4800)), 1)
  })

  it('runs at its pitch', () => {
    const out = run(createSource('audio', { wave: 2, pitch: 100, mode: 0 }), 375)
    // 375 blocks last 1 s. The first rise starts at exactly 0 V, so allow one fewer.
    expect(Math.abs(risingEdges(out, 0) - 100)).toBeLessThanOrEqual(1)
  })

  it('decays within a beat and plucks again on the next beat when Plucked', () => {
    const beat = SR / 2
    const out = run(createSource('audio', { wave: 2, pitch: 110, mode: 1 }), (2 * beat) / BLOCK)
    const early = peak(out.slice(0, 480))
    const late = peak(out.slice(beat - 480, beat))
    const again = peak(out.slice(beat, beat + 480))
    expect(late).toBeLessThan(early / 4)
    expect(again).toBeGreaterThan(early * 0.9)
  })
})

describe('update', () => {
  it('changes an LFO rate without a jump in its wave', () => {
    const t = createTransport(SR, 120)
    const lfo = createSource('lfo', { rate: 1, level: 1 })
    const a = run(lfo, 20, t)
    lfo.update({ rate: 2 })
    const b = run(lfo, 1, t)
    // At 1 to 2 Hz one sample moves the wave by far less than 0.01 V.
    expect(Math.abs(b[0] - a.at(-1))).toBeLessThan(0.01)
  })

  it('keeps the phase of an audio source', () => {
    const t = createTransport(SR, 120)
    const tone = createSource('audio', { wave: 0, pitch: 100, mode: 0 })
    const a = run(tone, 3, t)
    tone.update({ pitch: 101 })
    const b = run(tone, 1, t)
    // A saw at 100 Hz moves 2 * 100 / 48000 per sample; a restart would jump to -1.
    expect(Math.abs(b[0] - a.at(-1))).toBeLessThan(0.05)
  })

  it('reads a new note list for a sequence', () => {
    const seq = createSource('sequence', { notes: '0' })
    seq.update({ notes: '12' })
    expect(run(seq, 1)[0]).toBeCloseTo(1, 6)
  })
})

describe('fixed voltage', () => {
  it('holds its voltage', () => {
    expect(run(createSource('voltage', { volts: 1.5 }), 2).every((v) => v === 1.5)).toBe(true)
  })
})

describe('note sequence', () => {
  it('parses semitones and falls back to the root', () => {
    expect(parseNotes('0 7, 12 x 3')).toEqual([0, 7, 12, 3])
    expect(parseNotes('')).toEqual([0])
  })

  it('plays one note a beat at 1 V/oct', () => {
    const s = run(createSource('sequence', { notes: '0 12 7', octave: 1 }), Math.ceil((SR * 1.6) / BLOCK))
    const beat = SR / 2
    expect(s[10]).toBeCloseTo(1, 6)
    expect(s[beat + 10]).toBeCloseTo(2, 6)
    expect(s[2 * beat + 10]).toBeCloseTo(1 + 7 / 12, 6)
    expect(s[3 * beat - 10]).toBeCloseTo(1 + 7 / 12, 6)
  })
})
