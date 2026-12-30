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

export const AUDIO_WAVES = ['Saw', 'Square', 'Sine', 'Noise']

export const AUDIO_MODES = ['Steady', 'Plucked']

// Time constant of the Plucked audio source's decay. At 120 BPM a beat lasts
// 0.5 s, so the tone falls to about 13% before the next pluck. That is slow
// enough to hear a delay or reverb tail and fast enough to leave a gap.
const PLUCK_DECAY_SECONDS = 0.25

// A pluck rises to full level over about this long. A jump in one sample
// would click.
const PLUCK_ATTACK_SECONDS = 0.001

// The source kinds and their parameters. The page builds its source controls
// from this list. `only` limits a source to input jacks of one kind: the
// note sequence makes sense only on a 1 V/oct jack, and the audio source only
// on an audio jack. A source with no `only` suits every jack.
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
    only: 'voct',
    params: [
      { key: 'notes', label: 'Notes (semitones)', text: true, default: '0 7 12 3' },
      { key: 'octave', label: 'Octave', min: -2, max: 3, step: 1, default: 0, unit: 'V' },
    ],
  },
  audio: {
    label: 'Audio',
    only: 'audio',
    params: [
      { key: 'wave', label: 'Wave', choices: AUDIO_WAVES, default: 0 },
      { key: 'pitch', label: 'Pitch', min: 20, max: 2000, step: 1, default: 110, unit: 'Hz' },
      // Peak volts. The wave is bipolar, so +/-5 V matches Rack audio.
      { key: 'level', label: 'Level', min: 0, max: 5, step: 0.05, default: 5, unit: 'V' },
      { key: 'mode', label: 'Mode', choices: AUDIO_MODES, default: 1 },
    ],
  },
}

// The source kinds offered for a jack of the given kind ('trigger', 'cv',
// 'voct' and so on, from the module's JSON file).
export function sourceKindsFor(jackKind) {
  return Object.keys(SOURCE_KINDS).filter((k) => !SOURCE_KINDS[k].only || SOURCE_KINDS[k].only === jackKind)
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

// One sample of the audio source's wave, from -1 to 1. The saw and the square
// are naive (not band-limited), so they alias at high pitch. That is fine for a
// bench tone, and it keeps the worklet code short.
function audioValue(wave, phase) {
  switch (wave) {
    case 1:
      return phase < 0.5 ? 1 : -1
    case 2:
      return Math.sin(2 * Math.PI * phase)
    case 3:
      return 2 * Math.random() - 1
    default:
      return 2 * phase - 1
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

    case 'audio': {
      // `env` is the Plucked decay. Each new beat of the transport sets it back
      // to 1, and `gain` follows it through the short attack. The phase and
      // the envelope live here, so update() keeps both.
      let phase = 0
      let env = 1
      let gain = 0
      let lastBeat = -1
      source.fill = (out, n, t) => {
        const inc = p.pitch / t.sampleRate
        const step = t.beatsPerSample()
        const decay = Math.exp(-1 / (PLUCK_DECAY_SECONDS * t.sampleRate))
        const attack = 1 - Math.exp(-1 / (PLUCK_ATTACK_SECONDS * t.sampleRate))
        for (let i = 0; i < n; i++) {
          const beat = Math.floor(t.beat + i * step)
          if (beat !== lastBeat) {
            lastBeat = beat
            env = 1
          }
          gain += (env - gain) * attack
          out[i] = p.level * audioValue(p.wave, phase) * (p.mode === 1 ? gain : 1)
          env *= decay
          phase += inc
          phase -= Math.floor(phase)
        }
      }
      break
    }

    default:
      source.fill = (out, n) => out.fill(0, 0, n)
  }
  return source
}
