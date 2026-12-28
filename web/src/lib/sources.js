/*
 * Sources: the parts of the bench that feed a web module's input jacks.
 *
 * Each source fills one block of samples, in volts, for one input jack. The
 * sources run inside the AudioWorklet, so this file must stay plain JavaScript
 * with no browser or Vue imports. Vitest runs it in node.
 *
 * The clock and the note sequence follow one bench clock (the transport), so a
 * clock on one jack and a sequence on another stay in step.
 */

// One Web Audio render quantum, and the size of each web module jack buffer
// (WM_BLOCK in web/modules/web_module.h).
export const BLOCK = 128

// Eurorack gate and trigger level.
export const GATE_VOLTS = 10

// A manual trigger stays high this long. Rack modules use 1 ms; 10 ms is long
// enough to see on a scope and still far shorter than a button press.
export const TRIGGER_SECONDS = 0.01

export const LFO_SHAPES = ['Sine', 'Triangle', 'Saw', 'Square']

// The source kinds and their parameters. The page builds its source controls
// from this list. `voctOnly` marks a source that only makes sense on a 1 V/oct
// jack.
export const SOURCE_KINDS = {
  off: { label: 'Off', params: [] },
  clock: {
    label: 'Clock',
    params: [{ key: 'width', label: 'Gate width', min: 1, max: 99, step: 1, default: 50, unit: '%' }],
  },
  trigger: { label: 'Manual trigger', params: [] },
  lfo: {
    label: 'LFO',
    params: [
      { key: 'rate', label: 'Rate', min: 0.05, max: 20, step: 0.05, default: 1, unit: 'Hz' },
      { key: 'shape', label: 'Shape', choices: LFO_SHAPES, default: 0 },
      { key: 'level', label: 'Level', min: 0, max: 5, step: 0.05, default: 1, unit: 'V' },
    ],
  },
  voltage: {
    label: 'Fixed voltage',
    params: [{ key: 'volts', label: 'Voltage', min: -5, max: 10, step: 0.01, default: 0, unit: 'V' }],
  },
  sequence: {
    label: 'Note sequence',
    voctOnly: true,
    params: [
      { key: 'notes', label: 'Notes (semitones)', text: true, default: '0 7 12 3' },
      { key: 'octave', label: 'Octave', min: -2, max: 3, step: 1, default: 0, unit: 'V' },
    ],
  },
}

// The source kinds offered for a jack of the given kind ('trigger', 'cv',
// 'voct' and so on, from the module's JSON file).
export function sourceKindsFor(jackKind) {
  return Object.keys(SOURCE_KINDS).filter((k) => !SOURCE_KINDS[k].voctOnly || jackKind === 'voct')
}

// The source kind that an input jack starts with on a new bench: the jack's
// `defaultSource` from the module's JSON file, if the bench offers that kind
// for the jack's kind; else 'off'.
export function initialSourceKind(jack) {
  const kind = jack?.defaultSource
  return typeof kind === 'string' && sourceKindsFor(jack.kind).includes(kind) ? kind : 'off'
}

export function defaultParams(kind) {
  const params = {}
  for (const p of SOURCE_KINDS[kind].params) params[p.key] = p.default
  return params
}

// "0 7 12 3" -> [0, 7, 12, 3]. Commas also separate notes. Anything that is not
// a number is dropped, and an empty list plays the root only.
export function parseNotes(text) {
  const notes = String(text)
    .split(/[\s,]+/)
    .filter((t) => t !== '')
    .map(Number)
    .filter((n) => Number.isFinite(n))
  return notes.length > 0 ? notes : [0]
}

// The bench clock. `beat` counts beats since the start and has a fractional
// part. The engine advances it after each block, so a change of tempo changes
// the speed and does not make the beat jump.
export function createTransport(sampleRate, bpm = 120) {
  return {
    sampleRate,
    bpm,
    beat: 0,
    beatsPerSample() {
      return this.bpm / 60 / this.sampleRate
    },
    advance(n) {
      this.beat += n * this.beatsPerSample()
    },
  }
}

function lfoValue(shape, phase) {
  switch (shape) {
    case 1:
      return 1 - 4 * Math.abs(phase - 0.5)
    case 2:
      return 2 * phase - 1
    case 3:
      return phase < 0.5 ? 1 : -1
    default:
      return Math.sin(2 * Math.PI * phase)
  }
}

// Make a source. `params` may leave out any parameter; the default fills it.
// fill(out, n, transport) writes n samples into out, starting at the
// transport's current beat. fire() is for the manual trigger. update(params)
// changes parameters in place and keeps the source's state, so moving an LFO's
// rate slider does not restart its wave.
export function createSource(kind = 'off', params = {}) {
  if (!SOURCE_KINDS[kind]) kind = 'off'
  const p = { ...defaultParams(kind), ...params }
  const source = {
    kind,
    params: p,
    fill: null,
    fire() {},
    update(next) {
      Object.assign(p, next)
    },
  }

  switch (kind) {
    case 'clock':
      source.fill = (out, n, t) => {
        const step = t.beatsPerSample()
        const width = p.width / 100
        for (let i = 0; i < n; i++) {
          const b = t.beat + i * step
          out[i] = b - Math.floor(b) < width ? GATE_VOLTS : 0
        }
      }
      break

    case 'trigger': {
      // Samples left in the current pulse. fire() starts a pulse at the next
      // block, which is the first sample the worklet can still change.
      let remaining = 0
      let pending = false
      source.fire = () => {
        pending = true
      }
      source.fill = (out, n, t) => {
        if (pending) {
          pending = false
          remaining = Math.max(1, Math.round(TRIGGER_SECONDS * t.sampleRate))
        }
        for (let i = 0; i < n; i++) {
          out[i] = remaining > 0 ? GATE_VOLTS : 0
          if (remaining > 0) remaining--
        }
      }
      break
    }

    case 'lfo': {
      let phase = 0
      source.fill = (out, n, t) => {
        const inc = p.rate / t.sampleRate
        for (let i = 0; i < n; i++) {
          out[i] = p.level * lfoValue(p.shape, phase)
          phase += inc
          phase -= Math.floor(phase)
        }
      }
      break
    }

    case 'voltage':
      source.fill = (out, n) => out.fill(p.volts, 0, n)
      break

    case 'sequence': {
      // 1 V/oct: one semitone is 1/12 V. One note for each beat of the clock.
      let notes = parseNotes(p.notes)
      source.update = (next) => {
        Object.assign(p, next)
        notes = parseNotes(p.notes)
      }
      source.fill = (out, n, t) => {
        const step = t.beatsPerSample()
        for (let i = 0; i < n; i++) {
          const idx = Math.floor(t.beat + i * step) % notes.length
          out[i] = p.octave + notes[idx] / 12
        }
      }
      break
    }

    default:
      source.fill = (out, n) => out.fill(0, 0, n)
  }
  return source
}
