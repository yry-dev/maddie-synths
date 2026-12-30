// Load each built web module in node and run it on the bench engine. This
// tests the real wasm, so `make web-wasm` must run first; the test fails with
// that instruction if a wasm file is missing.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { BenchEngine, instantiateWebModule } from '../../src/lib/bench.js'
import { controlText } from '../../src/lib/controls.js'
import { defaultMonitor } from '../../src/lib/monitor.js'
import { traceRange } from '../../src/lib/scope.js'
import { BLOCK, initialSourceKind, sourceKindsFor } from '../../src/lib/sources.js'

const ROOT = join(import.meta.dirname, '../..')
const SR = 48000

const modules = readdirSync(join(ROOT, 'modules'))
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(join(ROOT, 'modules', f), 'utf8')))

async function load(desc, sampleRate = SR) {
  const path = join(ROOT, 'public/wasm', `${desc.slug}.wasm`)
  if (!existsSync(path)) {
    throw new Error(`${path} is missing. Run \`make web-wasm\` from the repo root before \`pnpm test\`.`)
  }
  const wm = await instantiateWebModule(readFileSync(path))
  return { wm, engine: new BenchEngine(wm, desc, sampleRate) }
}

// Run `seconds` of audio and return output jack `j` as one array.
function render(engine, seconds, j = 0) {
  const blocks = Math.ceil((seconds * engine.transport.sampleRate) / BLOCK)
  const out = new Float32Array(blocks * BLOCK)
  for (let b = 0; b < blocks; b++) out.set(engine.process()[j].buf, b * BLOCK)
  return out
}

// Power of one frequency in a signal (the Goertzel algorithm, which works for
// any frequency, not only an FFT bin).
function powerAt(samples, freq, sampleRate) {
  const w = (2 * Math.PI * freq) / sampleRate
  const k = 2 * Math.cos(w)
  let s1 = 0
  let s2 = 0
  for (const x of samples) {
    const s0 = x + k * s1 - s2
    s2 = s1
    s1 = s0
  }
  return (s1 * s1 + s2 * s2 - k * s1 * s2) / samples.length ** 2
}

// Share of samples whose size is above `volts`.
function shareAbove(samples, volts) {
  return samples.filter((v) => Math.abs(v) > volts).length / samples.length
}

// Run `seconds` and return every output jack as one array each, in JSON order,
// and input jack 0 as the sources filled it.
function renderAll(engine, seconds) {
  const blocks = Math.ceil((seconds * engine.transport.sampleRate) / BLOCK)
  const outs = engine.outputs.map(() => new Float32Array(blocks * BLOCK))
  const in0 = new Float32Array(blocks * BLOCK)
  for (let b = 0; b < blocks; b++) {
    const jacks = engine.process()
    jacks.forEach(({ buf }, j) => outs[j].set(buf, b * BLOCK))
    if (engine.inputs[0]) in0.set(engine.inputs[0].buf, b * BLOCK)
  }
  return { outs, in0 }
}

// Run `seconds` and return every output jack and every input jack (as the
// sources filled them), each as one array, in JSON order. A JS reference of a
// Rack module reads the same input samples as the wasm.
function renderJacks(engine, seconds) {
  const blocks = Math.ceil((seconds * engine.transport.sampleRate) / BLOCK)
  const outs = engine.outputs.map(() => new Float32Array(blocks * BLOCK))
  const ins = engine.inputs.map(() => new Float32Array(blocks * BLOCK))
  for (let b = 0; b < blocks; b++) {
    const jacks = engine.process()
    jacks.forEach(({ buf }, j) => outs[j].set(buf, b * BLOCK))
    engine.inputs.forEach(({ buf }, j) => ins[j].set(buf, b * BLOCK))
  }
  return { outs, ins }
}

// The largest difference between two signals of the same length.
function worstDiff(a, b) {
  let worst = 0
  for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]))
  return worst
}

// Sample indices where a signal rises through `level`.
function risingEdges(xs, level = 1) {
  const edges = []
  for (let i = 1; i < xs.length; i++) if (xs[i - 1] < level && xs[i] >= level) edges.push(i)
  return edges
}

// A JS copy of Rack 2.6.4's dsp::SchmittTrigger::process(in, 0.1, 1), the
// same as wm::SchmittTrigger. It starts uninitialized.
function rackSchmitt() {
  let state = 'unset'
  return (x) => {
    if (state === 'low' && x >= 1) {
      state = 'high'
      return true
    }
    if (state === 'high' && x <= 0.1) state = 'low'
    else if (state === 'unset' && x >= 1) state = 'high'
    else if (state === 'unset' && x <= 0.1) state = 'low'
    return false
  }
}

// Rack's clamp(): fmax(fmin(x, hi), lo).
const rackClamp = (x, lo, hi) => Math.max(Math.min(x, hi), lo)

const span = (xs) => xs.reduce((m, v) => Math.max(m, v), -Infinity) - xs.reduce((m, v) => Math.min(m, v), Infinity)
const mean = (xs) => xs.reduce((a, v) => a + v, 0) / xs.length

// Total distance a signal travels, in volts: a measure of how fast it moves.
function travel(xs) {
  let t = 0
  for (let i = 1; i < xs.length; i++) t += Math.abs(xs[i] - xs[i - 1])
  return t
}

function risingZeroCrossings(samples) {
  let n = 0
  for (let i = 1; i < samples.length; i++) if (samples[i - 1] < 0 && samples[i] >= 0) n++
  return n
}

// Run `seconds` of silent blocks straight through wm_process, as fast as the
// wasm can go: no sources and no copies. The engine's input buffers hold
// whatever its last block left, so run one engine.process() with every
// source off first.
function runSilent(engine, seconds) {
  const blocks = Math.ceil((seconds * engine.transport.sampleRate) / BLOCK)
  for (let b = 0; b < blocks; b++) engine.wm.wm_process(BLOCK)
}

it('finds at least one web module description', () => {
  expect(modules.length).toBeGreaterThan(0)
})

// How long the free-run check below runs a module with no trigger or gate
// input: 0.25 s, or longer for a module that moves slowly on purpose. Tap
// Tempo's divide outputs first fire at 0.5 s, and Rnd + Lag's lagged output
// trails a slow walk.
const FREE_RUN_SECONDS = { 'mod1-tap-tempo': 2, 'mod1-random-lag': 2 }

// Modules whose outputs stay still until the reader acts, so the two "moves
// every output" checks below leave them out. Memoir is a recorder: it starts
// with an empty take, as the Rack module does, and plays nothing until the
// reader chooses Record and then presses Play. Its own block tests that.
const WAITS_FOR_READER = new Set(['mod1-memoir'])

describe.each(modules)('$slug wasm', (desc) => {
  let wm
  beforeAll(async () => {
    ;({ wm } = await load(desc))
  })

  it('imports nothing and exports the fixed interface', () => {
    const exports = Object.keys(wm)
    for (const name of [
      'memory',
      'wm_init',
      'wm_reset',
      'wm_set_control',
      'wm_set_setting',
      'wm_get_setting',
      'wm_input',
      'wm_output',
      'wm_process',
      'wm_light',
    ]) {
      expect(exports).toContain(name)
    }
  })

  it('gives a buffer for every jack in its JSON description', () => {
    for (const j of desc.inputs) expect(wm.wm_input(j.index), `input ${j.short}`).not.toBe(0)
    for (const j of desc.outputs) expect(wm.wm_output(j.index), `output ${j.short}`).not.toBe(0)
  })

  const expectInRange = (outs) => {
    desc.outputs.forEach((jack, j) => {
      const out = outs[j]
      const [low, high] = traceRange(jack)
      expect(
        out.every((v) => Number.isFinite(v)),
        jack.short,
      ).toBe(true)
      expect(Math.min(...out), jack.short).toBeGreaterThanOrEqual(low)
      expect(Math.max(...out), jack.short).toBeLessThanOrEqual(high)
    })
  }

  it('has no NaN at its defaults with every source off, inside its trace range', async () => {
    const { engine } = await load(desc)
    expectInRange(renderAll(engine, 0.25).outs)
  })

  const isTriggered = (j) => j.kind === 'trigger' || j.kind === 'gate'
  const hasTriggerInput = desc.inputs.some(isTriggered)

  it('starts each input with a defaultSource on a kind the bench offers for that jack', () => {
    for (const j of desc.inputs.filter((x) => 'defaultSource' in x)) {
      expect(sourceKindsFor(j.kind), `${j.short} defaultSource`).toContain(j.defaultSource)
      expect(j.defaultSource, `${j.short} defaultSource`).not.toBe('off')
      expect(initialSourceKind(j)).toBe(j.defaultSource)
    }
  })

  // Each module gets exactly one of the next two tests, unless it waits for
  // the reader (WAITS_FOR_READER). A module with no trigger or gate input
  // must make every output move as a reader first sees it: from its default
  // sources, as a new bench starts. A module with no default source runs
  // with every source off. A processor such as a quantizer needs a default
  // source, because it holds still with no input.
  if (!hasTriggerInput && !WAITS_FOR_READER.has(desc.slug)) {
    it('moves every output from its default sources', async () => {
      const { engine } = await load(desc)
      for (const j of desc.inputs) engine.setSource(j.index, initialSourceKind(j))
      const { outs } = renderAll(engine, FREE_RUN_SECONDS[desc.slug] ?? 0.25)
      expectInRange(outs)
      desc.outputs.forEach((jack, j) => expect(span(outs[j]), jack.short).toBeGreaterThan(0.1))
    })
  }

  // A sequencer or an envelope waits for a trigger. So start from the
  // module's default sources, as a new bench does, and send one manual
  // trigger to each trigger or gate input that has no default source, as a
  // reader would.
  if (hasTriggerInput && !WAITS_FOR_READER.has(desc.slug)) {
    it('moves every output from its default sources and one manual trigger on each other trigger or gate input', async () => {
      const { engine } = await load(desc)
      for (const j of desc.inputs) engine.setSource(j.index, initialSourceKind(j))
      const manual = desc.inputs.filter((j) => isTriggered(j) && initialSourceKind(j) === 'off')
      for (const j of manual) engine.setSource(j.index, 'trigger')
      // One low block first: the triggers start uninitialized, as in Rack.
      engine.process()
      for (const j of manual) engine.fire(j.index)
      const { outs } = renderAll(engine, 1.5)
      expectInRange(outs)
      desc.outputs.forEach((jack, j) => expect(span(outs[j]), jack.short).toBeGreaterThan(0.1))
    })
  }
})

describe.runIf(modules.some((m) => m.slug === 'mod2-chordal'))('mod2-chordal behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-chordal')
  const INVERSION = 1

  it('steps the inversion on each clock edge at IN1', async () => {
    const { engine } = await load(desc)
    engine.setSource(0, 'clock')
    // 120 BPM: gates start at 0, 0.5, 1 and 1.5 s. The gate at 0 s does not
    // count: like Rack's, the trigger starts uninitialized, so an input that
    // is already high on the first sample only sets its state.
    render(engine, 1.75)
    expect(engine.settings()[INVERSION]).toBe(3)
  })

  it('wraps the inversion after 7', async () => {
    const { engine } = await load(desc)
    engine.setSetting(INVERSION, 7)
    engine.setSource(0, 'trigger')
    // One low block first: the trigger starts uninitialized, as in Rack, and
    // needs to see the input low before a rise counts.
    engine.process()
    engine.fire(0)
    render(engine, 0.05)
    expect(engine.settings()[INVERSION]).toBe(0)
  })

  it('cycles the second waveform with the button and lights the LED', async () => {
    const { engine } = await load(desc)
    engine.process()
    expect(engine.lights()[0]).toBeCloseTo(1 / 3, 6)
    engine.setControl(3, 1)
    engine.setControl(3, 0)
    engine.process()
    expect(engine.settings()[0]).toBe(1)
    expect(engine.lights()[0]).toBeCloseTo(2 / 3, 6)
  })

  it('doubles the root pitch for +1 V on CV', async () => {
    // Chord "None" and mix 0 leave one sine at the root, so zero crossings
    // count its frequency.
    const measure = async (volts) => {
      const { engine } = await load(desc)
      engine.setControl(0, 0)
      engine.setControl(1, 0)
      engine.setSource(2, 'voltage', { volts })
      return risingZeroCrossings(render(engine, 1))
    }
    const f0 = await measure(0)
    const f1 = await measure(1)
    // The pitch knob default (0.4) puts the root near 130 Hz.
    expect(f0).toBeGreaterThan(120)
    expect(f0).toBeLessThan(140)
    expect(f1 / f0).toBeCloseTo(2, 1)
  })

  // Root frequency at the default pitch knob (0.4): C0 * 2^(0.4 * 4.98).
  const ROOT = 32.703 * 2 ** (0.4 * 8.3 * (33 / 55))

  async function chordal({ chord = 0, mix = 0, wave = 0, sampleRate = SR, cv = null } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(0, chord)
    engine.setControl(1, mix)
    engine.setSetting(0, wave)
    if (cv !== null) engine.setSource(2, 'voltage', { volts: cv })
    return { engine, out: render(engine, 1) }
  }

  it('adds the octave for chord "Octave" and not for chord "None"', async () => {
    const none = (await chordal({ chord: 0 })).out
    const octave = (await chordal({ chord: 8 })).out
    const ratio = (out) => powerAt(out, 2 * ROOT, SR) / powerAt(out, ROOT, SR)
    expect(ratio(none)).toBeLessThan(0.01)
    expect(ratio(octave)).toBeGreaterThan(0.5)
  })

  it('reaches about +/-5 V as a square at mix 1, and stays a sine at mix 0', async () => {
    const square = (await chordal({ mix: 1, wave: 0 })).out
    const peak = square.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
    expect(peak).toBeGreaterThan(4.9)
    expect(peak).toBeLessThan(5.3)
    // A square spends nearly all its time at full level; a sine does not.
    expect(shareAbove(square, 4.5)).toBeGreaterThan(0.9)
    expect(shareAbove((await chordal({ mix: 0 })).out, 4.5)).toBeLessThan(0.35)
  })

  it('changes the output when the wave setting changes', async () => {
    const square = (await chordal({ mix: 1, wave: 0 })).out
    const saw = (await chordal({ mix: 1, wave: 1 })).out
    expect(shareAbove(square, 4.5)).toBeGreaterThan(0.9)
    expect(shareAbove(saw, 4.5)).toBeLessThan(0.2)
  })

  it('plays the same root frequency at 44100 Hz as at 48000 Hz', async () => {
    const at44 = risingZeroCrossings((await chordal({ sampleRate: 44100 })).out)
    const at48 = risingZeroCrossings((await chordal({ sampleRate: 48000 })).out)
    expect(Math.abs(at44 - at48)).toBeLessThanOrEqual(1)
    expect(Math.abs(at48 - ROOT)).toBeLessThan(2)
  })

  it('recovers from a NaN on CV', async () => {
    const { engine } = await chordal({ cv: NaN })
    engine.setSource(2, 'voltage', { volts: 0 })
    const out = render(engine, 0.25)
    expect(out.every((v) => Number.isFinite(v))).toBe(true)
    expect(out.reduce((m, v) => Math.max(m, Math.abs(v)), 0)).toBeGreaterThan(1)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod1-butterfly'))('mod1-butterfly behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-butterfly')
  const [SIGMA, RHO, BETA, SLOW] = [0, 1, 2, 3]
  const [X, Y, Z] = [0, 1, 2]
  // The Rack module's output volts: x and y clamp to +/-5 V, z to 0..10 V.
  const RACK_RANGES = [
    [-5, 5],
    [-5, 5],
    [0, 10],
  ]

  async function butterfly({ sigma = 0.5, rho = 0.5, beta = 0.5, slow = 0, seconds = 1, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(SIGMA, sigma)
    engine.setControl(RHO, rho)
    engine.setControl(BETA, beta)
    engine.setControl(SLOW, slow)
    return { engine, ...renderAll(engine, seconds) }
  }

  it('describes three CV outputs with the Rack module ranges, and a trigger input', () => {
    expect(desc.outputs.map((j) => j.kind)).toEqual(['cv', 'cv', 'cv'])
    expect(desc.outputs.map(traceRange)).toEqual(RACK_RANGES)
    expect(desc.inputs.map((j) => j.kind)).toEqual(['trigger'])
    expect(sourceKindsFor('trigger')).toEqual(expect.arrayContaining(['clock', 'trigger']))
  })

  it('moves all three outputs at the defaults', async () => {
    const { outs } = await butterfly()
    for (const j of [X, Y, Z]) expect(span(outs[j]), `output ${j}`).toBeGreaterThan(2)
    // x and y swing both ways; z stays above 0 V.
    expect(Math.min(...outs[X])).toBeLessThan(-1)
    expect(Math.max(...outs[X])).toBeGreaterThan(1)
    expect(Math.min(...outs[Y])).toBeLessThan(-1)
    expect(Math.max(...outs[Y])).toBeGreaterThan(1)
  })

  it('stays inside the Rack module ranges with no NaN at every knob extreme', async () => {
    for (const sigma of [0, 1]) {
      for (const rho of [0, 1]) {
        for (const beta of [0, 1]) {
          for (const slow of [0, 1]) {
            const { outs } = await butterfly({ sigma, rho, beta, slow, seconds: 0.5 })
            const label = `sigma ${sigma} rho ${rho} beta ${beta} slow ${slow}`
            outs.forEach((out, j) => {
              const [low, high] = RACK_RANGES[j]
              expect(
                out.every((v) => Number.isFinite(v) && v >= low && v <= high),
                `${label}, output ${j}`,
              ).toBe(true)
            })
          }
        }
      }
    }
  })

  it('moves faster as sigma rises, because sigma also picks the step size', async () => {
    const slowFlow = (await butterfly({ sigma: 0.1 })).outs[X]
    const fastFlow = (await butterfly({ sigma: 0.9 })).outs[X]
    expect(travel(fastFlow)).toBeGreaterThan(3 * travel(slowFlow))
  })

  it('raises the Z output with rho, at the Rack module output scale', async () => {
    // The attractor circles around z = rho - 1. Skip the first second, while
    // the state leaves its seed.
    const low = await butterfly({ rho: 0, seconds: 2 })
    const high = await butterfly({ rho: 1, seconds: 2 })
    expect(mean(high.outs[Z].subarray(SR)) - mean(low.outs[Z].subarray(SR))).toBeGreaterThan(3)
    // At rho 20 (with sigma 12.5 and beta 2.5) the state settles on a fixed
    // point: z = rho - 1 = 19, so 19 / 50 * 10 V = 3.8 V; |x| = sqrt(beta *
    // (rho - 1)) = 6.89, so 6.89 / 30 * 5 V = 1.15 V.
    expect(mean(low.outs[Z].subarray(SR))).toBeCloseTo(3.8, 0)
    expect(Math.abs(mean(low.outs[X].subarray(SR)))).toBeCloseTo(1.15, 1)
  })

  it('changes the traces with beta', async () => {
    const a = (await butterfly({ beta: 0 })).outs[Z]
    const b = (await butterfly({ beta: 1 })).outs[Z]
    let diff = 0
    for (let i = 0; i < a.length; i++) diff += Math.abs(a[i] - b[i])
    expect(diff / a.length).toBeGreaterThan(0.5)
  })

  it('moves much more slowly with the slow-mode latch on', async () => {
    const normal = (await butterfly({ slow: 0 })).outs[X]
    const slowed = (await butterfly({ slow: 1 })).outs[X]
    expect(travel(slowed)).toBeLessThan(travel(normal) / 3)
  })

  it('blinks the LED at the step rate', async () => {
    const toggles = async (sigma) => {
      const { engine } = await load(desc)
      engine.setControl(SIGMA, sigma)
      let n = 0
      let last = engine.lights()[0]
      for (let b = 0; b < SR / BLOCK; b++) {
        engine.process()
        const now = engine.lights()[0]
        if (now !== last) n++
        last = now
      }
      return n
    }
    // Default sigma: step 0.005, so the LED changes about every 276 ms.
    const atDefault = await toggles(0.5)
    expect(atDefault).toBeGreaterThanOrEqual(2)
    expect(atDefault).toBeLessThanOrEqual(5)
    // Sigma 1: step 0.01, so the LED changes every 50 ms.
    expect(await toggles(1)).toBeGreaterThanOrEqual(15)
  })

  it('resets the attractor on a manual trigger at F1', async () => {
    const fresh = await butterfly({ seconds: 0.1 })
    const { engine } = await load(desc)
    engine.setSource(0, 'trigger')
    renderAll(engine, 0.5)
    engine.fire(0)
    const after = renderAll(engine, 0.1)
    // The trigger reaches the wasm on the first sample of the next block, so
    // from there the outputs repeat a fresh start sample for sample.
    expect(after.in0[0]).toBe(10)
    for (const j of [X, Y, Z]) expect(Array.from(after.outs[j]), `output ${j}`).toEqual(Array.from(fresh.outs[j]))
    // Just after the reset the state is at its seed: all outputs near 0 V.
    for (const j of [X, Y, Z]) expect(Math.abs(after.outs[j][0]), `output ${j}`).toBeLessThan(0.05)
  })

  it('resets the attractor on every clock edge at F1', async () => {
    const { engine } = await load(desc)
    engine.setSource(0, 'clock')
    const { outs, in0 } = renderAll(engine, 1.75)
    // Rising edges of the clock, after the first (which only sets the trigger
    // state, as in Rack).
    const edges = []
    for (let i = 1; i < in0.length; i++) if (in0[i - 1] < 1 && in0[i] >= 1) edges.push(i)
    expect(edges.length).toBe(3)
    // After each edge the attractor starts again from its seed, so the
    // stretches after two edges match.
    const len = SR / 4
    for (const j of [X, Y, Z]) {
      const a = Array.from(outs[j].subarray(edges[0], edges[0] + len))
      const b = Array.from(outs[j].subarray(edges[1], edges[1] + len))
      expect(b, `output ${j}`).toEqual(a)
      expect(Math.abs(a[0])).toBeLessThan(0.05)
    }
  })

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-butterfly.cpp) with the core's lorenzMapParams and step (LorenzCore.h)
  // and select3 (sc_math.h). It returns the three output volts per sample.
  // The C++ works in 32-bit floats, and the attractor is chaotic, so a 64-bit
  // copy drifts away within a fraction of a second. f() rounds each result to
  // a 32-bit float, as the C++ does.
  function rackReference({ sigma, rho, beta, slow, sampleRate, samples }) {
    const f = Math.fround
    const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x))
    const map = (v, lo, hi) => f(lo + f(clamp(v, 0, 1) * f(hi - lo)))
    const stepMode = sigma <= f(340 / 1023) ? 0 : sigma <= f(681 / 1023) ? 1 : 2
    const p = {
      sigma: map(sigma, slow ? 1 : 5, slow ? 10 : 20),
      rho: map(rho, 20, 50),
      beta: map(beta, 1, 4),
      dt: f((slow ? [0.0001, 0.0005, 0.001] : [0.001, 0.005, 0.01])[stepMode]),
    }
    const LOOP_HZ = 2000
    const simDelta = f(f(p.dt * LOOP_HZ) * f(1 / sampleRate))
    const steps = clamp(Math.ceil(f(simDelta / f(0.004))), 1, 64)
    const dt = f(simDelta / steps)
    let [x, y, z] = [f(0.1), 0, 0]
    const outs = [X, Y, Z].map(() => new Float64Array(samples))
    for (let s = 0; s < samples; s++) {
      for (let i = 0; i < steps; i++) {
        const dx = f(p.sigma * f(y - x))
        const dy = f(f(x * f(p.rho - z)) - y)
        const dz = f(f(x * y) - f(p.beta * z))
        x = f(x + f(dx * dt))
        y = f(y + f(dy * dt))
        z = f(z + f(dz * dt))
      }
      outs[X][s] = clamp((x / 30) * 5, -5, 5)
      outs[Y][s] = clamp((y / 30) * 5, -5, 5)
      outs[Z][s] = clamp((z / 50) * 10, 0, 10)
    }
    return outs
  }

  it('matches a JS copy of the Rack module within 1 mV, at 48000 and 44100 Hz, slow mode off and on', async () => {
    for (const sampleRate of [48000, 44100]) {
      for (const slow of [0, 1]) {
        const knobs = { sigma: 0.8, rho: 0.6, beta: 0.4, slow }
        const { outs } = await butterfly({ ...knobs, sampleRate, seconds: 0.25 })
        const ref = rackReference({ ...knobs, sampleRate, samples: outs[X].length })
        for (const j of [X, Y, Z]) {
          let worst = 0
          for (let s = 0; s < ref[j].length; s++) worst = Math.max(worst, Math.abs(outs[j][s] - ref[j][s]))
          expect(worst, `${sampleRate} Hz, slow ${slow}, output ${j}`).toBeLessThan(1e-3)
        }
      }
    }
  })

  it('moves at the same speed at 44100 Hz as at 48000 Hz', async () => {
    // Simulation time depends on the sample time, not on the sample count. So
    // Z first reaches 2 V at the same time in seconds at both rates.
    const firstAbove = async (sampleRate) => {
      const z = (await butterfly({ sampleRate, seconds: 0.25 })).outs[Z]
      return z.findIndex((v) => v > 2) / sampleRate
    }
    const at44 = await firstAbove(44100)
    const at48 = await firstAbove(48000)
    expect(at48).toBeGreaterThan(0.01)
    expect(Math.abs(at44 - at48) / at48).toBeLessThan(0.01)
  })
})

// A 32-bit float, as the C++ computes each step. The references below round
// each result with f(), so they follow the wasm closely.
const f = Math.fround
const TWO_PI = f(6.28318530717958647692)

// envPotDivisor (sc_math.h): the 33-point table and its log interpolation,
// shared by the EG and Dual AD cores.
const ENV_DIV = [
  1024, 875, 748, 639, 545, 466, 397, 339, 289, 246, 210, 179, 152, 129, 110, 93, 79, 67, 56, 47, 40, 33, 27, 23, 18,
  15, 12, 9, 7, 5, 4, 2, 1,
]
function envPotDivisor(pot) {
  const x = f(Math.min(1, Math.max(0, f(pot))) * 32)
  const j = Math.min(31, Math.trunc(x))
  const fr = f(x - j)
  const lo = f(Math.log(ENV_DIV[j]))
  const hi = f(Math.log(ENV_DIV[j + 1]))
  return f(Math.exp(f(lo + f(f(hi - lo) * fr))))
}

describe.runIf(modules.some((m) => m.slug === 'mod1-lfo'))('mod1-lfo behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-lfo')
  const [RATE, WAVE, LEVEL, RANGE] = [0, 1, 2, 3]
  const [F1, F2, F3] = [0, 1, 2]
  // A Wave knob value inside each of the six zones: sine, triangle, square,
  // saw, reverse saw, DC.
  const WAVE_ZONES = [0, 0.2, 0.4, 0.6, 0.8, 1]

  async function lfo({ rate = 0.5, wave = 0, level = 1, range = 0, sources = [], seconds = 1, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(RATE, rate)
    engine.setControl(WAVE, wave)
    engine.setControl(LEVEL, level)
    engine.setControl(RANGE, range)
    sources.forEach((s, i) => s && engine.setSource(i, s[0], s[1]))
    return { engine, ...renderJacks(engine, seconds) }
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-lfo.cpp) with the core's lfoSelectWave, lfoMapFreq, lfoEvalWave and
  // LfoCore::process (LfoCore.h). It reads the input samples the sources made
  // and returns the F4 volts per sample.
  function rackReference({ rate, wave, level, range, ins, sampleRate }) {
    const dt = f(1 / sampleRate)
    const freqRange = range > 0.5 ? 10 : 1
    const zones = [102, 308, 514, 720, 926].map((a) => f(a / 1023))
    const selectWave = (v) => {
      const z = zones.findIndex((edge) => v <= edge)
      return z === -1 ? 5 : z
    }
    const evalWave = (w, p) =>
      [
        () => f(Math.sin(f(TWO_PI * p))),
        () => f(1 - f(4 * Math.abs(f(p - 0.5)))),
        () => (p < 0.5 ? 1 : -1),
        () => f(f(2 * p) - 1),
        () => f(1 - f(2 * p)),
        () => 1,
      ][w]()
    const n = ins[0].length
    const out = new Float64Array(n)
    let phase = 0
    for (let s = 0; s < n; s++) {
      const rate01 = rackClamp(f(f(rate) + f(ins[F1][s] / 5)), 0, 1)
      const waveNorm = rackClamp(f(f(wave) + f(ins[F2][s] / 5)), 0, 1)
      const levelNorm = rackClamp(f(f(level) + f(ins[F3][s] / 5)), 0, 1)
      const freq = f(f(f(f(f(rate01 * 1023) * f(0.0015)) * freqRange) + f(0.01)) * f(1000 / 1024))
      phase = f(phase + f(freq * dt))
      if (phase >= 1) phase = f(phase - 1)
      out[s] = f(f(evalWave(selectWave(waveNorm), phase) * levelNorm) * 5)
    }
    return out
  }

  it('describes one +/-5 V CV output, three CV inputs, and a range latch that starts at 1x', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['F4', 'cv', [-5, 5]]])
    expect(desc.inputs.map((j) => [j.short, j.kind])).toEqual([
      ['F1', 'cv'],
      ['F2', 'cv'],
      ['F3', 'cv'],
    ])
    // The latch's first name is its off state: the Rack module's 1x range.
    const latch = desc.controls[RANGE]
    expect(latch.type).toBe('latch')
    expect(latch.default).toBe(0)
    expect(controlText(latch, 0)).toMatch(/^1x/)
    expect(controlText(latch, 1)).toMatch(/^10x/)
    // A CV jack can take an LFO or a fixed voltage from the bench.
    expect(sourceKindsFor('cv')).toEqual(expect.arrayContaining(['lfo', 'voltage']))
    expect(defaultMonitor(desc.outputs)).toBe(0)
  })

  it('matches a JS copy of the Rack module within 1 mV, at 48000 and 44100 Hz', async () => {
    const cases = [
      ...WAVE_ZONES.map((wave, i) => ({ rate: 0.9, wave, level: 0.8, range: i % 2 })),
      // CV on every jack: an LFO sweeps the wave through every zone, and
      // fixed voltages move the rate and the level.
      {
        rate: 0.2,
        wave: 0,
        level: 0.6,
        range: 1,
        sources: [
          ['voltage', { volts: 1.5 }],
          ['lfo', { rate: 3, level: 5, shape: 1 }],
          ['voltage', { volts: -1 }],
        ],
      },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { outs, ins } = await lfo({ ...c, sampleRate, seconds: 1 })
        const ref = rackReference({ ...c, ins, sampleRate })
        expect(worstDiff(outs[0], ref), `${sampleRate} Hz, ${JSON.stringify(c)}`).toBeLessThan(1e-3)
      }
    }
  })

  it('sets the frequency with Rate, and runs ten times faster at 10x', async () => {
    // Rate 1: 1.508 Hz at 1x and 14.99 Hz at 10x (LfoCore.h). The LFO starts
    // at phase 0, so a sine crosses zero going up once per cycle.
    const at1x = risingZeroCrossings((await lfo({ rate: 1, seconds: 10 })).outs[0])
    const at10x = risingZeroCrossings((await lfo({ rate: 1, range: 1, seconds: 10 })).outs[0])
    expect(Math.abs(at1x - 15)).toBeLessThanOrEqual(1)
    expect(Math.abs(at10x - 150)).toBeLessThanOrEqual(1)
    // Rate 0: about 0.01 Hz, so in one second the sine rises only a little.
    const slow = (await lfo({ rate: 0, seconds: 1 })).outs[0]
    expect(Math.max(...slow)).toBeLessThan(0.4)
    expect(Math.max(...slow)).toBeGreaterThan(0.2)
  })

  it('plays the same frequency at 44100 Hz as at 48000 Hz', async () => {
    const at44 = risingZeroCrossings((await lfo({ rate: 1, range: 1, seconds: 4, sampleRate: 44100 })).outs[0])
    const at48 = risingZeroCrossings((await lfo({ rate: 1, range: 1, seconds: 4, sampleRate: 48000 })).outs[0])
    expect(Math.abs(at44 - at48)).toBeLessThanOrEqual(1)
  })

  it('gives six different waveforms across the Wave knob, the last a steady 5 V', async () => {
    const shapes = []
    for (const wave of WAVE_ZONES) shapes.push((await lfo({ rate: 1, range: 1, wave, seconds: 0.5 })).outs[0])
    for (let a = 0; a < shapes.length; a++) {
      for (let b = a + 1; b < shapes.length; b++) {
        expect(worstDiff(shapes[a], shapes[b]), `zones ${a} and ${b}`).toBeGreaterThan(1)
      }
    }
    // Square: only +5 V and -5 V. DC: always +5 V.
    expect(shapes[2].every((v) => Math.abs(Math.abs(v) - 5) < 1e-6)).toBe(true)
    expect(shapes[5].every((v) => v === 5)).toBe(true)
  })

  it('scales the output with Level', async () => {
    const peak = (out) => out.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
    expect(peak((await lfo({ wave: 1, level: 0.5, rate: 1, range: 1 })).outs[0])).toBeCloseTo(2.5, 2)
    expect(peak((await lfo({ wave: 1, level: 0, rate: 1, range: 1 })).outs[0])).toBe(0)
  })

  it('adds the CV jacks to the knobs, 5 V for the whole range', async () => {
    const peak = (out) => out.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
    // F1: rate 0 + 5 V runs as fast as rate 1.
    const f1 = (await lfo({ rate: 0, range: 1, seconds: 2, sources: [['voltage', { volts: 5 }]] })).outs[0]
    expect(Math.abs(risingZeroCrossings(f1) - 30)).toBeLessThanOrEqual(1)
    // F2: wave 0 + 5 V selects DC.
    const f2 = (await lfo({ wave: 0, sources: [null, ['voltage', { volts: 5 }]] })).outs[0]
    expect(f2.every((v) => v === 5)).toBe(true)
    // F3: level 0 + 2.5 V gives half level; level 1 - 5 V gives silence.
    const half = (
      await lfo({ wave: 1, level: 0, rate: 1, range: 1, sources: [null, null, ['voltage', { volts: 2.5 }]] })
    ).outs[0]
    expect(peak(half)).toBeCloseTo(2.5, 2)
    const none = (await lfo({ wave: 1, level: 1, sources: [null, null, ['voltage', { volts: -5 }]] })).outs[0]
    expect(peak(none)).toBe(0)
  })

  it('stays inside +/-5 V with no NaN at every extreme', async () => {
    for (const rate of [0, 1]) {
      for (const level of [0, 1]) {
        for (const range of [0, 1]) {
          for (const volts of [-5, 10]) {
            for (const wave of WAVE_ZONES) {
              const sources = [0, 1, 2].map(() => ['voltage', { volts }])
              const out = (await lfo({ rate, wave, level, range, sources, seconds: 0.25 })).outs[0]
              expect(
                out.every((v) => Number.isFinite(v) && v >= -5 && v <= 5),
                JSON.stringify({ rate, wave, level, range, volts }),
              ).toBe(true)
            }
          }
        }
      }
    }
  })

  it('lights the LED with the output level: dark at -5 V, full at +5 V', async () => {
    const { engine } = await lfo({ wave: 0.4, rate: 1, seconds: 0.01 })
    for (let b = 0; b < 200; b++) {
      const v = engine.process()[0].buf[BLOCK - 1]
      expect(engine.lights()[0]).toBeCloseTo((v / 5 + 1) / 2, 6)
    }
    // Wave 1 is DC at full level: the LED is full on.
    engine.setControl(WAVE, 1)
    engine.process()
    expect(engine.lights()[0]).toBe(1)
  })

  it('recovers from a NaN on a CV jack', async () => {
    const { engine } = await lfo({ rate: 1, range: 1, sources: [['voltage', { volts: NaN }]], seconds: 0.1 })
    engine.setSource(F1, 'voltage', { volts: 0 })
    const out = render(engine, 0.5)
    expect(out.every((v) => Number.isFinite(v))).toBe(true)
    expect(span(out)).toBeGreaterThan(5)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod1-euclidean'))('mod1-euclidean behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-euclidean')
  const [HITS, PROB, LENGTH, RESET] = [0, 1, 2, 3]
  const [F1, F2, F3] = [0, 1, 2]
  // 600 BPM: one clock edge every 0.1 s. The edge at 0 s does not count: the
  // trigger starts uninitialized, as in Rack.
  const BPM = 600

  async function euclidean({
    hits = 0.5,
    prob = 1,
    length = 0,
    sources = [],
    bpm = BPM,
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setBpm(bpm)
    engine.setControl(HITS, hits)
    engine.setControl(PROB, prob)
    engine.setControl(LENGTH, length)
    engine.setSource(F2, 'clock')
    sources.forEach((s, i) => s && engine.setSource(i, s[0], s[1]))
    return { engine, ...renderJacks(engine, seconds) }
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-euclidean.cpp) with the core's euclidean, euclideanMapParams and
  // EuclideanCore::step (EuclideanCore.h) and Rack's dsp::PulseGenerator. It
  // returns the F4 volts per sample. Rack draws a random number for the
  // probability gate, and the web module uses its own generator, so the copy
  // covers only probability 1 (every hit fires) and 0 (none fires); a later
  // test checks the rate at probability 0.5.
  function rackReference({ hits, prob, length, ins, sampleRate }) {
    const dt = f(1 / sampleRate)
    const isHit = (s, k, n) => {
      if (k <= 0) return false
      if (k >= n) return true
      const r = (s * k) % n
      return r === 0 || r + k > n
    }
    const resetTrigger = rackSchmitt()
    const clockTrigger = rackSchmitt()
    let step = 0
    let remaining = 0
    const out = new Float64Array(ins[0].length)
    for (let s = 0; s < out.length; s++) {
      if (resetTrigger(ins[F1][s])) step = 0
      const clockRose = clockTrigger(ins[F2][s])
      const hits01 = rackClamp(f(f(hits) + f(ins[F3][s] / 5)), 0, 1)
      const len = f(length) > 0.5 ? 16 : 8
      const k = Math.min(len, Math.trunc(f(hits01 * len)))
      if (clockRose) {
        if (step >= len) step = 0
        const fire = isHit(step, k, len) && prob === 1
        step = (step + 1) % len
        if (fire && f(0.01) > remaining) remaining = f(0.01)
      }
      let high = false
      if (remaining > 0) {
        remaining = f(remaining - dt)
        high = true
      }
      out[s] = high ? 10 : 0
    }
    return out
  }

  // Gates fired in the output.
  const gates = (out) => risingEdges(out).length

  it('describes a 0..10 V gate output, trigger inputs for reset and clock, and a CV input for hits', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['F4', 'gate', [0, 10]]])
    expect(desc.inputs.map((j) => [j.short, j.kind])).toEqual([
      ['F1', 'trigger'],
      ['F2', 'trigger'],
      ['F3', 'cv'],
    ])
    expect(sourceKindsFor('trigger')).toEqual(expect.arrayContaining(['clock', 'trigger']))
    // A new bench starts F2 on the clock, so the module plays at once.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['off', 'clock', 'off'])
    expect(desc.controls[RESET].type).toBe('button')
    // The latch's first name is its off state: 8 steps.
    const latch = desc.controls[LENGTH]
    expect(latch.type).toBe('latch')
    expect(latch.default).toBe(0)
    expect(controlText(latch, 0)).toBe('8 steps')
    expect(controlText(latch, 1)).toBe('16 steps')
  })

  it('stays silent with every source off', async () => {
    const { engine } = await load(desc)
    expect(render(engine, 1).every((v) => v === 0)).toBe(true)
  })

  it('matches a JS copy of the Rack module sample for sample at probability 0 and 1, at 48000 and 44100 Hz', async () => {
    const cases = [
      { hits: 0.45, prob: 1, length: 0 },
      { hits: 0.45, prob: 1, length: 1 },
      { hits: 0.3, prob: 0, length: 1 },
      // An LFO on F3 moves the hit count, and a 2 Hz square LFO on F1 resets
      // the pattern every 0.5 s.
      {
        hits: 0.2,
        prob: 1,
        length: 1,
        sources: [['lfo', { rate: 2, level: 5, shape: 3 }], null, ['lfo', { rate: 0.7, level: 2.5 }]],
      },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { outs, ins } = await euclidean({ ...c, sampleRate, seconds: 4 })
        const ref = rackReference({ ...c, ins, sampleRate })
        expect(worstDiff(outs[0], ref), `${sampleRate} Hz, ${JSON.stringify(c)}`).toBe(0)
        if (c.prob === 1) expect(gates(outs[0])).toBeGreaterThan(5)
      }
    }
  })

  it('fires the Euclidean number of hits in 16 clocks for each Hits and Step length', async () => {
    // 1.65 s holds 16 counted clock edges. Hits 0.45 gives 3 of 8 steps (twice
    // over 16 clocks) or 7 of 16 steps: the core truncates hits * length.
    const count = async (hits, length) => gates((await euclidean({ hits, length, seconds: 1.65 })).outs[0])
    expect(await count(0, 0)).toBe(0)
    expect(await count(0.45, 0)).toBe(6)
    expect(await count(0.45, 1)).toBe(7)
    expect(await count(1, 1)).toBe(16)
  })

  it('fires each gate as 10 V for 10 ms, at 48000 and 44100 Hz', async () => {
    for (const sampleRate of [48000, 44100]) {
      const out = (await euclidean({ hits: 1, sampleRate, seconds: 0.35 })).outs[0]
      expect(out.every((v) => v === 0 || v === 10)).toBe(true)
      const [start] = risingEdges(out)
      let len = 0
      while (out[start + len] === 10) len++
      expect(len, `${sampleRate} Hz`).toBeGreaterThanOrEqual(Math.floor(0.01 * sampleRate))
      expect(len, `${sampleRate} Hz`).toBeLessThanOrEqual(Math.ceil(0.01 * sampleRate) + 1)
    }
  })

  // Hits 0.45 on 8 steps is the pattern x.x..x.. : step 0 fires and step 1
  // does not. After the first counted clock the sequencer is on step 1, so the
  // next clock fires only if a reset sent it back to step 0.
  async function secondClockFires(resetWith) {
    const { engine } = await euclidean({ hits: 0.45, seconds: 0.15, sources: [['trigger']] })
    resetWith(engine)
    const after = render(engine, 0.1)
    return gates(after) === 1
  }

  it('goes back to step 0 with the Reset step button', async () => {
    expect(await secondClockFires(() => {})).toBe(false)
    expect(
      await secondClockFires((engine) => {
        engine.setControl(RESET, 1)
        engine.setControl(RESET, 0)
        engine.process()
      }),
    ).toBe(true)
  })

  it('goes back to step 0 on a trigger at F1', async () => {
    expect(
      await secondClockFires((engine) => {
        engine.fire(F1)
        engine.process()
      }),
    ).toBe(true)
  })

  it('adds the F3 CV to Hits, 5 V for the whole range', async () => {
    const plus = await euclidean({ hits: 0, seconds: 1.65, sources: [null, null, ['voltage', { volts: 5 }]] })
    expect(gates(plus.outs[0])).toBe(16)
    const minus = await euclidean({ hits: 1, seconds: 1.65, sources: [null, null, ['voltage', { volts: -5 }]] })
    expect(gates(minus.outs[0])).toBe(0)
  })

  it('fires about half the hits at probability 0.5, none at 0', async () => {
    // 2400 BPM: 40 clock edges a second, so 10 s gives 400 clocks, all hits.
    const half = gates((await euclidean({ hits: 1, prob: 0.5, bpm: 2400, seconds: 10 })).outs[0])
    expect(half).toBeGreaterThan(160)
    expect(half).toBeLessThan(240)
    expect(gates((await euclidean({ hits: 1, prob: 0, seconds: 2 })).outs[0])).toBe(0)
  })

  it('lights the LED while the gate is high', async () => {
    const { engine } = await euclidean({ hits: 1, seconds: 0.05 })
    let lit = 0
    for (let b = 0; b < 200; b++) {
      const out = engine.process()[0].buf
      expect(engine.lights()[0]).toBe(out[BLOCK - 1] === 10 ? 1 : 0)
      lit += engine.lights()[0]
    }
    expect(lit).toBeGreaterThan(0)
  })

  it('recovers from a NaN on F3', async () => {
    const { engine } = await euclidean({ hits: 0, sources: [null, null, ['voltage', { volts: NaN }]], seconds: 0.5 })
    engine.setSource(F3, 'voltage', { volts: 5 })
    const out = render(engine, 1)
    expect(out.every((v) => v === 0 || v === 10)).toBe(true)
    expect(gates(out)).toBe(10)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod1-eg'))('mod1-eg behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-eg')
  const [ATTACK, RELEASE, LEVEL, TRIG] = [0, 1, 2, 3]
  const F1 = 0
  // Output positions in the JSON list. The envelope comes first, so the bench
  // monitors it by default.
  const [ENV, INV, EOC] = [0, 1, 2]

  async function eg({ attack = 0.5, release = 0.5, level = 1, sources = [], seconds = 1, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(ATTACK, attack)
    engine.setControl(RELEASE, release)
    engine.setControl(LEVEL, level)
    sources.forEach((s, i) => s && engine.setSource(i, s[0], s[1]))
    return { engine, ...renderJacks(engine, seconds) }
  }

  // Start the envelope with the panel button, then run `seconds`.
  async function pressed(opts, seconds = 3) {
    const { engine } = await eg({ ...opts, seconds: 0.01 })
    engine.setControl(TRIG, 1)
    engine.setControl(TRIG, 0)
    return renderJacks(engine, seconds).outs
  }

  // Attack or release time in seconds for a time knob: 1 / rate.
  const segmentSeconds = (pot) => 1024 / (25 * envPotDivisor(pot))

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-eg.cpp) with the core's egMapParams and EgCore (EgCore.h) and
  // envPotDivisor (sc_math.h). It returns the F4, F3 and F2 volts per sample,
  // in the JSON order.
  function rackReference({ attack, release, level, ins, sampleRate }) {
    const dt = f(1 / sampleRate)
    const rate = (pot) => f(f(25 * Math.min(1024, Math.max(1, envPotDivisor(pot)))) / 1024)
    const p = { attackRate: rate(attack), releaseRate: rate(release), level: f(level) }
    const instantAttackRate = f(f(25 * 1021) / 1024)
    const curve = (phase) => f(Math.exp(f(-3 * phase)))
    const trig = rackSchmitt()
    let state = 0
    let phase = 0
    let lastEnvNorm = 0
    let envelope = 0
    let eoc = false
    let eocTimer = 0
    const n = ins[F1].length
    const outs = [new Float64Array(n), new Float64Array(n), new Float64Array(n)]
    for (let s = 0; s < n; s++) {
      if (trig(ins[F1][s])) {
        lastEnvNorm = state === 2 ? curve(phase) : 0
        state = 1
        phase = 0
      }
      if (state === 1) {
        if (p.attackRate >= instantAttackRate) {
          state = 2
          phase = 0
        } else {
          envelope = f(f(1 - f(curve(phase) * f(1 - lastEnvNorm))) * p.level)
          phase = f(phase + f(p.attackRate * dt))
          if (phase >= 1) {
            state = 2
            phase = 0
          }
        }
      }
      if (state === 2) {
        envelope = f(curve(phase) * p.level)
        phase = f(phase + f(p.releaseRate * dt))
        if (phase >= 1) {
          state = 0
          phase = 0
          envelope = 0
          eoc = true
          eocTimer = f(0.01)
        }
      }
      if (state === 0) envelope = 0
      if (eoc) {
        eocTimer = f(eocTimer - dt)
        if (eocTimer <= 0) {
          eoc = false
          eocTimer = 0
        }
      }
      outs[ENV][s] = f(envelope * 10)
      outs[INV][s] = f(f(1 - envelope) * 10)
      outs[EOC][s] = eoc ? 10 : 0
    }
    return outs
  }

  it('describes the envelope, the inverted envelope and the end-of-cycle gate, all 0..10 V', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([
      ['F4', 'cv', [0, 10]],
      ['F3', 'cv', [0, 10]],
      ['F2', 'gate', [0, 10]],
    ])
    expect(desc.inputs.map((j) => [j.short, j.kind])).toEqual([['F1', 'trigger']])
    // F1 starts Off: the panel's Manual trigger button starts the envelope.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['off'])
    expect(desc.controls[TRIG].type).toBe('button')
    // The bench monitors the envelope first.
    expect(defaultMonitor(desc.outputs)).toBe(desc.outputs[ENV].index)
  })

  it('rests at 0 V, with the inverted output at 10 V, until a trigger comes', async () => {
    const { outs } = await eg({ seconds: 1 })
    expect(outs[ENV].every((v) => v === 0)).toBe(true)
    expect(outs[INV].every((v) => v === 10)).toBe(true)
    expect(outs[EOC].every((v) => v === 0)).toBe(true)
  })

  it('matches a JS copy of the Rack module within 1 mV, at 48000 and 44100 Hz', async () => {
    const cases = [
      // A clock retriggers in the middle of the release.
      { attack: 0.3, release: 0.4, level: 0.8, sources: [['clock', { width: 20 }]] },
      // Attack 0 is an instant attack (EgCore.h).
      { attack: 0, release: 0.2, level: 1, sources: [['clock']] },
      // Knob values between table points, and a slow LFO on F1 as the trigger.
      { attack: 0.53, release: 0.61, level: 0.5, sources: [['lfo', { rate: 0.4, level: 5, shape: 3 }]] },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { outs, ins } = await eg({ ...c, sampleRate, seconds: 5 })
        const ref = rackReference({ ...c, ins, sampleRate })
        for (const j of [ENV, INV, EOC]) {
          expect(worstDiff(outs[j], ref[j]), `${sampleRate} Hz, output ${j}, ${JSON.stringify(c)}`).toBeLessThan(1e-3)
        }
        expect(span(outs[ENV])).toBeGreaterThan(4)
      }
    }
  })

  it('starts on the Manual trigger button and on a trigger at F1', async () => {
    const byButton = await pressed({}, 0.3)
    expect(Math.max(...byButton[ENV])).toBeGreaterThan(5)
    const { engine } = await eg({ sources: [['trigger']], seconds: 0.01 })
    engine.fire(F1)
    const byJack = renderJacks(engine, 0.3).outs
    expect(Math.max(...byJack[ENV])).toBeGreaterThan(5)
  })

  it('takes the attack and release times from the knobs', async () => {
    for (const [attack, release] of [
      [0.25, 0.5],
      [0.5, 0.25],
      [0.4, 0.4],
    ]) {
      const outs = await pressed({ attack, release }, 3)
      // The attack ends at the peak; the end-of-cycle gate opens when the
      // release ends.
      const peakAt = outs[ENV].indexOf(outs[ENV].reduce((m, v) => Math.max(m, v), 0)) / SR
      const eocAt = risingEdges(outs[EOC])[0] / SR
      expect(peakAt / segmentSeconds(attack), `attack ${attack}`).toBeCloseTo(1, 1)
      expect((eocAt - peakAt) / segmentSeconds(release), `release ${release}`).toBeCloseTo(1, 1)
    }
    // The firmware's range: about 40 ms at the left of the knob.
    expect(segmentSeconds(0)).toBeCloseTo(0.04, 3)
  })

  it('takes the same time at 44100 Hz as at 48000 Hz', async () => {
    const eocAt = async (sampleRate) => {
      const { engine } = await eg({ sampleRate, seconds: 0.01 })
      engine.setControl(TRIG, 1)
      engine.setControl(TRIG, 0)
      return risingEdges(renderJacks(engine, 2).outs[EOC])[0] / sampleRate
    }
    expect(Math.abs((await eocAt(44100)) - (await eocAt(48000)))).toBeLessThan(0.001)
  })

  it('scales the peak with Output level and mirrors it on the inverted output', async () => {
    for (const level of [1, 0.5, 0]) {
      const outs = await pressed({ attack: 0.3, release: 0.3, level }, 1)
      expect(Math.max(...outs[ENV]), `level ${level}`).toBeCloseTo(10 * level, 1)
      for (let s = 0; s < outs[ENV].length; s++) expect(outs[INV][s]).toBeCloseTo(10 - outs[ENV][s], 5)
    }
  })

  it('opens the end-of-cycle gate for 10 ms at 10 V', async () => {
    const outs = await pressed({ attack: 0.2, release: 0.2 }, 1)
    expect(outs[EOC].every((v) => v === 0 || v === 10)).toBe(true)
    const [start] = risingEdges(outs[EOC])
    let len = 0
    while (outs[EOC][start + len] === 10) len++
    expect(len).toBeGreaterThanOrEqual(0.01 * SR - 1)
    expect(len).toBeLessThanOrEqual(0.01 * SR + 1)
    // The envelope is at 0 V when the gate opens.
    expect(outs[ENV][start]).toBe(0)
  })

  it('restarts from the present level on a trigger in the release, not from 0 V', async () => {
    const { engine } = await eg({ attack: 0.2, release: 0.7, sources: [['trigger']], seconds: 0.01 })
    engine.fire(F1)
    const first = renderJacks(engine, 0.5).outs[ENV]
    engine.fire(F1)
    const second = renderJacks(engine, 0.1).outs[ENV]
    const before = first[first.length - 1]
    expect(before).toBeGreaterThan(3)
    // One block of 128 samples passes before the trigger reaches the wasm.
    expect(Math.min(...second)).toBeGreaterThan(before - 0.2)
    expect(Math.max(...second)).toBeGreaterThan(before)
  })

  it('lights the LED with the envelope', async () => {
    const { engine } = await eg({ seconds: 0.01 })
    engine.setControl(TRIG, 1)
    engine.setControl(TRIG, 0)
    let brightest = 0
    for (let b = 0; b < 400; b++) {
      const v = engine.process()[ENV].buf[BLOCK - 1]
      expect(engine.lights()[0]).toBeCloseTo(v / 10, 6)
      brightest = Math.max(brightest, engine.lights()[0])
    }
    expect(brightest).toBeGreaterThan(0.9)
  })

  it('stays inside 0..10 V with no NaN at every knob extreme', async () => {
    for (const attack of [0, 1]) {
      for (const release of [0, 1]) {
        for (const level of [0, 1]) {
          const { outs } = await eg({ attack, release, level, sources: [['clock', { width: 1 }]], seconds: 1.5 })
          outs.forEach((out, j) =>
            expect(
              out.every((v) => Number.isFinite(v) && v >= 0 && v <= 10),
              `attack ${attack} release ${release} level ${level}, output ${j}`,
            ).toBe(true),
          )
        }
      }
    }
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-vco'))('mod2-vco behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-vco')
  const [WAVE, TUNE, POT3, OCT] = [0, 1, 2, 3]
  const [IN1, CV] = [0, 2]
  // Setting 0 is the IN1 mode: 0 sync, 1 gate.
  const [IN1_MODE, SYNC, GATE] = [0, 0, 1]
  // A Wave knob value inside each of the six zones: sine, triangle, square,
  // saw, FM 4x, FM 2x.
  const WAVE_ZONES = [0, 0.1, 0.4, 0.6, 0.8, 1]
  const PLAIN_WAVES = WAVE_ZONES.slice(0, 4)
  const FM_WAVES = WAVE_ZONES.slice(4)
  // POT3's pitch span in octaves, kVcoPot3SpanOct in VcoCore.h.
  const SPAN_OCT = f(f(8.3) * f(33 / 55))

  // Set the knobs and the CV source, run one block, press the octave button
  // `octave` times, then run `seconds`. Each press takes two blocks: one with
  // the button down and one with it up, because the web module reads the
  // button once per block and counts only a change from up to down. The
  // first block lets the button trigger see the button up: like Rack's, it
  // starts uninitialized. The returned jacks include all these blocks.
  async function vco({
    wave = 0,
    tune = 0.5,
    pot3 = desc.controls[POT3].default,
    octave = 0,
    cv = null,
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(WAVE, wave)
    engine.setControl(TUNE, tune)
    engine.setControl(POT3, pot3)
    if (cv) engine.setSource(CV, cv[0], cv[1])
    const cvJack = desc.inputs.findIndex((j) => j.index === CV)
    const out = [...engine.process()[0].buf]
    const ins = [...engine.inputs[cvJack].buf]
    for (let i = 0; i < octave; i++) {
      engine.setControl(OCT, 1)
      engine.setControl(OCT, 0)
      for (let b = 0; b < 2; b++) {
        out.push(...engine.process()[0].buf)
        ins.push(...engine.inputs[cvJack].buf)
      }
    }
    const run = renderJacks(engine, seconds)
    return {
      engine,
      out: Float32Array.from([...out, ...run.outs[0]]),
      cvIn: Float32Array.from([...ins, ...run.ins[cvJack]]),
    }
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod2-vco.cpp) with the core's vcoWaveSelect, vcoPot3, polyBLEP and
  // VcoCore::process (VcoCore.h). It returns the audio volts per sample. Press
  // number i of the octave button lands at the start of block 2i - 1, as in
  // vco() above.
  function rackReference({ wave, tune, pot3, octave, cvIn, sampleRate }) {
    const dt = f(1 / sampleRate)
    const zones = [32, 248, 514, 720, 926].map((a) => f(a / 1023))
    const z = zones.findIndex((edge) => f(wave) < edge)
    const waveIndex = z === -1 ? 5 : z
    // vcoPot3(): FM depth in the FM waves, pitch offset in the others.
    const p = f(pot3) > 0 ? (f(pot3) < 1 ? f(pot3) : 1) : 0
    const fmAmount = waveIndex >= 4 ? f(p * 4) : 0
    const pitchOct = waveIndex >= 4 ? 0 : f(f(p - 1) * SPAN_OCT)
    const baseFreq = f(320 + f(90 * f(tune)))
    const polyBLEP = (t, d) => {
      if (t < d) {
        const x = f(t / d)
        return f(f(f(x + x) - f(x * x)) - 1)
      }
      if (t > f(1 - d)) {
        const x = f(f(t - 1) / d)
        return f(f(f(f(x * x) + x) + x) + 1)
      }
      return 0
    }
    const out = new Float64Array(cvIn.length)
    let phase = 0
    let lp = 0
    for (let s = 0; s < out.length; s++) {
      const octShift = Math.min(octave, Math.floor((Math.floor(s / BLOCK) + 1) / 2)) % 4
      const freq = rackClamp(f(baseFreq * f(2 ** f(f(octShift + pitchOct) + cvIn[s]))), 1, 20000)
      const t = phase
      const dp = f(freq * dt)
      let x
      if (waveIndex === 0) x = f(Math.sin(f(TWO_PI * t)))
      else if (waveIndex === 1) x = f(1 - f(4 * Math.abs(f(t - 0.5))))
      else if (waveIndex === 2) {
        x = t < 0.5 ? 1 : -1
        x = f(x + polyBLEP(t, dp))
        x = f(x - polyBLEP(f(f(t + 0.5) % 1), dp))
      } else if (waveIndex === 3) x = f(f(f(2 * t) - 1) - polyBLEP(t, dp))
      else {
        const mult = waveIndex === 4 ? 4 : 2
        const mod = f(Math.sin(f(f(TWO_PI * t) * mult)))
        x = f(Math.sin(f(f(TWO_PI * t) + f(fmAmount * mod))))
      }
      lp = f(lp + f(f(x - lp) * f(0.18)))
      phase = f(phase + dp)
      phase = f(phase - Math.floor(phase))
      out[s] = f(lp * 5)
    }
    return out
  }

  it('describes one +/-5 V audio output, a gate input at IN1 that starts Off, and a 1 V/oct input, and leaves out the unused IN2', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['OUT', 'audio', [-5, 5]]])
    expect(desc.inputs.map((j) => [j.index, j.short, j.kind])).toEqual([
      [IN1, 'IN1', 'gate'],
      [CV, 'CV', 'voct'],
    ])
    // IN1 Off keeps the output as it was before IN1 had a function.
    expect(initialSourceKind(desc.inputs[0])).toBe('off')
    expect(sourceKindsFor('voct')).toEqual(expect.arrayContaining(['sequence', 'voltage']))
    expect(desc.controls[OCT].type).toBe('button')
    // An audio output plays directly, so the monitor starts off.
    expect(defaultMonitor(desc.outputs)).toBe(null)
  })

  it('matches a JS copy of the Rack module within 1 mV, at 48000 and 44100 Hz', async () => {
    const cases = [
      ...WAVE_ZONES.map((wave, i) => ({ wave, tune: 0.3, pot3: 0.7, octave: i % 4 })),
      // A note sequence and an LFO on CV.
      { wave: 0.6, tune: 0.8, pot3: 0.5, octave: 1, cv: ['sequence', { notes: '0 7 12 3', octave: -1 }] },
      { wave: 0.4, tune: 0.1, pot3: 0.9, octave: 0, cv: ['lfo', { rate: 5, level: 0.5 }] },
      { wave: 0.8, tune: 0.5, pot3: 0.2, octave: 2, cv: ['lfo', { rate: 3, level: 0.5 }] },
      // Four presses wrap the octave back to 0.
      { wave: 1, tune: 1, pot3: 1, octave: 4 },
      // POT3 at both ends of the plain-wave pitch range.
      { wave: 0.1, tune: 0.5, pot3: 0, octave: 3 },
      { wave: 0.6, tune: 0.5, pot3: 1, octave: 0 },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { out, cvIn } = await vco({ ...c, sampleRate, seconds: 0.5 })
        const ref = rackReference({ ...c, cvIn, sampleRate })
        expect(worstDiff(out, ref), `${sampleRate} Hz, ${JSON.stringify(c)}`).toBeLessThan(1e-3)
        expect(span(out)).toBeGreaterThan(4)
      }
    }
  })

  it('plays a sine near 365 Hz at the defaults, from 320 to 410 Hz across Coarse tune', async () => {
    const hz = async (opts) => risingZeroCrossings((await vco({ ...opts, seconds: 1 })).out)
    expect(Math.abs((await hz({})) - 365)).toBeLessThanOrEqual(2)
    expect(Math.abs((await hz({ tune: 0 })) - 320)).toBeLessThanOrEqual(2)
    expect(Math.abs((await hz({ tune: 1 })) - 410)).toBeLessThanOrEqual(2)
  })

  it('doubles the pitch for +1 V on CV, and plays the same pitch at 44100 Hz as at 48000 Hz', async () => {
    const hz = async (opts) => risingZeroCrossings((await vco({ ...opts, seconds: 1 })).out)
    const f0 = await hz({ cv: ['voltage', { volts: 0 }] })
    const f1 = await hz({ cv: ['voltage', { volts: 1 }] })
    expect(f1 / f0).toBeCloseTo(2, 1)
    expect(Math.abs((await hz({ sampleRate: 44100 })) - (await hz({ sampleRate: 48000 })))).toBeLessThanOrEqual(1)
  })

  it('steps the octave 0, +1, +2, +3 and back to 0 with the button, and shows it on the LED', async () => {
    const { engine } = await vco({ seconds: 0.01 })
    const pitch = () => risingZeroCrossings(render(engine, 1))
    const base = pitch()
    expect(engine.lights()[0]).toBe(0)
    for (const [shift, light] of [
      [1, 1 / 3],
      [2, 2 / 3],
      [3, 1],
      [0, 0],
    ]) {
      engine.setControl(OCT, 1)
      engine.setControl(OCT, 0)
      engine.process()
      expect(engine.lights()[0]).toBeCloseTo(light, 6)
      expect(pitch() / base, `shift ${shift}`).toBeCloseTo(2 ** shift, 1)
    }
  })

  it('gives six different waveforms across the Wave knob', async () => {
    const shapes = []
    for (const wave of WAVE_ZONES) shapes.push((await vco({ wave, seconds: 0.1 })).out)
    for (let a = 0; a < shapes.length; a++) {
      for (let b = a + 1; b < shapes.length; b++) {
        expect(worstDiff(shapes[a], shapes[b]), `zones ${a} and ${b}`).toBeGreaterThan(0.5)
      }
    }
  })

  it('defaults POT3 to fully clockwise, the no-offset end', () => {
    expect(desc.controls[POT3].default).toBe(1)
  })

  it('changes the pitch and not the timbre with POT3 in each plain wave', async () => {
    const hz = async (opts) => risingZeroCrossings((await vco({ ...opts, seconds: 1 })).out)
    for (const wave of PLAIN_WAVES) {
      // Half way down is about 2.49 octaves below the clockwise end.
      const top = await hz({ wave, pot3: 1 })
      const half = await hz({ wave, pot3: 0.5 })
      expect(Math.abs(top - 365), `wave ${wave}`).toBeLessThanOrEqual(2)
      expect(half / top, `wave ${wave}`).toBeCloseTo(2 ** (-SPAN_OCT / 2), 2)
      // The same pitch from POT3 half way and from POT3 at the top with
      // CV making up the difference gives the same samples: POT3 moved only
      // the pitch.
      const a = (await vco({ wave, pot3: 0.5, cv: ['voltage', { volts: SPAN_OCT / 2 }], seconds: 0.1 })).out
      const b = (await vco({ wave, pot3: 1, cv: ['voltage', { volts: 0 }], seconds: 0.1 })).out
      expect(worstDiff(a, b), `wave ${wave}`).toBeLessThan(1e-4)
    }
  })

  it('changes the FM depth and not the pitch with POT3 in each FM wave', async () => {
    // Tune for 375 Hz, a period of exactly 128 samples at 48 kHz.
    const tune = 55 / 90
    const P = 128
    for (const wave of FM_WAVES) {
      const outs = []
      for (const pot3 of [0, 0.5, 1]) {
        const { out } = await vco({ wave, tune, pot3, seconds: 0.25 })
        // Each output repeats every 128 samples: the pitch stays at 375 Hz.
        const steady = out.subarray(4 * P)
        expect(
          worstDiff(steady.subarray(P), steady.subarray(0, steady.length - P)),
          `wave ${wave} pot3 ${pot3}`,
        ).toBeLessThan(0.01)
        outs.push(steady)
      }
      // At pot3 0 there is no FM: the same samples as the sine wave at the
      // same tune.
      const sine = (await vco({ wave: 0, tune, pot3: 1, seconds: 0.25 })).out.subarray(4 * P)
      expect(worstDiff(outs[0], sine), `wave ${wave}`).toBeLessThan(1e-5)
      // The shape changes with the depth.
      expect(worstDiff(outs[0], outs[2]), `wave ${wave}`).toBeGreaterThan(1)
      expect(worstDiff(outs[1], outs[2]), `wave ${wave}`).toBeGreaterThan(0.5)
    }
  })

  it('follows a wave change with POT3 at rest, and comes back to the same sound', async () => {
    const { engine } = await vco({ wave: 0.8, pot3: 0.5, seconds: 0.1 })
    const before = render(engine, 0.25)
    engine.setControl(WAVE, 0.6)
    const saw = render(engine, 1)
    // In the saw POT3 half way is a pitch about 2.49 octaves down.
    expect(risingZeroCrossings(saw) / 365).toBeCloseTo(2 ** (-SPAN_OCT / 2), 2)
    engine.setControl(WAVE, 0.8)
    const after = render(engine, 0.25)
    for (const out of [before, saw, after]) expect(out.every((v) => Number.isFinite(v))).toBe(true)
    expect(Math.abs(risingZeroCrossings(after) - risingZeroCrossings(before))).toBeLessThanOrEqual(1)
  })

  it('stays inside +/-5 V with no NaN at every wave and at both ends of the pitch range', async () => {
    for (const sampleRate of [44100, 48000]) {
      for (const wave of WAVE_ZONES) {
        for (const [octave, volts] of [
          [3, 10],
          [0, -10],
        ]) {
          for (const pot3 of [0, 1]) {
            const { out } = await vco({ wave, pot3, octave, cv: ['voltage', { volts }], sampleRate, seconds: 0.25 })
            expect(
              out.every((v) => Number.isFinite(v) && v >= -5 && v <= 5),
              JSON.stringify({ sampleRate, wave, octave, volts, pot3 }),
            ).toBe(true)
          }
        }
      }
    }
  })

  it('reads a NaN on POT3 as 0 in every wave, and plays on when POT3 is normal again', async () => {
    for (const wave of WAVE_ZONES) {
      const { engine } = await vco({ wave, seconds: 0.01 })
      // The bench passes a NaN through to wm_set_control.
      engine.setControl(POT3, NaN)
      const during = render(engine, 0.1)
      engine.setControl(POT3, 1)
      const after = render(engine, 0.25)
      expect(
        during.every((v) => Number.isFinite(v)),
        `wave ${wave}`,
      ).toBe(true)
      expect(
        after.every((v) => Number.isFinite(v)),
        `wave ${wave}`,
      ).toBe(true)
      expect(span(after), `wave ${wave}`).toBeGreaterThan(4)
    }
  })

  it('recovers from a NaN on CV', async () => {
    const { engine } = await vco({ cv: ['voltage', { volts: NaN }], seconds: 0.1 })
    engine.setSource(CV, 'voltage', { volts: 0 })
    const out = render(engine, 0.25)
    expect(out.every((v) => Number.isFinite(v))).toBe(true)
    expect(span(out)).toBeGreaterThan(4)
  })
  // Set the wave, the IN1 mode and the IN1 source, then run `seconds`.
  // Returns the audio output and the IN1 voltage, sample for sample.
  async function vcoIn1({ wave = 0, mode = SYNC, in1 = null, seconds = 2.2 } = {}) {
    const { engine } = await load(desc)
    engine.setControl(WAVE, wave)
    engine.setSetting(IN1_MODE, mode)
    if (in1) engine.setSource(IN1, in1[0], in1[1])
    const { outs, ins } = renderJacks(engine, seconds)
    return { engine, out: outs[0], in1: ins[desc.inputs.findIndex((j) => j.index === IN1)] }
  }

  // Sample indices where a signal falls through `level`.
  function fallingEdges(xs, level = 1) {
    const edges = []
    for (let i = 1; i < xs.length; i++) if (xs[i - 1] >= level && xs[i] < level) edges.push(i)
    return edges
  }

  // The largest step from one sample to the next.
  function biggestStep(xs) {
    let worst = 0
    for (let i = 1; i < xs.length; i++) worst = Math.max(worst, Math.abs(xs[i] - xs[i - 1]))
    return worst
  }

  // The low-pass filter in the core forgets its state after about 100
  // samples (0.82 ** 100 is about 2e-9), and the gate ramp lasts 3 ms (144
  // samples at 48 kHz). Windows that start this many samples after an edge
  // are clear of both.
  const SETTLE = 200
  const settled = (xs, start, len = 2000) => xs.subarray(start + SETTLE, start + SETTLE + len)

  it('has an IN1 mode setting that defaults to Sync, reads back, and stays 0 or 1', async () => {
    expect(desc.settings).toEqual([{ index: IN1_MODE, name: 'IN1 mode', default: SYNC, choices: ['Sync', 'Gate'] }])
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([SYNC])
    engine.setSetting(IN1_MODE, GATE)
    expect(engine.settings()).toEqual([GATE])
    engine.setSetting(IN1_MODE, 7)
    expect(engine.settings()).toEqual([GATE])
    engine.setSetting(IN1_MODE, -2)
    expect(engine.settings()).toEqual([SYNC])
  })

  it('puts the IN1 mode back to Sync on a reset, as the Rack module does', async () => {
    const { engine } = await load(desc)
    engine.setSetting(IN1_MODE, GATE)
    engine.wm.wm_reset()
    expect(engine.settings()).toEqual([SYNC])
  })

  it('restarts the wave on each rising edge at IN1 in sync mode, in all six waves', async () => {
    for (const wave of WAVE_ZONES) {
      const synced = await vcoIn1({ wave, in1: ['clock', {}] })
      const free = await vcoIn1({ wave })
      // The clock is high from the first sample, so the first rising edge
      // comes one beat (24000 samples) later.
      const edges = risingEdges(synced.in1)
      expect(edges.length, `wave ${wave}`).toBeGreaterThanOrEqual(3)
      // The clock period is not a whole number of wave periods, so the
      // free-running wave is at a different point after each edge.
      expect(worstDiff(settled(free.out, edges[0]), settled(free.out, edges[1])), `wave ${wave}`).toBeGreaterThan(0.5)
      // The synced wave starts at the same point after each edge.
      for (let k = 1; k < edges.length; k++) {
        expect(
          worstDiff(settled(synced.out, edges[0]), settled(synced.out, edges[k])),
          `wave ${wave}, edge ${k}`,
        ).toBeLessThan(1e-4)
      }
    }
  })

  it('plays the same samples as with IN1 Off when IN1 holds a high voltage, in either mode', async () => {
    const free = (await vcoIn1({ seconds: 0.5 })).out
    expect(span(free)).toBeGreaterThan(4)
    for (const mode of [SYNC, GATE]) {
      const held = (await vcoIn1({ mode, in1: ['voltage', { volts: 5 }], seconds: 0.5 })).out
      expect(worstDiff(held, free), `mode ${mode}`).toBe(0)
    }
  })

  it('is silent in gate mode while IN1 is Off or low', async () => {
    for (const in1 of [null, ['voltage', { volts: 0 }]]) {
      const { out } = await vcoIn1({ mode: GATE, in1, seconds: 0.5 })
      expect(
        out.subarray(SETTLE).every((v) => Math.abs(v) < 1e-6),
        JSON.stringify(in1),
      ).toBe(true)
    }
  })

  it('follows a gate at IN1 in gate mode, with a ramp and no click at each edge', async () => {
    const gated = await vcoIn1({ mode: GATE, in1: ['clock', {}] })
    const free = (await vcoIn1()).out
    const rises = risingEdges(gated.in1)
    const falls = fallingEdges(gated.in1)
    expect(rises.length).toBeGreaterThanOrEqual(3)
    expect(falls.length).toBeGreaterThanOrEqual(3)
    // Silent after each falling edge, once the ramp is done.
    for (const e of falls)
      expect(
        settled(gated.out, e).every((v) => Math.abs(v) < 1e-6),
        `fall at ${e}`,
      ).toBe(true)
    // After each rising edge, the same samples as with IN1 Off: the gate
    // lets the wave through and does not restart it.
    for (const e of rises) expect(worstDiff(settled(gated.out, e), settled(free, e)), `rise at ${e}`).toBeLessThan(1e-6)
    // A hard gate would jump by the wave's size at an edge. The test can see
    // that only if the wave is far from 0 at one of the edges.
    expect(Math.max(...[...rises, ...falls].map((e) => Math.abs(free[e])))).toBeGreaterThan(1)
    // With the ramp, no step is larger than the sine's own biggest step plus
    // one ramp step (5 V over 3 ms).
    const rampStep = 5 / (0.003 * SR)
    expect(biggestStep(gated.out)).toBeLessThan(biggestStep(free) + rampStep + 1e-3)
  })
})

// ---- MOD2 drums -------------------------------------------------------------
//
// Each drum voice reads its knobs and CV only at the moment of a strike, and
// each strike has a fixed length. Their references below copy the Rack
// module's process() and the core sample for sample, in 32-bit floats.

const PI_F = f(3.14159265358979323846)

// Run `seconds` and return every output jack and every input jack, as
// renderJacks does, and the lights after each block.
function renderBlocks(engine, seconds) {
  const blocks = Math.ceil((seconds * engine.transport.sampleRate) / BLOCK)
  const outs = engine.outputs.map(() => new Float32Array(blocks * BLOCK))
  const ins = engine.inputs.map(() => new Float32Array(blocks * BLOCK))
  const lights = []
  for (let b = 0; b < blocks; b++) {
    const jacks = engine.process()
    jacks.forEach(({ buf }, j) => outs[j].set(buf, b * BLOCK))
    engine.inputs.forEach(({ buf }, j) => ins[j].set(buf, b * BLOCK))
    lights.push(engine.lights())
  }
  return { outs, ins, lights }
}

// The largest difference between the lights after each block and a
// reference light per sample, read at the last sample of each block.
function worstLightDiff(lights, refPerSample, j = 0) {
  let worst = 0
  lights.forEach((l, b) => (worst = Math.max(worst, Math.abs(l[j] - refPerSample[(b + 1) * BLOCK - 1]))))
  return worst
}

// sc::raisedCosine (sc_math.h).
const raisedCosine = (mu) => f(f(1 - f(Math.cos(f(mu * PI_F)))) * 0.5)

// sc::clampf (sc_math.h).
const scClamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x)

// Rack 2.6.4's engine::Light::setBrightnessSmooth(), lambda 30, the same as
// wm::SmoothLight. Returns the next light value.
const smoothLight = (value, target, dt) => (target < value ? f(value + f(f(f(target - value) * 30) * dt)) : target)

// sc::xorshift32 and sc::noise1f (sc_dsp.h), on a state object.
function noise1f(rng) {
  let s = rng.state
  s = (s ^ (s << 13)) >>> 0
  s = (s ^ (s >>> 17)) >>> 0
  s = (s ^ (s << 5)) >>> 0
  rng.state = s
  return f(f((s >>> 8) * f(2 / 16777216)) - 1)
}

// sc::Biquad band-pass (sc_dsp.h).
function biquad() {
  let [b0, b2, a1, a2, x1, x2, y1, y2] = [0, 0, 0, 0, 0, 0, 0, 0]
  return {
    setBandpass(fc, q, fs) {
      const w0 = f(f(TWO_PI * fc) / fs)
      const sw = f(Math.sin(w0))
      const cw = f(Math.cos(w0))
      const alpha = f(sw / f(2 * q))
      const ia0 = f(1 / f(1 + alpha))
      b0 = f(f(q * alpha) * ia0)
      b2 = f(f(-q * alpha) * ia0)
      a1 = f(f(-2 * cw) * ia0)
      a2 = f(f(1 - alpha) * ia0)
    },
    reset() {
      x1 = x2 = y1 = y2 = 0
    },
    process(x0) {
      // b1 is 0, and b1 * x1 adds 0 in float too.
      const y0 = f(f(f(f(b0 * x0) + f(b2 * x2)) - f(a1 * y1)) - f(a2 * y2))
      x2 = x1
      x1 = x0
      y2 = y1
      y1 = y0
      return y0
    },
  }
}

// Rack 2.6.4's dsp::SchmittTrigger with thresholds 0.1 and 1, with its
// isHigh() state readable.
function rackSchmittState() {
  const t = { state: 'unset' }
  t.process = (x) => {
    if (t.state === 'low' && x >= 1) {
      t.state = 'high'
      return true
    }
    if (t.state === 'high' && x <= 0.1) t.state = 'low'
    else if (t.state === 'unset' && x >= 1) t.state = 'high'
    else if (t.state === 'unset' && x <= 0.1) t.state = 'low'
    return false
  }
  return t
}

// Sample index of each strike start: the first sample of each run of
// non-zero output after a run of exact zeros. Works only when strikes end
// before the next one starts.
function strikeStarts(out) {
  const starts = []
  for (let i = 0; i < out.length; i++) if (out[i] !== 0 && (i === 0 || out[i - 1] === 0)) starts.push(i)
  return starts
}

// The last sample index that is not exactly 0, or -1.
const lastSound = (out) => out.findLastIndex((v) => v !== 0)

// Sum of squares: the energy of a signal.
const energy = (xs) => xs.reduce((a, v) => a + v * v, 0)

// Press and release a button: it reaches the wasm for one block.
function pressButton(engine, index) {
  engine.setControl(index, 1)
  engine.setControl(index, 0)
}

describe.runIf(modules.some((m) => m.slug === 'mod2-claves'))('mod2-claves behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-claves')
  const [DECAY, WAVE, PITCH, TRIG] = [0, 1, 2, 3]
  const IN1 = 0
  const CV = 2
  // kClavesStrikeDuration (ClavesCore.h): 8192 samples at the MOD2 audio rate.
  const DUR = f(f(8192 * 4096) / 150000000)

  async function claves({
    decay = 0.3,
    wave = 0.8,
    pitch = 0.7,
    trig = ['clock'],
    cv = null,
    bpm = 120,
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setBpm(bpm)
    engine.setControl(DECAY, decay)
    engine.setControl(WAVE, wave)
    engine.setControl(PITCH, pitch)
    if (trig) engine.setSource(IN1, trig[0], trig[1])
    if (cv) engine.setSource(CV, cv[0], cv[1])
    const r = renderBlocks(engine, seconds)
    return { engine, out: r.outs[0], trigIn: r.ins[0], cvIn: r.ins[1], lights: r.lights }
  }

  // A plain JS copy of the Rack module's process() and strike() (rack-plugins/
  // src/mod2-claves.cpp) with ClavesCore::strike and process and sineTriMorph
  // (ClavesCore.h). It returns the audio volts and the LED per sample.
  function rackReference({ decay, wave, pitch, trigIn, cvIn, sampleRate }) {
    const dt = f(1 / sampleRate)
    const trigger = rackSchmitt()
    let [playing, strikePhase, oscPhase, decayRate, morph, freq, light] = [false, 0, 0, 5, 0, 200, 0]
    const out = new Float64Array(trigIn.length)
    const light01 = new Float64Array(trigIn.length)
    for (let s = 0; s < out.length; s++) {
      if (trigger(trigIn[s])) {
        decayRate = f(1 + f(9 * f(decay)))
        morph = f(wave)
        const level = f(f(f(pitch) * 5) + cvIn[s])
        freq = rackClamp(f(50 * f(2 ** level)), 1, 1500)
        strikePhase = 0
        oscPhase = 0
        playing = true
      }
      let audio = 0
      let env = 0
      if (playing) {
        env = f(Math.exp(f(-decayRate * strikePhase)))
        const sn = f(Math.sin(f(oscPhase * TWO_PI)))
        const tri = f(f(2 / PI_F) * f(Math.asin(scClamp(sn, -1, 1))))
        let y = f(f(f(sn * f(1 - morph)) + f(tri * morph)) * env)
        if (strikePhase >= f(0.95)) {
          const fade = f(1 - raisedCosine(f(f(strikePhase - f(0.95)) / f(1 - f(0.95)))))
          y = f(y * fade)
          env = f(env * fade)
        }
        audio = y
        oscPhase = f(oscPhase + f(freq * dt))
        oscPhase = f(oscPhase - Math.floor(oscPhase))
        strikePhase = f(strikePhase + f(dt / DUR))
        if (strikePhase >= 1) {
          playing = false
          audio = 0
          env = 0
        }
      }
      out[s] = f(audio * 5)
      light = smoothLight(light, env, dt)
      light01[s] = light
    }
    return { out, light: light01 }
  }

  it('describes one +/-5 V audio output, a trigger input that starts on the clock, a 1 V/oct input, and leaves out the unused IN2', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['OUT', 'audio', [-5, 5]]])
    expect(desc.inputs.map((j) => [j.index, j.short, j.kind])).toEqual([
      [IN1, 'IN1', 'trigger'],
      [CV, 'CV', 'voct'],
    ])
    expect(desc.inputs.map(initialSourceKind)).toEqual(['clock', 'off'])
    expect(desc.controls[TRIG].type).toBe('button')
    expect(defaultMonitor(desc.outputs)).toBe(null)
  })

  it('stays silent with every source off', async () => {
    const { out } = await claves({ trig: null })
    expect(out.every((v) => v === 0)).toBe(true)
  })

  it('matches a JS copy of the Rack module within 1 mV, and its LED within 0.001, at 48000 and 44100 Hz', async () => {
    const cases = [
      {},
      { decay: 0, wave: 0, pitch: 0.2 },
      { decay: 1, wave: 1, pitch: 1 },
      // 600 BPM strikes every 0.1 s, inside the 0.224 s strike: each strike
      // restarts the last one.
      { decay: 0.5, wave: 0.4, pitch: 0.5, bpm: 600 },
      // A note sequence and an LFO on CV move the pitch of each strike.
      { pitch: 0.4, bpm: 300, cv: ['sequence', { notes: '0 7 12 3' }] },
      { pitch: 0.6, bpm: 480, cv: ['lfo', { rate: 0.7, level: 2 }] },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const knobs = { decay: 0.3, wave: 0.8, pitch: 0.7, ...c }
        const r = await claves({ ...knobs, sampleRate, seconds: 1.5 })
        const ref = rackReference({ ...knobs, trigIn: r.trigIn, cvIn: r.cvIn, sampleRate })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        expect(worstDiff(r.out, ref.out), label).toBeLessThan(1e-3)
        expect(worstLightDiff(r.lights, ref.light), label).toBeLessThan(1e-3)
        expect(span(r.out), label).toBeGreaterThan(2)
      }
    }
  })

  it('strikes on the Manual trigger button, at the first sample of the next block', async () => {
    const { engine } = await claves({ trig: null, seconds: 0.01 })
    pressButton(engine, TRIG)
    const out = render(engine, 0.3)
    // The strike starts at oscillator phase 0, so sin(0) = 0 on its first
    // sample and the sound shows from the second sample.
    expect(out[0]).toBe(0)
    expect(out[1]).not.toBe(0)
    expect(span(out)).toBeGreaterThan(4)
  })

  it('fires at 1 V on IN1, not at 0.9 V, and needs the input to fall to 0.1 V before the next strike', async () => {
    const { engine } = await claves({ trig: ['voltage', { volts: 0 }], seconds: 0.01 })
    const strikesAt = (volts) => {
      engine.setSource(IN1, 'voltage', { volts })
      return strikeStarts(render(engine, 0.3)).length
    }
    expect(strikesAt(0.9)).toBe(0)
    expect(strikesAt(1)).toBe(1)
    expect(strikesAt(0.5)).toBe(0)
    expect(strikesAt(1)).toBe(0)
    expect(strikesAt(0.1)).toBe(0)
    expect(strikesAt(1)).toBe(1)
  })

  it('lasts 0.224 s at 48000 and 44100 Hz, then is exactly silent, and the LED fades out', async () => {
    for (const sampleRate of [48000, 44100]) {
      const { engine } = await claves({ trig: ['trigger'], decay: 0, seconds: 0.01, sampleRate })
      engine.fire(IN1)
      const r = renderBlocks(engine, 1)
      const [start] = strikeStarts(r.outs[0])
      const length = (lastSound(r.outs[0]) - start + 1) / sampleRate
      // The first sample of a strike is sin(0) = 0, so allow a few samples.
      expect(Math.abs(length - DUR), `${sampleRate} Hz`).toBeLessThan(3 / sampleRate)
      // The LED was lit and falls with Rack's smoothing, 1/30 s.
      expect(Math.max(...r.lights.map((l) => l[0]))).toBeGreaterThan(0.9)
      expect(r.lights.at(-1)[0]).toBeLessThan(1e-6)
    }
  })

  it('sets the pitch with the Pitch knob, 1 V/oct, and adds the CV', async () => {
    // Waveform 0 is a sine, and decay 0 keeps it loud, so zero crossings count
    // its frequency. One strike holds 0.224 s.
    const crossings = async (pitch, volts) => {
      const r = await claves({ trig: ['trigger'], decay: 0, wave: 0, pitch, cv: ['voltage', { volts }], seconds: 0.01 })
      r.engine.fire(IN1)
      return risingZeroCrossings(render(r.engine, 0.3)) / DUR
    }
    // Pitch 0.4: 50 * 2^2 = 200 Hz.
    const f200 = await crossings(0.4, 0)
    expect(Math.abs(f200 - 200)).toBeLessThan(10)
    expect((await crossings(0.6, 0)) / f200).toBeCloseTo(2, 1)
    expect((await crossings(0.4, 1)) / f200).toBeCloseTo(2, 1)
    // The pitch stops at 1500 Hz.
    expect(Math.abs((await crossings(1, 5)) - 1500)).toBeLessThan(30)
  })

  it('moves from sine to triangle with the Waveform knob', async () => {
    // A triangle has a third harmonic; a sine has none. Pitch 0.4 is 200 Hz.
    const third = async (wave) => {
      const r = await claves({ trig: ['trigger'], decay: 0, wave, pitch: 0.4, seconds: 0.01 })
      r.engine.fire(IN1)
      const out = render(r.engine, 0.2)
      return powerAt(out, 600, SR) / powerAt(out, 200, SR)
    }
    expect(await third(0)).toBeLessThan(1e-4)
    expect(await third(1)).toBeGreaterThan(0.005)
  })

  it('decays faster as the Decay knob rises', async () => {
    const tail = async (decay) => {
      const r = await claves({ trig: ['trigger'], decay, seconds: 0.01 })
      r.engine.fire(IN1)
      const out = render(r.engine, 0.3)
      return energy(out.subarray(0.1 * SR, 0.2 * SR)) / energy(out.subarray(0, 0.02 * SR))
    }
    expect(await tail(0)).toBeGreaterThan(10 * (await tail(1)))
  })

  it('stays inside +/-5 V with no NaN at every knob extreme and CV extreme', async () => {
    for (const decay of [0, 1]) {
      for (const wave of [0, 1]) {
        for (const pitch of [0, 1]) {
          for (const volts of [-5, 10]) {
            const { out } = await claves({ decay, wave, pitch, bpm: 600, cv: ['voltage', { volts }], seconds: 0.5 })
            const label = JSON.stringify({ decay, wave, pitch, volts })
            expect(
              out.every((v) => Number.isFinite(v) && v >= -5 && v <= 5),
              label,
            ).toBe(true)
            // At pitch 0 and -5 V the sine runs at 1.6 Hz, so a strike holds
            // only part of one cycle.
            expect(span(out), label).toBeGreaterThan(0.1)
          }
        }
      }
    }
  })

  it('plays a NaN on CV at the top pitch, as Rack clamp() does, and recovers', async () => {
    const r = await claves({ trig: ['trigger'], decay: 0, wave: 0, cv: ['voltage', { volts: NaN }], seconds: 0.01 })
    r.engine.fire(IN1)
    const during = render(r.engine, 0.3)
    expect(during.every((v) => Number.isFinite(v))).toBe(true)
    expect(Math.abs(risingZeroCrossings(during) / DUR - 1500)).toBeLessThan(30)
    r.engine.setSource(CV, 'voltage', { volts: 0 })
    r.engine.fire(IN1)
    const after = render(r.engine, 0.3)
    expect(after.every((v) => Number.isFinite(v))).toBe(true)
    expect(span(after)).toBeGreaterThan(4)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-clap'))('mod2-clap behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-clap')
  const [DECAY, TONE, FREQ, TRIG] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  // ClapCore's constants (ClapCore.h), in 32-bit floats.
  const AUDIO_FS = f(150000000 / 4096)
  const BURST = f(0.004)
  const INTERVAL = f(0.015)
  const TAIL_START = f(2 * INTERVAL)
  const FADE_IN = f(70 / AUDIO_FS)
  const FADE_OUT = f(40 / AUDIO_FS)
  const TOTAL = f(22000 / AUDIO_FS)

  async function clap({
    decay = 0.5,
    tone = 0.5,
    freq = 0.18,
    trig = ['clock'],
    accent = null,
    cv = null,
    bpm = 120,
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setBpm(bpm)
    engine.setControl(DECAY, decay)
    engine.setControl(TONE, tone)
    engine.setControl(FREQ, freq)
    if (trig) engine.setSource(IN1, trig[0], trig[1])
    if (accent) engine.setSource(IN2, accent[0], accent[1])
    if (cv) engine.setSource(CV, cv[0], cv[1])
    const r = renderBlocks(engine, seconds)
    return { engine, out: r.outs[0], ins: r.ins, lights: r.lights }
  }

  // A plain JS copy of the Rack module's process() and strike() (rack-plugins/
  // src/mod2-clap.cpp) with ClapCore::strike and process (ClapCore.h),
  // sc::Biquad and sc::noise1f (sc_dsp.h). The core's noise is a fixed-seed
  // xorshift32 that runs only while a clap plays, so the copy makes the same
  // noise. It returns the audio volts and the LED per sample.
  function rackReference({ decay, tone, freq, ins, sampleRate }) {
    const dt = f(1 / sampleRate)
    const trigger = rackSchmitt()
    const bpf = biquad()
    const rng = { state: 0x1337dead }
    let [playing, t, tailEnv, expK, vol, light] = [false, 0, 0, 0, 1, 0]
    const out = new Float64Array(ins[0].length)
    const light01 = new Float64Array(out.length)
    for (let s = 0; s < out.length; s++) {
      if (trigger(ins[IN1][s])) {
        const decayMs = f(20 + f(180 * f(decay)))
        const q = f(0.5 + f(3.5 * f(tone)))
        const fc = rackClamp(f(50 + f(7950 * f(f(freq) + f(ins[CV][s] / 5)))), 50, 8000)
        vol = ins[IN2][s] > 1 ? 0.5 : 1
        bpf.reset()
        bpf.setBandpass(fc, q, sampleRate)
        expK = f(Math.exp(f(-1 / f(f(decayMs / 1000) * sampleRate))))
        tailEnv = 1
        t = 0
        playing = true
      }
      let audio = 0
      let env = 0
      if (playing) {
        let curEnv = 0
        if (t < TAIL_START) {
          for (let b = 0; b < 2; b++) {
            const ts = f(b * INTERVAL)
            if (t >= ts && t < f(ts + BURST)) {
              curEnv = 1
              break
            }
          }
        } else {
          curEnv = f(tailEnv * tailEnv)
          tailEnv = f(tailEnv * expK)
        }
        if (t < FADE_IN) curEnv = f(curEnv * f(t / FADE_IN))
        const filtered = bpf.process(f(noise1f(rng) * curEnv))
        let o = scClamp(f(f(filtered * 3.5) * f(0.8)), -1, 1)
        if (t > f(TOTAL - FADE_OUT)) {
          const fo = scClamp(f(f(TOTAL - t) / FADE_OUT), 0, 1)
          o = f(o * fo)
          curEnv = f(curEnv * fo)
        }
        audio = o
        env = curEnv
        t = f(t + dt)
        if (t >= TOTAL) playing = false
      }
      out[s] = f(f(audio * vol) * 5)
      light = smoothLight(light, env, dt)
      light01[s] = light
    }
    return { out, light: light01 }
  }

  it('describes one +/-5 V audio output, a trigger input that starts on the clock, an accent gate and a CV input', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['OUT', 'audio', [-5, 5]]])
    expect(desc.inputs.map((j) => [j.index, j.short, j.kind])).toEqual([
      [IN1, 'IN1', 'trigger'],
      [IN2, 'IN2', 'gate'],
      [CV, 'CV', 'cv'],
    ])
    expect(desc.inputs.map(initialSourceKind)).toEqual(['clock', 'off', 'off'])
    expect(desc.controls[TRIG].type).toBe('button')
    // The page has no display offset, so no knob claims a unit.
    expect(desc.controls.filter((c) => 'unit' in c || 'displayScale' in c)).toEqual([])
  })

  it('stays silent with every source off', async () => {
    const { out } = await clap({ trig: null })
    expect(out.every((v) => v === 0)).toBe(true)
  })

  it('matches a JS copy of the Rack module within 1 mV, and its LED within 0.001, at 48000 and 44100 Hz', async () => {
    const cases = [
      {},
      { decay: 0, tone: 0, freq: 0 },
      { decay: 1, tone: 1, freq: 1 },
      // 300 BPM claps every 0.2 s, inside the 0.6 s clap: each one restarts
      // the last.
      { decay: 0.7, tone: 0.3, freq: 0.4, bpm: 300 },
      // An LFO on CV moves the band-pass, and a slow square LFO on IN2
      // accents some claps.
      {
        freq: 0.1,
        bpm: 240,
        cv: ['lfo', { rate: 0.5, level: 2.5 }],
        accent: ['lfo', { rate: 0.3, level: 5, shape: 3 }],
      },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const knobs = { decay: 0.5, tone: 0.5, freq: 0.18, ...c }
        const r = await clap({ ...knobs, sampleRate, seconds: 2 })
        const ref = rackReference({ ...knobs, ins: r.ins, sampleRate })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        expect(worstDiff(r.out, ref.out), label).toBeLessThan(1e-3)
        expect(worstLightDiff(r.lights, ref.light), label).toBeLessThan(1e-3)
        expect(span(r.out), label).toBeGreaterThan(1)
      }
    }
  })

  it('claps on the Manual trigger button, at the first sample of the next block', async () => {
    const { engine } = await clap({ trig: null, seconds: 0.01 })
    pressButton(engine, TRIG)
    const out = render(engine, 0.7)
    // The fade-in starts at 0, so the first sample is 0 and the second is not.
    expect(out[0]).toBe(0)
    expect(out[1]).not.toBe(0)
    expect(span(out)).toBeGreaterThan(2)
  })

  it('fires at 1 V on IN1, not at 0.9 V, and needs the input to fall to 0.1 V before the next clap', async () => {
    const { engine } = await clap({ trig: ['voltage', { volts: 0 }], seconds: 0.01 })
    const clapsAt = (volts) => {
      engine.setSource(IN1, 'voltage', { volts })
      return strikeStarts(render(engine, 0.7)).length
    }
    expect(clapsAt(0.9)).toBe(0)
    expect(clapsAt(1)).toBe(1)
    expect(clapsAt(0.5)).toBe(0)
    expect(clapsAt(1)).toBe(0)
    expect(clapsAt(0.1)).toBe(0)
    expect(clapsAt(1)).toBe(1)
  })

  it('plays two 4 ms bursts 15 ms apart, then the tail, and is exactly silent after 0.6 s', async () => {
    for (const sampleRate of [48000, 44100]) {
      const { engine } = await clap({ trig: ['trigger'], seconds: 0.01, sampleRate })
      engine.fire(IN1)
      const r = renderBlocks(engine, 1)
      const out = r.outs[0]
      const ms = (x) => Math.round((x * sampleRate) / 1000)
      // Between the bursts (5..14 ms) the band-pass rings down; it never
      // stops, so compare energy.
      const burst = energy(out.subarray(0, ms(4)))
      expect(energy(out.subarray(ms(8), ms(14))), `${sampleRate} Hz`).toBeLessThan(burst / 10)
      expect(energy(out.subarray(ms(15), ms(19))), `${sampleRate} Hz`).toBeGreaterThan(burst / 4)
      expect(energy(out.subarray(ms(30), ms(40))), `${sampleRate} Hz`).toBeGreaterThan(burst / 4)
      // The core adds dt to a 32-bit time each sample, and the rounding ends
      // the clap a few samples early (5 at 48000 Hz); the reference above
      // does the same sum and matches.
      const length = (lastSound(out) + 1) / sampleRate
      expect(Math.abs(length - TOTAL), `${sampleRate} Hz`).toBeLessThan(10 / sampleRate)
      expect(Math.max(...r.lights.map((l) => l[0]))).toBeGreaterThan(0.9)
      expect(r.lights.at(-1)[0]).toBeLessThan(1e-6)
    }
  })

  it('claps exactly 6 dB softer, sample for sample, when IN2 is above 1 V at the strike', async () => {
    const plain = (await clap({ seconds: 1.5 })).out
    const accented = (await clap({ accent: ['voltage', { volts: 5 }], seconds: 1.5 })).out
    expect(span(plain)).toBeGreaterThan(2)
    expect(accented.every((v, i) => v === plain[i] * 0.5)).toBe(true)
    // 1 V is not above 1 V.
    const at1 = (await clap({ accent: ['voltage', { volts: 1 }], seconds: 1.5 })).out
    expect(worstDiff(at1, plain)).toBe(0)
  })

  it('adds the CV to the Freq knob, 5 V for the whole range', async () => {
    // Knob 0 plus 5 V and knob 1 both reach the 8 kHz top: the same clap.
    const top = (await clap({ freq: 1, seconds: 1.5 })).out
    const byCv = (await clap({ freq: 0, cv: ['voltage', { volts: 5 }], seconds: 1.5 })).out
    expect(worstDiff(byCv, top)).toBe(0)
    // Knob 0 alone is 50 Hz: a darker clap, with fewer zero crossings.
    const low = (await clap({ freq: 0, seconds: 1.5 })).out
    expect(risingZeroCrossings(top)).toBeGreaterThan(10 * risingZeroCrossings(low))
  })

  it('puts Q (panel legend Width) in the top hole and Decay in the middle hole, as the panel shows', async () => {
    const at = (y) => desc.controls.find((c) => c.y === y).index
    expect([at(21.7), at(40.06), at(58.42)]).toEqual([TONE, DECAY, FREQ])
    // The LED follows the envelope, which only the decay shapes. So the top
    // knob changes the sound and leaves the envelope as it is; the middle
    // knob changes the envelope.
    const run = async (index, value) => {
      const { engine } = await load(desc)
      engine.setControl(index, value)
      engine.setSource(IN1, 'clock')
      return renderBlocks(engine, 1.2)
    }
    const [topLow, topHigh] = [await run(at(21.7), 0), await run(at(21.7), 1)]
    expect(worstDiff(topLow.outs[0], topHigh.outs[0])).toBeGreaterThan(0.5)
    expect(topLow.lights.map((l) => l[0])).toEqual(topHigh.lights.map((l) => l[0]))
    const [midLow, midHigh] = [await run(at(40.06), 0), await run(at(40.06), 1)]
    expect(
      worstDiff(
        midLow.lights.map((l) => l[0]),
        midHigh.lights.map((l) => l[0]),
      ),
    ).toBeGreaterThan(0.1)
  })

  it('makes the tail longer with Decay, and changes the clap with Tone', async () => {
    const tail = async (decay) => {
      const { engine } = await clap({ decay, trig: ['trigger'], seconds: 0.01 })
      engine.fire(IN1)
      const out = render(engine, 0.7)
      return energy(out.subarray(0.15 * SR, 0.5 * SR))
    }
    expect(await tail(1)).toBeGreaterThan(100 * (await tail(0)))
    const narrow = (await clap({ tone: 1, seconds: 1.5 })).out
    const wide = (await clap({ tone: 0, seconds: 1.5 })).out
    expect(worstDiff(narrow, wide)).toBeGreaterThan(0.5)
  })

  it('stays inside +/-5 V with no NaN at every knob extreme and CV extreme', async () => {
    for (const decay of [0, 1]) {
      for (const tone of [0, 1]) {
        for (const freq of [0, 1]) {
          for (const volts of [-5, 10]) {
            const { out } = await clap({ decay, tone, freq, bpm: 300, cv: ['voltage', { volts }], seconds: 0.8 })
            const label = JSON.stringify({ decay, tone, freq, volts })
            expect(
              out.every((v) => Number.isFinite(v) && v >= -5 && v <= 5),
              label,
            ).toBe(true)
            expect(span(out), label).toBeGreaterThan(0.5)
          }
        }
      }
    }
  })

  it('claps at the top frequency for a NaN on CV, as Rack clamp() does, and recovers', async () => {
    const top = (await clap({ freq: 1, seconds: 1.5 })).out
    const r = await clap({ freq: 0, cv: ['voltage', { volts: NaN }], seconds: 1.5 })
    expect(worstDiff(r.out, top)).toBe(0)
    r.engine.setSource(CV, 'voltage', { volts: 0 })
    const after = render(r.engine, 1.5)
    expect(after.every((v) => Number.isFinite(v))).toBe(true)
    expect(span(after)).toBeGreaterThan(1)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-hihat'))('mod2-hihat behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-hihat')
  const [DECAY, CURVE, FREQ, TRIG] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const NOISE = 0
  // HihatCore's constants (HihatCore.h), in 32-bit floats.
  const DUR = f(f(30000 * 4096) / 150000000)
  const FADE_IN = f(73 / 30000)
  const FADE_OUT = f(40 / 30000)

  async function hihat({
    decay = 0.5,
    curve = 0.5,
    freq = 0.5,
    noise = 0,
    trig = ['clock'],
    accent = null,
    cv = null,
    bpm = 120,
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setBpm(bpm)
    engine.setControl(DECAY, decay)
    engine.setControl(CURVE, curve)
    engine.setControl(FREQ, freq)
    engine.setSetting(NOISE, noise)
    if (trig) engine.setSource(IN1, trig[0], trig[1])
    if (accent) engine.setSource(IN2, accent[0], accent[1])
    if (cv) engine.setSource(CV, cv[0], cv[1])
    const r = renderBlocks(engine, seconds)
    return { engine, out: r.outs[0], ins: r.ins, lights: r.lights }
  }

  // A plain JS copy of the Rack module's process() and strike() (rack-plugins/
  // src/mod2-hihat.cpp) with HihatCore::strike and process (HihatCore.h),
  // sc::Biquad and sc::noise1f (sc_dsp.h). The core's noise is a fixed-seed
  // xorshift32 that runs only while a strike plays, so the copy makes the
  // same noise. The button is left out; tests below check it. It returns the
  // audio volts and the LED per sample.
  function rackReference({ decay, curve, freq, noise, ins, sampleRate }) {
    const dt = f(1 / sampleRate)
    const trigger = rackSchmitt()
    const accentTrigger = rackSchmittState()
    const bpf = biquad()
    const rng = { state: 12345 }
    let [playing, phase, env, expK, prevWhite, white, gain, light] = [false, 0, 0, 1, 0, false, 1, 0]
    const out = new Float64Array(ins[0].length)
    const light01 = new Float64Array(out.length)
    for (let s = 0; s < out.length; s++) {
      accentTrigger.process(ins[IN2][s])
      if (trigger(ins[IN1][s])) {
        const decayBase = f(0.1 + f(9 * f(decay)))
        const decayCurve = f(0.2 + f(5 * f(curve)))
        const freqNorm = rackClamp(f(f(freq) + f(ins[CV][s] / 5)), 0, 1)
        const fc = f(100 + f(15900 * freqNorm))
        white = noise === 1
        gain = accentTrigger.state === 'high' || ins[IN2][s] > 1 ? 0.5 : 1
        expK = f(Math.exp(f(f(-decayBase * decayCurve) / f(DUR * sampleRate))))
        bpf.setBandpass(scClamp(fc, 20, f(sampleRate * f(0.499))), f(0.8), sampleRate)
        bpf.reset()
        phase = 0
        env = 1
        prevWhite = 0
        playing = true
      }
      let audio = 0
      let envOut = 0
      if (playing) {
        let n
        if (white) n = noise1f(rng)
        else {
          const w = noise1f(rng)
          n = scClamp(f(f(w - prevWhite) * 0.5), -1, 1)
          prevWhite = w
        }
        let y = bpf.process(f(n * env))
        let fade
        if (phase < FADE_IN) fade = f(phase / FADE_IN)
        else if (phase > f(1 - FADE_OUT)) fade = f(f(1 - phase) / FADE_OUT)
        else fade = f(1.2)
        y = f(y * fade)
        audio = scClamp(f(y * f(2.8)), -1, 1)
        envOut = scClamp(f(env * fade), 0, 1)
        env = f(env * expK)
        phase = f(phase + f(dt / DUR))
        if (phase >= 1) {
          playing = false
          audio = 0
          envOut = 0
        }
      }
      out[s] = f(f(audio * gain) * 5)
      light = smoothLight(light, envOut, dt)
      light01[s] = light
    }
    return { out, light: light01 }
  }

  it('describes one +/-5 V audio output, a trigger input that starts on the clock, an accent gate, a CV input and a noise setting', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['OUT', 'audio', [-5, 5]]])
    expect(desc.inputs.map((j) => [j.index, j.short, j.kind])).toEqual([
      [IN1, 'IN1', 'trigger'],
      [IN2, 'IN2', 'gate'],
      [CV, 'CV', 'cv'],
    ])
    expect(desc.inputs.map(initialSourceKind)).toEqual(['clock', 'off', 'off'])
    expect(desc.controls[TRIG].type).toBe('button')
    expect(desc.settings).toEqual([{ index: NOISE, name: 'Noise type', default: 0, choices: ['Blue', 'White'] }])
  })

  it('stays silent with every source off', async () => {
    const { out } = await hihat({ trig: null })
    expect(out.every((v) => v === 0)).toBe(true)
  })

  it('matches a JS copy of the Rack module within 1 mV, and its LED within 0.001, at 48000 and 44100 Hz', async () => {
    const cases = [
      {},
      { noise: 1 },
      { decay: 0, curve: 0, freq: 0 },
      { decay: 1, curve: 1, freq: 1, noise: 1 },
      // 480 BPM strikes every 0.125 s, inside the 0.82 s strike.
      { decay: 0.2, curve: 0.3, freq: 0.7, bpm: 480 },
      // An LFO on CV moves the band-pass. A square LFO on IN2 passes through
      // 0.5 V on its way down only between two samples, so the Schmitt state
      // matters only at the edges; a slow triangle tests the hysteresis.
      {
        freq: 0.3,
        bpm: 300,
        cv: ['lfo', { rate: 0.4, level: 2.5 }],
        accent: ['lfo', { rate: 0.5, level: 2, shape: 1 }],
      },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const knobs = { decay: 0.5, curve: 0.5, freq: 0.5, noise: 0, ...c }
        const r = await hihat({ ...knobs, sampleRate, seconds: 2 })
        const ref = rackReference({ ...knobs, ins: r.ins, sampleRate })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        expect(worstDiff(r.out, ref.out), label).toBeLessThan(1e-3)
        expect(worstLightDiff(r.lights, ref.light), label).toBeLessThan(1e-3)
        // Blue noise through a 100 Hz band-pass is quiet.
        expect(span(r.out), label).toBeGreaterThan(0.1)
      }
    }
  })

  // Hold the button for `seconds`, then release it, and return the output
  // from the press to `after` seconds past the release.
  function hold(engine, seconds, after = 0.9) {
    engine.setControl(TRIG, 1)
    const held = render(engine, seconds)
    engine.setControl(TRIG, 0)
    return { held, released: render(engine, after) }
  }

  it('strikes on a short press of the button, when it is released', async () => {
    const { engine } = await hihat({ trig: null, seconds: 0.01 })
    const { held, released } = hold(engine, 0.1)
    expect(held.every((v) => v === 0)).toBe(true)
    // The fade-in starts at 0, so the strike shows from the second sample.
    expect(released[0]).toBe(0)
    expect(released[1]).not.toBe(0)
    expect(engine.settings()[NOISE]).toBe(0)
  })

  it('switches the noise type, and does not strike, on a press held 0.4 s', async () => {
    const { engine } = await hihat({ trig: null, seconds: 0.01 })
    const block = BLOCK / SR
    // Held one block short of 0.4 s: no switch, and a strike on release.
    let r = hold(engine, 0.4 - block)
    expect(engine.settings()[NOISE]).toBe(0)
    expect(strikeStarts(r.released).length).toBe(1)
    // Held 0.4 s and a little more: the noise switches to White while the
    // button is still down, and the release does not strike.
    engine.setControl(TRIG, 1)
    render(engine, 0.4 + block)
    expect(engine.settings()[NOISE]).toBe(1)
    engine.setControl(TRIG, 0)
    expect(render(engine, 0.9).every((v) => v === 0)).toBe(true)
    // Held much longer: it switches once, back to Blue.
    r = hold(engine, 2)
    expect(engine.settings()[NOISE]).toBe(0)
    expect(r.released.every((v) => v === 0)).toBe(true)
  })

  it('ignores wm_set_control on the noise-type index, which has no panel control', async () => {
    const { wm, engine } = await load(desc)
    engine.process()
    wm.wm_set_control(4, 1)
    engine.process()
    expect(engine.settings()[NOISE]).toBe(0)
    expect(wm.wm_get_setting(NOISE)).toBe(0)
  })

  it('plays white noise in the strike after a long press, the same as the White setting', async () => {
    const white = (await hihat({ noise: 1, seconds: 1.5 })).out
    const blue = (await hihat({ noise: 0, seconds: 1.5 })).out
    expect(worstDiff(white, blue)).toBeGreaterThan(0.5)
    const { engine } = await hihat({ trig: null, seconds: 0.01 })
    hold(engine, 0.5, 0.01)
    engine.setSource(IN1, 'clock')
    // A new strike after the switch is white: compare with a fresh White
    // module struck at the same moment of its own clock.
    const r = renderBlocks(engine, 1.5).outs[0]
    expect(strikeStarts(r).length).toBeGreaterThan(0)
    const fresh = await hihat({ noise: 1, trig: ['clock'], seconds: 0.01 })
    // Both clocks started at once relative to their bench, so line them up
    // by their first strike.
    const ref = renderBlocks(fresh.engine, 1.5).outs[0]
    const [a] = strikeStarts(r)
    const [b] = strikeStarts(ref)
    const n = 0.3 * SR
    expect(worstDiff(r.subarray(a, a + n), ref.subarray(b, b + n))).toBe(0)
  })

  it('fires at 1 V on IN1, not at 0.9 V, and needs the input to fall to 0.1 V before the next strike', async () => {
    const { engine } = await hihat({ trig: ['voltage', { volts: 0 }], decay: 1, curve: 1, seconds: 0.01 })
    const strikesAt = (volts) => {
      engine.setSource(IN1, 'voltage', { volts })
      return strikeStarts(render(engine, 0.9)).length
    }
    expect(strikesAt(0.9)).toBe(0)
    expect(strikesAt(1)).toBe(1)
    expect(strikesAt(0.5)).toBe(0)
    expect(strikesAt(1)).toBe(0)
    expect(strikesAt(0.1)).toBe(0)
    expect(strikesAt(1)).toBe(1)
  })

  it('lasts 0.82 s at 48000 and 44100 Hz, then is exactly silent, and the LED fades out', async () => {
    for (const sampleRate of [48000, 44100]) {
      const { engine } = await hihat({ trig: ['trigger'], decay: 0, curve: 0, seconds: 0.01, sampleRate })
      engine.fire(IN1)
      const r = renderBlocks(engine, 1.5)
      // The core adds dt / DUR to a 32-bit phase each sample, and the
      // rounding moves the end by some samples (13 at 48000 Hz); the
      // reference above does the same sum and matches.
      const length = (lastSound(r.outs[0]) + 1) / sampleRate
      expect(Math.abs(length - DUR), `${sampleRate} Hz`).toBeLessThan(20 / sampleRate)
      expect(Math.max(...r.lights.map((l) => l[0]))).toBeGreaterThan(0.9)
      expect(r.lights.at(-1)[0]).toBeLessThan(1e-6)
    }
  })

  it('strikes exactly 6 dB softer, sample for sample, while IN2 is high, with Schmitt hysteresis', async () => {
    const plain = (await hihat({ seconds: 1.5 })).out
    const accented = (await hihat({ accent: ['voltage', { volts: 5 }], seconds: 1.5 })).out
    expect(span(plain)).toBeGreaterThan(2)
    expect(accented.every((v, i) => v === plain[i] * 0.5)).toBe(true)
    // 0.5 V alone is not high.
    expect(worstDiff((await hihat({ accent: ['voltage', { volts: 0.5 }], seconds: 1.5 })).out, plain)).toBe(0)
    // 0.5 V after 5 V is still high: the input has not fallen to 0.1 V.
    const { engine } = await hihat({ accent: ['voltage', { volts: 5 }], seconds: 0.01 })
    engine.setSource(IN2, 'voltage', { volts: 0.5 })
    const late = renderBlocks(engine, 1.49).outs[0]
    // hihat() ran whole blocks for its 0.01 s.
    const offset = Math.ceil((0.01 * SR) / BLOCK) * BLOCK
    expect(late.every((v, i) => v === plain[i + offset] * 0.5)).toBe(true)
  })

  it('adds the CV to the Freq knob, 5 V for the whole range', async () => {
    const top = (await hihat({ freq: 1, seconds: 1.5 })).out
    const byCv = (await hihat({ freq: 0, cv: ['voltage', { volts: 5 }], seconds: 1.5 })).out
    expect(worstDiff(byCv, top)).toBe(0)
    // Knob 0 alone is 100 Hz: a darker sound. The band-pass is wide (Q 0.8)
    // and blue noise is bright, so the low setting still crosses zero often.
    const low = (await hihat({ freq: 0, seconds: 1.5 })).out
    expect(risingZeroCrossings(top)).toBeGreaterThan(1.5 * risingZeroCrossings(low))
  })

  it('decays faster as Decay time and Decay curve rise', async () => {
    const tail = async (knobs) => {
      const { engine } = await hihat({ ...knobs, trig: ['trigger'], seconds: 0.01 })
      engine.fire(IN1)
      const out = render(engine, 0.9)
      return energy(out.subarray(0.1 * SR, 0.3 * SR))
    }
    expect(await tail({ decay: 0, curve: 0.5 })).toBeGreaterThan(10 * (await tail({ decay: 1, curve: 0.5 })))
    expect(await tail({ decay: 0.5, curve: 0 })).toBeGreaterThan(10 * (await tail({ decay: 0.5, curve: 1 })))
  })

  it('stays inside +/-5 V with no NaN at every knob extreme, noise type and CV extreme', async () => {
    for (const decay of [0, 1]) {
      for (const curve of [0, 1]) {
        for (const freq of [0, 1]) {
          for (const noise of [0, 1]) {
            for (const volts of [-5, 10]) {
              for (const sampleRate of [44100, 48000]) {
                const knobs = { decay, curve, freq, noise, volts, sampleRate }
                const { out } = await hihat({ ...knobs, bpm: 300, cv: ['voltage', { volts }], seconds: 0.5 })
                expect(
                  out.every((v) => Number.isFinite(v) && v >= -5 && v <= 5),
                  JSON.stringify(knobs),
                ).toBe(true)
                expect(span(out), JSON.stringify(knobs)).toBeGreaterThan(0.1)
              }
            }
          }
        }
      }
    }
  })

  it('strikes at the top frequency for a NaN on CV, as Rack clamp() does, and recovers', async () => {
    const top = (await hihat({ freq: 1, seconds: 1.5 })).out
    const r = await hihat({ freq: 0, cv: ['voltage', { volts: NaN }], seconds: 1.5 })
    expect(worstDiff(r.out, top)).toBe(0)
    r.engine.setSource(CV, 'voltage', { volts: 0 })
    const after = render(r.engine, 1.5)
    expect(after.every((v) => Number.isFinite(v))).toBe(true)
    expect(span(after)).toBeGreaterThan(1)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-fm-drum'))('mod2-fm-drum behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-fm-drum')
  const [KNOB1, KNOB2, KNOB3, MODE] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const MODE_SETTING = 0
  // kFmDrumNoteLen (FmDrumCore.h).
  const NOTE_LEN = f(0.3)
  // The Rack module's kept values at reset: knob 1 (pitch, decay), knob 2
  // (op ratio, ratio env) and knob 3 (the index in Mode 0 and in Mode 1).
  const KEPT = { a1: 0.15, b1: 0.5, a2: 0.2, b2: 0, a3: 0.3, b3: 0.3 }

  // Set a control and run one block, so the glue sees it.
  function turn(engine, index, value) {
    engine.setControl(index, value)
    engine.process()
  }

  // Two blocks: one with the button down and one with it up, so the next
  // press is a new edge.
  function press(engine) {
    pressButton(engine, MODE)
    engine.process()
    engine.process()
  }

  // Bring the six kept values to `kept` the way a reader does on the page:
  // turn each knob through the value it keeps, then to the new value, in
  // both modes. Ends in Mode 0 with the knobs on a1, a2 and a3.
  function setKept(engine, kept) {
    turn(engine, KNOB1, kept.a1)
    turn(engine, KNOB2, kept.a2)
    turn(engine, KNOB3, kept.a3)
    press(engine)
    turn(engine, KNOB1, KEPT.b1)
    turn(engine, KNOB1, kept.b1)
    turn(engine, KNOB2, KEPT.b2)
    turn(engine, KNOB2, kept.b2)
    turn(engine, KNOB3, KEPT.b3)
    turn(engine, KNOB3, kept.b3)
    press(engine)
    turn(engine, KNOB1, kept.a1)
    turn(engine, KNOB2, kept.a2)
    turn(engine, KNOB3, kept.a3)
  }

  async function fmDrum({
    kept = {},
    index = 0.3,
    trig = ['clock'],
    accent = null,
    cv = null,
    bpm = 120,
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setBpm(bpm)
    // `index` is the Mode 0 index, the one a strike in Mode 0 uses.
    setKept(engine, { ...KEPT, a3: index, ...kept })
    if (trig) engine.setSource(IN1, trig[0], trig[1])
    if (accent) engine.setSource(IN2, accent[0], accent[1])
    if (cv) engine.setSource(CV, cv[0], cv[1])
    const r = renderBlocks(engine, seconds)
    return { engine, out: r.outs[0], ins: r.ins }
  }

  // A plain JS copy of the Rack module's strike() and process() (rack-plugins/
  // src/mod2-fm-drum.cpp) with FmDrumCore::setParams, strike and process
  // (FmDrumCore.h) and sc::softClipTanh (sc_dsp.h). It takes the four kept
  // values that the pickup holds; tests below check the pickup itself. It
  // returns the audio volts per sample.
  function rackReference({ kept, index, ins, sampleRate }) {
    const { a1, a2, b1, b2 } = { ...KEPT, ...kept }
    const dt = f(1 / sampleRate)
    // fmDrum() runs blocks with IN1 at 0 V while it sets the knobs, so the
    // trigger has seen a low input before the clock starts.
    const trigger = rackSchmitt()
    trigger(0)
    let [playing, x, phaseC, phaseM] = [false, 0, 0, 0]
    let [f0, opRatio, modIndex, decayRate, ratioEnv, accent] = [200, 2, 1, 5, 0, 1]
    const out = new Float64Array(ins[0].length)
    for (let s = 0; s < out.length; s++) {
      if (trigger(ins[IN1][s])) {
        f0 = f(30 + f(1170 * f(a1)))
        opRatio = f(0.5 + f(7.5 * f(a2)))
        modIndex = rackClamp(f(f(1 + f(9 * f(index))) + ins[CV][s]), 1, 10)
        if (modIndex < 1) modIndex = 1
        decayRate = f(0.5 + f(9.5 * f(b1)))
        ratioEnv = f(b2)
        accent = ins[IN2][s] > 1 ? 0.5 : 1
        x = 0
        phaseC = 0
        phaseM = 0
        playing = true
      }
      let y = 0
      if (playing) {
        const envR = f(1 - f(ratioEnv * x))
        const envI = f(1 - f(f(0.3) * x))
        phaseM = f(phaseM + f(f(f(TWO_PI * f0) * f(opRatio * envR)) * dt))
        phaseC = f(phaseC + f(f(TWO_PI * f0) * dt))
        const sample = f(Math.sin(f(phaseC + f(f(modIndex * envI) * f(Math.sin(phaseM))))))
        const ampEnv = f(Math.exp(f(-decayRate * x)))
        const clipped = f(f(Math.tanh(f(modIndex * f(sample * ampEnv)))) / f(Math.tanh(modIndex)))
        y = f(clipped * accent)
        if (x < f(0.02)) y = f(y * raisedCosine(f(x / f(0.02))))
        else if (x >= f(0.9)) y = f(y * f(1 - raisedCosine(f(f(x - f(0.9)) / f(1 - f(0.9))))))
        x = f(x + f(dt / NOTE_LEN))
        if (x >= 1) playing = false
      }
      out[s] = f(y * 5)
    }
    return out
  }

  it('describes one +/-5 V audio output, a trigger input that starts on the clock, an accent gate, a CV input and a mode setting', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['OUT', 'audio', [-5, 5]]])
    expect(desc.inputs.map((j) => [j.index, j.short, j.kind])).toEqual([
      [IN1, 'IN1', 'trigger'],
      [IN2, 'IN2', 'gate'],
      [CV, 'CV', 'cv'],
    ])
    // The button switches the mode, so only the clock makes it play.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['clock', 'off', 'off'])
    expect(desc.controls[MODE].type).toBe('button')
    expect(desc.settings.map((s) => [s.index, s.default, s.choices.length])).toEqual([[MODE_SETTING, 0, 2]])
  })

  it('stays silent with every source off, and the button does not strike', async () => {
    const { engine, out } = await fmDrum({ trig: null })
    expect(out.every((v) => v === 0)).toBe(true)
    press(engine)
    expect(render(engine, 0.5).every((v) => v === 0)).toBe(true)
  })

  it('matches a JS copy of the Rack module within 1 mV, at 48000 and 44100 Hz', async () => {
    const cases = [
      {},
      { kept: { a1: 0.6, a2: 0.7, b1: 0.1, b2: 0.8 }, index: 0.9 },
      { kept: { a1: 1, a2: 1, b1: 1, b2: 1 }, index: 1 },
      { kept: { a1: 0, a2: 0, b1: 0, b2: 0 }, index: 0 },
      // 480 BPM strikes every 0.125 s, inside the 0.3 s strike.
      { kept: { a1: 0.3, b1: 0.2 }, bpm: 480 },
      // An LFO on CV moves the index, and a square LFO on IN2 accents some
      // strikes.
      {
        index: 0.2,
        bpm: 360,
        cv: ['lfo', { rate: 0.4, level: 4 }],
        accent: ['lfo', { rate: 0.6, level: 5, shape: 3 }],
      },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const r = await fmDrum({ ...c, sampleRate, seconds: 1.5 })
        const ref = rackReference({ kept: c.kept ?? {}, index: c.index ?? 0.3, ins: r.ins, sampleRate })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        expect(worstDiff(r.out, ref), label).toBeLessThan(1e-3)
        expect(span(r.out), label).toBeGreaterThan(1)
      }
    }
  })

  // One strike from the trigger source, at the present kept values.
  function strike(engine) {
    engine.fire(IN1)
    return render(engine, 0.35)
  }

  it('switches the mode with the button and with the setting, and lights the LED in Mode 1', async () => {
    const { engine } = await load(desc)
    engine.process()
    expect([engine.settings()[MODE_SETTING], engine.lights()[0]]).toEqual([0, 0])
    press(engine)
    expect([engine.settings()[MODE_SETTING], engine.lights()[0]]).toEqual([1, 1])
    press(engine)
    expect([engine.settings()[MODE_SETTING], engine.lights()[0]]).toEqual([0, 0])
    engine.setSetting(MODE_SETTING, 1)
    engine.process()
    expect([engine.settings()[MODE_SETTING], engine.lights()[0]]).toEqual([1, 1])
  })

  // A JS copy of the firmware's pickup: mod2::PickupParam and
  // mod2::checkPickup (Mod2Common), with PICKUP_THRESHOLD 0.05 from the
  // sketch. Math.fround makes each sum and test the same as in float32.
  const PICKUP_THRESHOLD = f(0.05)
  function checkPickup(p, knob) {
    if (!p.active) return true
    const below = f(p.target - PICKUP_THRESHOLD)
    const above = f(p.target + PICKUP_THRESHOLD)
    const fromBelow = p.last < below && knob >= below
    const fromAbove = p.last > above && knob <= above
    if (fromBelow || fromAbove || Math.abs(f(knob - p.target)) < PICKUP_THRESHOLD) {
      p.active = false
      return true
    }
    p.last = knob
    return false
  }

  // The six kept values of the firmware (three knobs, two modes), each with
  // its own pickup, run once per block as the glue runs them. block() takes
  // the three knob positions and whether the button went down in that block.
  function pickupModel() {
    const kept = [KEPT.a1, KEPT.b1, KEPT.a2, KEPT.b2, KEPT.a3, KEPT.b3].map((v) => ({
      value: f(v),
      target: 0,
      active: false,
      last: 0,
    }))
    const model = { mode: 0, holds: 0, takeovers: 0 }
    model.value = (knob, mode = model.mode) => kept[2 * knob + mode].value
    model.block = (knobs, pressed) => {
      if (pressed) {
        model.mode ^= 1
        for (let k = 0; k < 3; k++) {
          const p = kept[2 * k + model.mode]
          p.target = p.value
          p.active = true
        }
      }
      knobs.forEach((knob, k) => {
        const p = kept[2 * k + model.mode]
        const waited = p.active
        if (checkPickup(p, knob)) {
          p.value = knob
          if (waited) model.takeovers++
        } else model.holds++
      })
    }
    return model
  }

  // A small seeded generator (mulberry32), so a failure repeats.
  function seeded(seed) {
    let a = seed >>> 0
    return () => {
      a = (a + 0x6d2b79f5) >>> 0
      let t = a
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  it('takes over a paged knob within 0.05 of its kept value, and holds it outside that window', async () => {
    const { engine } = await fmDrum({ trig: ['trigger'], seconds: 0.01 })
    const before = strike(engine)
    // Mode 1 keeps decay 0.5, so the window is 0.45..0.55. Knob 1 moves up
    // from 0.15. At 0.3 and 0.44 it is below the window: the decay stays.
    press(engine)
    turn(engine, KNOB1, 0.3)
    turn(engine, KNOB1, 0.44)
    expect(worstDiff(strike(engine), before)).toBe(0)
    // 0.46 is 0.04 from 0.5, inside the window, so the knob takes over.
    turn(engine, KNOB1, 0.46)
    const fresh = await fmDrum({ kept: { b1: 0.46 }, trig: ['trigger'], seconds: 0.01 })
    expect(worstDiff(strike(engine), strike(fresh.engine))).toBe(0)
  })

  it('takes over on the first read after a mode change if the knob moved past the kept value since that value last took over', async () => {
    const { engine } = await fmDrum({ trig: ['trigger'], seconds: 0.01 })
    const pitch15 = strike(engine)
    // Mode 1 keeps decay 0.5. Knob 1 moves from 0.15 to 0.3 and 0.4, below
    // the window, so it changes nothing.
    press(engine)
    turn(engine, KNOB1, 0.3)
    turn(engine, KNOB1, 0.4)
    expect(worstDiff(strike(engine), pitch15)).toBe(0)
    // Back to Mode 0, which keeps pitch 0.15. The last reading for the pitch
    // is still the start value 0: in fmDrum() its pickup took over on its
    // first read, so no reading was kept. From 0 to 0.4 crosses the window
    // (0.1..0.2), so the knob takes over at once and 0.3 sets the pitch.
    press(engine)
    turn(engine, KNOB1, 0.3)
    const fresh = await fmDrum({ kept: { a1: 0.3 }, trig: ['trigger'], seconds: 0.01 })
    expect(worstDiff(strike(engine), strike(fresh.engine))).toBe(0)
  })

  it('holds a knob that jumps across the kept value with the mode change, if its last reading lies inside the window', async () => {
    const { engine } = await fmDrum({ trig: ['trigger'], seconds: 0.01 })
    // Mode 1 keeps decay 0.5. The knob at 0.15 waits (0.15 becomes the last
    // reading for the decay); 0.5 takes over, and 0.17 sets the decay.
    press(engine)
    turn(engine, KNOB1, 0.5)
    turn(engine, KNOB1, 0.17)
    // In Mode 0 the knob takes over the pitch, and 0.9 sets it.
    press(engine)
    turn(engine, KNOB1, 0.9)
    // The button and a jump to 0.1 land in one block. The window for the
    // decay is 0.12..0.22, and the last reading, 0.15, is inside it. So
    // neither edge test sees a crossing, and 0.1 is 0.07 from 0.17: the
    // knob holds.
    pressButton(engine, MODE)
    engine.setControl(KNOB1, 0.1)
    engine.process()
    engine.process()
    expect(engine.settings()[MODE_SETTING]).toBe(1)
    const held = await fmDrum({ kept: { a1: 0.9, b1: 0.17 }, trig: ['trigger'], seconds: 0.01 })
    expect(worstDiff(strike(engine), strike(held.engine))).toBe(0)
    // Now the last reading is 0.1, below the window. A move to 0.3 crosses
    // the near edge (0.12), so the knob takes over.
    turn(engine, KNOB1, 0.3)
    const taken = await fmDrum({ kept: { a1: 0.9, b1: 0.3 }, trig: ['trigger'], seconds: 0.01 })
    expect(worstDiff(strike(engine), strike(taken.engine))).toBe(0)
  })

  it('takes over when a knob jumps from below the kept value to above it in one move', async () => {
    const { engine } = await fmDrum({ trig: ['trigger'], seconds: 0.01 })
    // Mode 1 keeps decay 0.5; knob 1 sits at 0.15, below it. One jump to
    // 0.9, as Page Up or a fast drag makes, crosses the near edge of the
    // window (0.45) between two reads.
    press(engine)
    turn(engine, KNOB1, 0.9)
    const jumped = strike(engine)
    const fresh = await fmDrum({ kept: { b1: 0.9 }, trig: ['trigger'], seconds: 0.01 })
    expect(worstDiff(jumped, strike(fresh.engine))).toBe(0)
    const kept = await fmDrum({ trig: ['trigger'], seconds: 0.01 })
    expect(worstDiff(jumped, strike(kept.engine))).toBeGreaterThan(0.5)
  })

  it('takes over on the first block after Start if knob 1 lies above the kept value, because the last reading starts at 0', async () => {
    // The page sends knob 1 at 0.8 and Mode 1 before the first block. The
    // last reading for the decay starts at 0, as in the firmware, so 0.8
    // crosses the window (0.45..0.55) and takes over.
    const { engine } = await load(desc)
    engine.setControl(KNOB1, 0.8)
    engine.setSetting(MODE_SETTING, 1)
    engine.setSource(IN1, 'trigger')
    engine.process()
    const out = strike(engine)
    const fresh = await fmDrum({ kept: { b1: 0.8 }, trig: ['trigger'], seconds: 0.01 })
    expect(worstDiff(out, strike(fresh.engine))).toBe(0)
  })

  it('keeps one index per mode, with a pickup after a mode change, and strikes with the index of the active mode', async () => {
    const withIndex = async (index) => strike((await fmDrum({ index, trig: ['trigger'], seconds: 0.01 })).engine)
    const { engine } = await fmDrum({ index: 0.2, kept: { b3: 0.9 }, trig: ['trigger'], seconds: 0.01 })
    expect(worstDiff(strike(engine), await withIndex(0.2))).toBe(0)
    // Mode 1 keeps index 0.9. Knob 3 at 0.2, then 0.5, stays below the
    // window (0.85..0.95), so the strike uses 0.9.
    press(engine)
    expect(worstDiff(strike(engine), await withIndex(0.9))).toBe(0)
    turn(engine, KNOB3, 0.5)
    expect(worstDiff(strike(engine), await withIndex(0.9))).toBe(0)
    // 0.95 takes over, and 0.1 sets the Mode 1 index.
    turn(engine, KNOB3, 0.95)
    turn(engine, KNOB3, 0.1)
    expect(worstDiff(strike(engine), await withIndex(0.1))).toBe(0)
    // Mode 0 still keeps 0.2. The knob at 0.1 is outside its window
    // (0.15..0.25), so it holds.
    press(engine)
    expect(worstDiff(strike(engine), await withIndex(0.2))).toBe(0)
    // Mode 1 still keeps 0.1, and the knob is on it.
    press(engine)
    expect(worstDiff(strike(engine), await withIndex(0.1))).toBe(0)
  })

  it('takes over on the same reads as a JS copy of mod2::checkPickup, for random knob moves and mode changes', async () => {
    const strikeBlocks = Math.ceil((0.35 * SR) / BLOCK)
    let [holds, takeovers] = [0, 0]
    for (let seed = 1; seed <= 6; seed++) {
      const random = seeded(seed)
      const { engine } = await load(desc)
      engine.setSource(IN1, 'trigger')
      const model = pickupModel()
      const knobs = [KEPT.a1, KEPT.a2, KEPT.a3].map(f)
      let pressedLast = false
      for (let segment = 0; segment < 8; segment++) {
        for (let b = 0; b < 40; b++) {
          // No press in two blocks in a row: the release must reach the wasm
          // before the next press is an edge.
          const pressed = !pressedLast && random() < 0.15
          if (pressed) pressButton(engine, MODE)
          for (let k = 0; k < 3; k++) {
            if (random() >= 0.4) continue
            // Half the moves are small steps, so knobs often reach a window;
            // half are jumps.
            const v = random() < 0.5 ? knobs[k] + (random() - 0.5) * 0.2 : random()
            knobs[k] = f(Math.min(1, Math.max(0, v)))
            engine.setControl([KNOB1, KNOB2, KNOB3][k], knobs[k])
          }
          engine.process()
          model.block(knobs, pressed)
          pressedLast = pressed
        }
        // Strike with the knobs held still, and compare with the Rack
        // reference at the model's kept values.
        engine.fire(IN1)
        const r = renderBlocks(engine, 0.35)
        for (let b = 0; b < strikeBlocks; b++) model.block(knobs, false)
        pressedLast = false
        expect(engine.settings()[MODE_SETTING]).toBe(model.mode)
        const kept = { a1: model.value(0, 0), b1: model.value(0, 1), a2: model.value(1, 0), b2: model.value(1, 1) }
        const ref = rackReference({ kept, index: model.value(2), ins: r.ins, sampleRate: SR })
        expect(worstDiff(r.outs[0], ref), `seed ${seed}, segment ${segment}`).toBeLessThan(1e-3)
      }
      holds += model.holds
      takeovers += model.takeovers
    }
    // The moves must exercise the pickup, not only free knobs.
    expect(holds).toBeGreaterThan(100)
    expect(takeovers).toBeGreaterThan(20)
  })

  it('takes a Mode setting sent before the first block, and arms the pickup', async () => {
    const { engine } = await load(desc)
    engine.setSetting(MODE_SETTING, 1)
    engine.setSource(IN1, 'trigger')
    engine.process()
    expect([engine.settings()[MODE_SETTING], engine.lights()[0]]).toEqual([1, 1])
    // Knob 1 at its default 0.15 is far from the kept decay 0.5, so a small
    // move does nothing: the strike has the default decay.
    turn(engine, KNOB1, 0.2)
    const out = strike(engine)
    const fresh = await fmDrum({ trig: ['trigger'], seconds: 0.01 })
    expect(worstDiff(out, strike(fresh.engine))).toBe(0)
  })

  it('sets pitch, op ratio, decay and ratio envelope with the paged knobs, and the index with knob 3', async () => {
    const one = async (kept, index = 0.3) => {
      const { engine } = await fmDrum({ kept, index, trig: ['trigger'], seconds: 0.01 })
      return strike(engine)
    }
    const base = await one({})
    for (const [name, kept, index] of [
      ['op ratio', { a2: 0.8 }],
      ['decay', { b1: 1 }],
      ['ratio env', { b2: 1 }],
      ['index', {}, 0.9],
    ]) {
      expect(worstDiff(await one(kept, index), base), name).toBeGreaterThan(0.5)
    }
    // Decay 1 leaves less in the second half of the strike than decay 0.
    const late = (out) => energy(out.subarray(0.1 * SR, 0.25 * SR))
    expect(late(await one({ b1: 0 }))).toBeGreaterThan(10 * late(await one({ b1: 1 })))
  })

  it('fires at 1 V on IN1, not at 0.9 V, and needs the input to fall to 0.1 V before the next strike', async () => {
    const { engine } = await fmDrum({ trig: ['voltage', { volts: 0 }], seconds: 0.01 })
    const strikesAt = (volts) => {
      engine.setSource(IN1, 'voltage', { volts })
      return strikeStarts(render(engine, 0.4)).length
    }
    expect(strikesAt(0.9)).toBe(0)
    expect(strikesAt(1)).toBe(1)
    expect(strikesAt(0.5)).toBe(0)
    expect(strikesAt(1)).toBe(0)
    expect(strikesAt(0.1)).toBe(0)
    expect(strikesAt(1)).toBe(1)
  })

  it('lasts 0.3 s at 48000 and 44100 Hz, then is exactly silent', async () => {
    for (const sampleRate of [48000, 44100]) {
      const { engine } = await fmDrum({ trig: ['trigger'], kept: { b1: 0 }, seconds: 0.01, sampleRate })
      engine.fire(IN1)
      const out = render(engine, 0.6)
      const length = (lastSound(out) + 1) / sampleRate
      expect(Math.abs(length - NOTE_LEN), `${sampleRate} Hz`).toBeLessThan(5 / sampleRate)
    }
  })

  it('strikes exactly 6 dB softer, sample for sample, when IN2 is above 1 V', async () => {
    const plain = (await fmDrum({ seconds: 1.5 })).out
    const accented = (await fmDrum({ accent: ['voltage', { volts: 5 }], seconds: 1.5 })).out
    expect(span(plain)).toBeGreaterThan(2)
    expect(accented.every((v, i) => v === plain[i] * 0.5)).toBe(true)
  })

  it('adds the CV to the index, 1 V for 1, up to 10', async () => {
    const top = (await fmDrum({ index: 1, seconds: 1.5 })).out
    const byCv = (await fmDrum({ index: 0, cv: ['voltage', { volts: 9 }], seconds: 1.5 })).out
    expect(worstDiff(byCv, top)).toBe(0)
    const over = (await fmDrum({ index: 1, cv: ['voltage', { volts: 5 }], seconds: 1.5 })).out
    expect(worstDiff(over, top)).toBe(0)
  })

  it('stays inside +/-5 V with no NaN at every knob extreme and CV extreme', async () => {
    for (const a1 of [0, 1]) {
      for (const a2 of [0, 1]) {
        for (const b1 of [0, 1]) {
          for (const index of [0, 1]) {
            for (const volts of [-5, 10]) {
              const knobs = { a1, a2, b1, b2: a2, index, volts }
              const { out } = await fmDrum({
                kept: knobs,
                index,
                bpm: 480,
                cv: ['voltage', { volts }],
                seconds: 0.5,
              })
              expect(
                out.every((v) => Number.isFinite(v) && v >= -5 && v <= 5),
                JSON.stringify(knobs),
              ).toBe(true)
              expect(span(out), JSON.stringify(knobs)).toBeGreaterThan(0.5)
            }
          }
        }
      }
    }
  })

  it('reads a NaN on CV as the top index, as Rack clamp() does, and recovers', async () => {
    const top = (await fmDrum({ index: 1, seconds: 1.5 })).out
    const r = await fmDrum({ index: 0, cv: ['voltage', { volts: NaN }], seconds: 1.5 })
    expect(worstDiff(r.out, top)).toBe(0)
    r.engine.setSource(CV, 'voltage', { volts: 0 })
    const after = render(r.engine, 1.5)
    expect(after.every((v) => Number.isFinite(v))).toBe(true)
    expect(span(after)).toBeGreaterThan(1)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-kick'))('mod2-kick behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-kick')
  const [PITCH, CLIP, DECAY, START, END, CURVE, BANK_BUTTON] = [0, 1, 2, 3, 4, 5, 6]
  const [IN1, IN2, CV] = [0, 1, 2]
  const BANK = 0
  const KNOBS = [PITCH, CLIP, DECAY, START, END, CURVE]
  const defaults = () => Object.fromEntries(KNOBS.map((i) => [i, desc.controls[i].default]))

  // Set the six knobs (in their JSON ranges) and the bank, then run.
  async function kick({
    knobs = {},
    bank = 0,
    trig = ['clock'],
    accent = null,
    cv = null,
    bpm = 120,
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setBpm(bpm)
    for (const [i, v] of Object.entries(knobs)) engine.setControl(Number(i), v)
    engine.setSetting(BANK, bank)
    if (trig) engine.setSource(IN1, trig[0], trig[1])
    if (accent) engine.setSource(IN2, accent[0], accent[1])
    if (cv) engine.setSource(CV, cv[0], cv[1])
    const r = renderBlocks(engine, seconds)
    return { engine, out: r.outs[0], ins: r.ins, lights: r.lights }
  }

  // A knob value as the wasm holds it: the page scales it to 0..1
  // (normalizeControl in bench.js), and the glue scales it back to the Rack
  // param's range in 32-bit floats.
  function param(i, value) {
    const { min, max } = desc.controls[i]
    const v01 = f((Math.min(max, Math.max(min, value)) - min) / (max - min))
    return f(f(min) + f(v01 * f(f(max) - f(min))))
  }

  // A plain JS copy of the Rack module's process() and strike() (rack-plugins/
  // src/mod2-kick.cpp) with KickCore::setParams, strike and process
  // (KickCore.h), sc::kickMapCv (KickCore.h) and sc::softClipTanh (sc_dsp.h). It
  // returns the audio volts and the LED per sample.
  function rackReference({ knobs, bank, ins, sampleRate }) {
    // Rack's clamp(), which sc::clampNanHi copies: a NaN gives hi.
    const clampNanHi = (x, lo, hi) => Math.max(Math.min(Number.isNaN(x) ? hi : x, hi), lo)
    const k = { ...defaults(), ...knobs }
    const dt = f(1 / sampleRate)
    const trigger = rackSchmitt()
    let [playing, sp, osc, light] = [false, 0, 0, 0]
    let [pm, clip, decay, f0, f1, curve, reduce] = [1, 1, 5, 250, 50, 0.6, 1]
    const out = new Float64Array(ins[0].length)
    const light01 = new Float64Array(out.length)
    for (let s = 0; s < out.length; s++) {
      if (trigger(ins[IN1][s])) {
        ;[pm, clip, decay, f0, f1, curve] = KNOBS.map((i) => param(i, k[i]))
        // The CV adds to the bottom knob of the bank, 5 V over its whole range,
        // and the sum stays in range (kickMapCv). A NaN gives the top.
        const cvV = ins[CV][s]
        if (bank === 0) decay = clampNanHi(f(decay + f(9 * f(cvV / 5))), 1, 10)
        else curve = clampNanHi(f(curve + f(1.9 * f(cvV / 5))), 0.1, 2)
        reduce = ins[IN2][s] > 1 ? 0.5 : 1
        sp = 0
        osc = 0
        playing = true
      }
      let audio = 0
      let env = 0
      if (playing) {
        const xAdj = f(sp ** curve)
        const fr = f(f0 * f(f(f1 / f0) ** xAdj))
        env = f(Math.exp(f(-decay * sp)))
        const x = f(f(f(Math.sin(osc)) * reduce) * env)
        let y = f(f(Math.tanh(f(clip * x))) / f(Math.tanh(clip)))
        if (sp >= f(0.95)) {
          const fade = f(1 - raisedCosine(f(f(sp - f(0.95)) / f(1 - f(0.95)))))
          y = f(y * fade)
          env = f(env * fade)
        }
        audio = y
        osc = f(osc + f(f(f(TWO_PI * fr) * pm) * dt))
        osc = f(osc - f(TWO_PI * Math.floor(f(osc * f(1 / TWO_PI)))))
        sp = f(sp + f(f(pm / f(0.3)) * dt))
        if (sp >= 1) {
          playing = false
          audio = 0
          env = 0
        }
      }
      out[s] = f(audio * 5)
      light = smoothLight(light, bank ? 1 : env, dt)
      light01[s] = light
    }
    return { out, light: light01 }
  }

  // One strike from the manual trigger source.
  function strike(engine, seconds = 0.7) {
    engine.fire(IN1)
    return render(engine, seconds)
  }

  async function oneStrike(knobs = {}, bank = 0) {
    const { engine } = await kick({ knobs, bank, trig: ['trigger'], seconds: 0.01 })
    return strike(engine)
  }

  it('describes six paged knobs on three holes, a bank setting, a clocked trigger, an accent gate, and a CV jack on the bottom right hole', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['OUT', 'audio', [-5, 5]]])
    expect(desc.inputs.map((j) => [j.index, j.short, j.kind])).toEqual([
      [IN1, 'IN1', 'trigger'],
      [IN2, 'IN2', 'gate'],
      [CV, 'CV', 'cv'],
    ])
    expect(desc.inputs.map(initialSourceKind)).toEqual(['clock', 'off', 'off'])
    expect([desc.inputs[CV].x, desc.inputs[CV].y]).toEqual([14.71, 112.28])
    expect(desc.settings.map((s) => [s.index, s.default, s.choices.length])).toEqual([[BANK, 0, 2]])
    expect(desc.controls[BANK_BUTTON].type).toBe('button')
    // Bank 1 holds pitch, clip and decay; bank 2 the sweep; one hole each.
    const holes = KNOBS.map((i) => [desc.controls[i].y, desc.controls[i].page.value])
    expect(holes).toEqual([
      [21.7, 0],
      [40.06, 0],
      [58.42, 0],
      [21.7, 1],
      [40.06, 1],
      [58.42, 1],
    ])
    // The JSON knob ranges are the Rack params' ranges.
    expect(KNOBS.map((i) => [desc.controls[i].min, desc.controls[i].max, desc.controls[i].default])).toEqual([
      [0.5, 2, 1],
      [0.5, 10, 2],
      [1, 10, 5],
      [3, 1026, 250],
      [2, 512, 50],
      [0.1, 2, 0.6],
    ])
  })

  it('stays silent with every source off', async () => {
    const { out } = await kick({ trig: null })
    expect(out.every((v) => v === 0)).toBe(true)
  })

  it('matches a JS copy of the Rack module within 1 mV, and its LED within 0.001, at 48000 and 44100 Hz', async () => {
    const cases = [
      {},
      { bank: 1 },
      { knobs: { [PITCH]: 2, [CLIP]: 10, [DECAY]: 1, [START]: 1026, [END]: 512, [CURVE]: 2 } },
      { knobs: { [PITCH]: 0.5, [CLIP]: 0.5, [DECAY]: 10, [START]: 3, [END]: 2, [CURVE]: 0.1 }, bank: 1 },
      // 300 BPM strikes every 0.2 s, inside the 0.3 s strike.
      { knobs: { [PITCH]: 0.8, [START]: 400, [END]: 40 }, bpm: 300 },
      // A square LFO on IN2 accents some strikes.
      { knobs: { [CLIP]: 6 }, bpm: 240, accent: ['lfo', { rate: 0.6, level: 5, shape: 3 }] },
      // CV moves Decay in bank 1 and Curve in bank 2; a sum past the range clamps.
      { cv: ['voltage', { volts: 2 }] },
      { cv: ['voltage', { volts: 2 }], bank: 1 },
      { knobs: { [DECAY]: 8, [CURVE]: 1.5 }, cv: ['voltage', { volts: 5 }], bpm: 240 },
      { knobs: { [DECAY]: 8, [CURVE]: 1.5 }, cv: ['voltage', { volts: 5 }], bank: 1, bpm: 240 },
      // A square LFO on CV changes the parameter between strikes.
      { bpm: 240, cv: ['lfo', { rate: 0.6, level: 5, shape: 3 }], bank: 1 },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const r = await kick({ ...c, sampleRate, seconds: 1.5 })
        const ref = rackReference({ knobs: c.knobs ?? {}, bank: c.bank ?? 0, ins: r.ins, sampleRate })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        expect(worstDiff(r.out, ref.out), label).toBeLessThan(1e-3)
        expect(worstLightDiff(r.lights, ref.light), label).toBeLessThan(1e-3)
        // A 3 Hz to 2 Hz sweep moves slowly, so it stays small.
        expect(span(r.out), label).toBeGreaterThan(0.5)
      }
    }
  })

  // The bottom knob and the CV share one job: the CV adds to Decay in bank 1
  // and to Curve in bank 2, and 5 V covers the whole range.
  describe('CV jack', () => {
    const cv5 = ['voltage', { volts: 5 }]
    const hit = async (o) => await kick({ trig: ['trigger'], seconds: 0.01, ...o }).then((r) => strike(r.engine))

    it('changes the decay in bank 1', async () => {
      const base = await hit({ bank: 0 })
      const withCv = await hit({ bank: 0, cv: ['voltage', { volts: 2 }] })
      expect(worstDiff(withCv, base)).toBeGreaterThan(0.5)
    })

    it('changes the curve in bank 2', async () => {
      const base = await hit({ bank: 1 })
      const withCv = await hit({ bank: 1, cv: ['voltage', { volts: 2 }] })
      expect(worstDiff(withCv, base)).toBeGreaterThan(0.5)
    })

    it('with the knob at minimum, 5 V gives the hit of the knob at maximum, in each mode', async () => {
      for (const [bank, knob, lo, hi] of [
        [0, DECAY, 1, 10],
        [1, CURVE, 0.1, 2],
      ]) {
        const viaCv = await hit({ bank, knobs: { [knob]: lo }, cv: cv5 })
        const viaKnob = await hit({ bank, knobs: { [knob]: hi } })
        expect(worstDiff(viaCv, viaKnob), `bank ${bank}`).toBeLessThan(1e-3)
        const lowOnly = await hit({ bank, knobs: { [knob]: lo } })
        expect(worstDiff(lowOnly, viaKnob), `bank ${bank}`).toBeGreaterThan(0.5)
      }
    })

    it('leaves the other parameter of the pair alone', async () => {
      // Bank 1 ignores the CV for Curve, but Curve still drives the strike at
      // its own value, so the CV hit equals a hit with the knobs set to the sum.
      const decayOnly = await hit({ bank: 0, knobs: { [DECAY]: 10, [CURVE]: 1.7 } })
      const cvBank1 = await hit({ bank: 0, knobs: { [DECAY]: 1, [CURVE]: 1.7 }, cv: cv5 })
      expect(worstDiff(cvBank1, decayOnly)).toBeLessThan(1e-3)
      // Bank 2 ignores the CV for Decay: the hit equals the one with Curve at the top.
      const curveOnly = await hit({ bank: 1, knobs: { [DECAY]: 3, [CURVE]: 2 } })
      const cvBank2 = await hit({ bank: 1, knobs: { [DECAY]: 3, [CURVE]: 0.1 }, cv: cv5 })
      expect(worstDiff(cvBank2, curveOnly)).toBeLessThan(1e-3)
    })

    it('clamps the sum of knob and CV to the range, and reads a NaN as the top', async () => {
      const top = await hit({ bank: 0, knobs: { [DECAY]: 10 } })
      const over = await hit({ bank: 0, knobs: { [DECAY]: 8 }, cv: ['voltage', { volts: 5 }] })
      expect(worstDiff(over, top)).toBeLessThan(1e-3)
      const nan = await hit({ bank: 0, knobs: { [DECAY]: 1 }, cv: ['voltage', { volts: NaN }] })
      expect(worstDiff(nan, top)).toBeLessThan(1e-3)
    })

    it('reads the CV at the strike: a change during a hit does not change that hit', async () => {
      const { engine } = await kick({ trig: ['trigger'], seconds: 0.01, cv: ['voltage', { volts: 0 }] })
      engine.fire(IN1)
      const first = render(engine, 0.1)
      engine.setSource(CV, 'voltage', { volts: 5 })
      const rest = render(engine, 0.6)
      const ref = await hit({ cv: ['voltage', { volts: 0 }] })
      expect(worstDiff(Float64Array.from([...first, ...rest]), ref)).toBe(0)
    })

    it('sounds as before with no cable', async () => {
      const bare = await hit({})
      const zero = await hit({ cv: ['voltage', { volts: 0 }] })
      expect(worstDiff(zero, bare)).toBe(0)
    })
  })

  it('switches the bank with the button and with the setting, and lights the LED fully in bank 2', async () => {
    const { engine } = await load(desc)
    engine.process()
    expect([engine.settings()[BANK], engine.lights()[0]]).toEqual([0, 0])
    const press = () => {
      pressButton(engine, BANK_BUTTON)
      engine.process()
      engine.process()
    }
    press()
    expect([engine.settings()[BANK], engine.lights()[0]]).toEqual([1, 1])
    press()
    expect(engine.settings()[BANK]).toBe(0)
    engine.setSetting(BANK, 1)
    engine.process()
    expect([engine.settings()[BANK], engine.lights()[0]]).toEqual([1, 1])
    // A setting sent before the first block holds too.
    const fresh = (await load(desc)).engine
    fresh.setSetting(BANK, 1)
    fresh.process()
    expect(fresh.settings()[BANK]).toBe(1)
  })

  it('changes the sound with each of the six knobs, each in its own bank', async () => {
    const base = await oneStrike()
    for (const [i, value] of [
      [PITCH, 1.8],
      [CLIP, 9],
      [DECAY, 1.5],
      [START, 900],
      [END, 200],
      [CURVE, 1.8],
    ]) {
      const bank = desc.controls[i].page.value
      const out = await oneStrike({ [i]: value }, bank)
      expect(worstDiff(out, base), desc.controls[i].name).toBeGreaterThan(0.5)
    }
  })

  it('keeps the hidden bank and its values while the other bank shows, as the Rack knob does', async () => {
    const { engine } = await kick({ trig: ['trigger'], seconds: 0.01 })
    // Bank 2: move the sweep knobs.
    engine.setSetting(BANK, 1)
    for (const [i, v] of [
      [START, 600],
      [END, 90],
      [CURVE, 1.2],
    ])
      engine.setControl(i, v)
    // Bank 1: move pitch and decay. The bank-2 values stay in the engine.
    engine.setSetting(BANK, 0)
    engine.setControl(PITCH, 1.3)
    engine.setControl(DECAY, 3)
    engine.process()
    const out = strike(engine)
    const ref = await oneStrike({ [START]: 600, [END]: 90, [CURVE]: 1.2, [PITCH]: 1.3, [DECAY]: 3 })
    expect(worstDiff(out, ref)).toBe(0)
  })

  it('pitches up and shortens the strike with Pitch mult, and ends in exact silence', async () => {
    for (const sampleRate of [48000, 44100]) {
      for (const pm of [0.5, 1, 2]) {
        const { engine } = await kick({ knobs: { [PITCH]: pm }, trig: ['trigger'], seconds: 0.01, sampleRate })
        const out = strike(engine, 0.8)
        const length = (lastSound(out) + 1) / sampleRate
        expect(Math.abs(length - 0.3 / pm), `${sampleRate} Hz, ${pm}`).toBeLessThan(20 / sampleRate)
      }
    }
    // The sweep runs from Start to End: early cycles are short, late ones long.
    const out = await oneStrike({ [START]: 400, [END]: 40, [DECAY]: 1 })
    const crossings = (a, b) => risingZeroCrossings(out.subarray(a * SR, b * SR))
    expect(crossings(0, 0.02)).toBeGreaterThan(3 * crossings(0.25, 0.27))
  })

  it('fires at 1 V on IN1, not at 0.9 V, and needs the input to fall to 0.1 V before the next strike', async () => {
    const { engine } = await kick({ trig: ['voltage', { volts: 0 }], seconds: 0.01 })
    const strikesAt = (volts) => {
      engine.setSource(IN1, 'voltage', { volts })
      return strikeStarts(render(engine, 0.4)).length
    }
    expect(strikesAt(0.9)).toBe(0)
    expect(strikesAt(1)).toBe(1)
    expect(strikesAt(0.5)).toBe(0)
    expect(strikesAt(1)).toBe(0)
    expect(strikesAt(0.1)).toBe(0)
    expect(strikesAt(1)).toBe(1)
  })

  it('halves the level into the soft clip when IN2 is above 1 V, and reads a NaN there as no accent', async () => {
    const plain = (await kick({ knobs: { [CLIP]: 0.5 }, seconds: 1.5 })).out
    const accented = (await kick({ knobs: { [CLIP]: 0.5 }, accent: ['voltage', { volts: 5 }], seconds: 1.5 })).out
    const peak = (xs) => xs.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
    // With a soft clip of 0.5 the curve is nearly straight, so half in is
    // nearly half out.
    expect(peak(accented) / peak(plain)).toBeGreaterThan(0.5)
    expect(peak(accented) / peak(plain)).toBeLessThan(0.56)
    const nan = (await kick({ knobs: { [CLIP]: 0.5 }, accent: ['voltage', { volts: NaN }], seconds: 1.5 })).out
    expect(worstDiff(nan, plain)).toBe(0)
  })

  it('does not fire on a NaN at IN1, and plays on when IN1 is normal again', async () => {
    const r = await kick({ trig: ['voltage', { volts: NaN }], seconds: 0.5 })
    expect(r.out.every((v) => v === 0)).toBe(true)
    r.engine.setSource(IN1, 'clock')
    const after = render(r.engine, 1.2)
    expect(after.every((v) => Number.isFinite(v))).toBe(true)
    expect(span(after)).toBeGreaterThan(2)
  })

  it('stays inside +/-5 V with no NaN at every knob extreme', async () => {
    for (const pm of [0.5, 2]) {
      for (const clip of [0.5, 10]) {
        for (const decay of [1, 10]) {
          for (const [start, end] of [
            [3, 512],
            [1026, 2],
          ]) {
            for (const curve of [0.1, 2]) {
              const knobs = { [PITCH]: pm, [CLIP]: clip, [DECAY]: decay, [START]: start, [END]: end, [CURVE]: curve }
              const { out } = await kick({ knobs, bpm: 300, seconds: 0.6 })
              const label = JSON.stringify(knobs)
              expect(
                out.every((v) => Number.isFinite(v) && v >= -5 && v <= 5),
                label,
              ).toBe(true)
              expect(span(out), label).toBeGreaterThan(0.1)
            }
          }
        }
      }
    }
  })
})

describe('MOD2 drums with a NaN on a knob', () => {
  const drums = modules.filter((m) =>
    ['mod2-claves', 'mod2-clap', 'mod2-hihat', 'mod2-fm-drum', 'mod2-kick'].includes(m.slug),
  )

  // Rack never holds a NaN param, so each drum's glue puts a knob that gets a
  // NaN back to its default: the clock then plays the default sound, and a
  // NaN Pitch mult on the kick cannot make a strike that never ends.
  it.each(drums.map((d) => [d.slug, d]))('%s plays its default sound after a NaN on each knob', async (_, desc) => {
    const run = async (index) => {
      const { engine } = await load(desc)
      if (index !== null) engine.setControl(index, NaN)
      engine.setSource(0, 'clock')
      return render(engine, 1.2)
    }
    const base = await run(null)
    expect(span(base)).toBeGreaterThan(0.5)
    for (const c of desc.controls.filter((x) => x.type === 'knob')) {
      expect(worstDiff(await run(c.index), base), c.name).toBe(0)
    }
  })
})

// xorshift32 from a seed, as the glue files' stand-ins for Rack's
// random::uniform() and random::u32() step it. Each call returns the next
// 32-bit state.
function xorshift32(seed) {
  let s = seed >>> 0
  return () => {
    s = (s ^ (s << 13)) >>> 0
    s = (s ^ (s >>> 17)) >>> 0
    s = (s ^ (s << 5)) >>> 0
    return s
  }
}

// The seed of the glue files' xorshift stand-ins (mod1-euclidean,
// mod1-dual-ad-env, mod1-terrain-lfo).
const GLUE_SEED = 0x2545f491

// Runs of samples above 0 V in a signal, as [start, end) pairs.
function activeRuns(xs) {
  const runs = []
  let start = -1
  for (let i = 0; i < xs.length; i++) {
    if (xs[i] > 0 && start < 0) start = i
    if (xs[i] <= 0 && start >= 0) {
      runs.push([start, i])
      start = -1
    }
  }
  if (start >= 0) runs.push([start, xs.length])
  return runs
}

// Press a panel button: the bench holds a press for one block.
function press(engine, index) {
  engine.setControl(index, 1)
  engine.setControl(index, 0)
}

describe.runIf(modules.some((m) => m.slug === 'mod1-dual-ad-env'))('mod1-dual-ad-env behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-dual-ad-env')
  const [ATTACK, RELEASE, VARY, TRIG1] = [0, 1, 2, 3]
  const [F1, F3] = [0, 1]
  // Output positions in the JSON list. Envelope 2 comes first: the bench
  // clock on F3 drives it, so the bench monitors it by default.
  const [ENV2, ENV1] = [0, 1]

  async function dual({ attack = 0.1, release = 0.3, vary = 0, sources = [], seconds = 1, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(ATTACK, attack)
    engine.setControl(RELEASE, release)
    engine.setControl(VARY, vary)
    sources.forEach((s, i) => s && engine.setSource(i, s[0], s[1]))
    return { engine, ...renderJacks(engine, seconds) }
  }

  // Segment time in seconds for a time knob: sc::adEnvMapTime, 40.96 / D.
  const segmentSeconds = (pot) => f(f(40.96) / envPotDivisor(pot))

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-dual-ad-env.cpp) with the core's adEnvMapTime, adEnvVarScale,
  // adEnvApplyVariation and DualADEnvCore (DualADEnvCore.h). Rack draws the
  // variation from random::uniform(); the copy draws from the web module's
  // documented stand-in (xorshift32 with the glue's fixed seed, 24 bits), so
  // it can follow the variation too. `presses` holds the samples where the
  // Trigger Env 1 button acts. It returns the F4 and F2 volts per sample, in
  // the JSON order.
  function rackReference({ attack, release, vary, ins, presses = [], sampleRate }) {
    const dt = f(1 / sampleRate)
    const next = xorshift32(GLUE_SEED)
    const uniform = () => f((next() >>> 8) * (1 / 16777216))
    const core = () => ({ state: 0, phase: 0, start: 0, out: 0, atk: f(0.1), rel: f(0.5) })
    const trigger = (e, atk, rel) => {
      e.atk = atk > 0 ? atk : f(0.001)
      e.rel = rel > 0 ? rel : f(0.001)
      e.start = e.state === 2 ? e.out : 0
      e.state = 1
      e.phase = 0
    }
    const advance = (e) => {
      if (e.state === 1) {
        const t = f(1 - f(Math.exp(f(f(-4.16) * e.phase))))
        e.out = f(e.start + f(f(1 - e.start) * t))
        e.phase = f(e.phase + f(dt / e.atk))
        if (e.phase >= 1) {
          e.out = 1
          e.phase = 0
          e.state = 2
        }
      } else if (e.state === 2) {
        e.out = f(Math.exp(f(f(-4.16) * e.phase)))
        e.phase = f(e.phase + f(dt / e.rel))
        if (e.phase >= 1) {
          e.out = 0
          e.phase = 0
          e.state = 0
        }
      }
      return e.out
    }
    const varScale = (pot) => f(f(f(1 - Math.min(1, Math.max(0, pot))) * f(0.6)) + f(0.2))
    const applyVariation = (base, dev, amount) => f(base * f(1 + f(dev * amount)))
    const baseAtk = segmentSeconds(attack)
    const baseRel = segmentSeconds(release)
    const atkVar = f(f(vary) * varScale(f(attack)))
    const relVar = f(f(vary) * varScale(f(release)))
    const fire = (e) => {
      const devAtk = f(f(uniform() * 2) - 1)
      const devRel = f(f(uniform() * 2) - 1)
      trigger(e, applyVariation(baseAtk, devAtk, atkVar), applyVariation(baseRel, devRel, relVar))
    }
    const env1 = core()
    const env2 = core()
    const trig1 = rackSchmitt()
    const trig2 = rackSchmitt()
    const n = ins[F1].length
    const outs = [new Float64Array(n), new Float64Array(n)]
    for (let s = 0; s < n; s++) {
      if (trig1(ins[F1][s]) || presses.includes(s)) fire(env1)
      if (trig2(ins[F3][s])) fire(env2)
      outs[ENV1][s] = f(advance(env1) * 10)
      outs[ENV2][s] = f(advance(env2) * 10)
    }
    return outs
  }

  it('describes two 0..10 V envelopes and two trigger inputs, with the clock on F3', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([
      ['F4', 'cv', [0, 10]],
      ['F2', 'cv', [0, 10]],
    ])
    expect(desc.inputs.map((j) => [j.short, j.kind])).toEqual([
      ['F1', 'trigger'],
      ['F3', 'trigger'],
    ])
    // Envelope 1 has the panel button, so F1 starts Off. Envelope 2 has only
    // its jack, so a new bench starts F3 on the clock.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['off', 'clock'])
    expect(desc.controls[TRIG1].type).toBe('button')
    expect(defaultMonitor(desc.outputs)).toBe(desc.outputs[ENV2].index)
  })

  it('rests at 0 V until a trigger comes', async () => {
    const { outs } = await dual({ seconds: 1 })
    for (const out of outs) expect(out.every((v) => v === 0)).toBe(true)
  })

  it('matches a JS copy of the Rack module within 1 mV, at 48000 and 44100 Hz', async () => {
    const cases = [
      // Clocks on both inputs retrigger in the middle of the release.
      { attack: 0.3, release: 0.4, vary: 0, sources: [['clock'], ['clock', { width: 20 }]] },
      // Full variation, and a square LFO on F3 at its own rate.
      { attack: 0.1, release: 0.3, vary: 1, sources: [['clock'], ['lfo', { rate: 3, level: 5, shape: 3 }]] },
      // Both knobs at 0: about 40 ms segments.
      {
        attack: 0,
        release: 0,
        vary: 0.5,
        sources: [
          ['clock', { width: 1 }],
          ['clock', { width: 1 }],
        ],
      },
      // Knob values between table points.
      { attack: 0.53, release: 0.61, vary: 0.5, sources: [null, ['clock']] },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { outs, ins } = await dual({ ...c, sampleRate, seconds: 4 })
        const ref = rackReference({ ...c, ins, sampleRate })
        for (const j of [ENV1, ENV2]) {
          expect(worstDiff(outs[j], ref[j]), `${sampleRate} Hz, output ${j}, ${JSON.stringify(c)}`).toBeLessThan(1e-3)
        }
        expect(span(outs[ENV2])).toBeGreaterThan(4)
      }
    }
  })

  it('follows a JS copy of the Rack module through button presses', async () => {
    const { engine } = await load(desc)
    engine.setControl(VARY, 1)
    const presses = []
    const outs = [[], []]
    const ins = [[], []]
    for (let b = 0; b < 1000; b++) {
      if (b % 200 === 5) {
        press(engine, TRIG1)
        presses.push(b * BLOCK)
      }
      const jacks = engine.process()
      jacks.forEach(({ buf }, j) => outs[j].push(...buf))
      engine.inputs.forEach(({ buf }, j) => ins[j].push(...buf))
    }
    const ref = rackReference({ attack: 0.1, release: 0.3, vary: 1, ins, presses, sampleRate: SR })
    expect(worstDiff(outs[ENV1], ref[ENV1])).toBeLessThan(1e-3)
    expect(activeRuns(outs[ENV1]).length).toBe(presses.length)
  })

  it('starts envelope 1 on the button or F1, and envelope 2 only on F3', async () => {
    const byButton = await dual({ seconds: 0.01 })
    press(byButton.engine, TRIG1)
    let outs = renderJacks(byButton.engine, 0.3).outs
    expect(Math.max(...outs[ENV1])).toBe(10)
    expect(Math.max(...outs[ENV2])).toBe(0)

    const byF1 = await dual({ sources: [['trigger']], seconds: 0.01 })
    byF1.engine.fire(F1)
    outs = renderJacks(byF1.engine, 0.3).outs
    expect(Math.max(...outs[ENV1])).toBe(10)
    expect(Math.max(...outs[ENV2])).toBe(0)

    const byF3 = await dual({ sources: [null, ['trigger']], seconds: 0.01 })
    byF3.engine.fire(F3)
    outs = renderJacks(byF3.engine, 0.3).outs
    expect(Math.max(...outs[ENV1])).toBe(0)
    expect(Math.max(...outs[ENV2])).toBe(10)
  })

  it('takes the attack and release times from the knobs, at 48000 and 44100 Hz', async () => {
    for (const sampleRate of [48000, 44100]) {
      for (const [attack, release] of [
        [0.25, 0.5],
        [0.5, 0.25],
        [0, 0],
      ]) {
        const { engine } = await dual({ attack, release, sampleRate, seconds: 0.01 })
        press(engine, TRIG1)
        const out = renderJacks(engine, 2.5).outs[ENV1]
        const [[start, end]] = activeRuns(out)
        const peak = out.indexOf(10)
        const label = `${sampleRate} Hz, attack ${attack} release ${release}`
        // The attack ends on the peak; the release ends at 0 V. The phase
        // sums dt / time in floats, so allow 0.1% of rounding and 3 samples
        // for the edges of each run.
        const near = (got, want) => expect(Math.abs(got - want), label).toBeLessThan(0.001 * want + 3 / sampleRate)
        near((peak - start) / sampleRate, segmentSeconds(attack))
        near((end - peak) / sampleRate, segmentSeconds(release))
      }
    }
    // The firmware's range: about 40 ms at the left of the knob.
    expect(segmentSeconds(0)).toBeCloseTo(0.04, 3)
  })

  it('varies each envelope length by up to the Variation amount, and the two envelopes apart', async () => {
    // A 60 BPM clock on both inputs: one trigger a second.
    const lengths = async (vary) => {
      const { engine } = await load(desc)
      engine.setControl(ATTACK, 0.3)
      engine.setControl(RELEASE, 0.3)
      engine.setControl(VARY, vary)
      engine.setBpm(60)
      engine.setSource(F1, 'clock')
      engine.setSource(F3, 'clock')
      const { outs } = renderJacks(engine, 9)
      return [ENV1, ENV2].map((j) => activeRuns(outs[j]).map(([a, b]) => (b - a) / SR))
    }
    const base = 2 * segmentSeconds(0.3)
    // Variation scale at knob 0.3: (1 - 0.3) * 0.6 + 0.2.
    const amount = 0.62
    const still = await lengths(0)
    for (const runs of still) for (const len of runs) expect(Math.abs(len - base)).toBeLessThan(3 / SR)
    const varied = await lengths(1)
    for (const runs of varied) {
      expect(runs.length).toBe(8)
      for (const len of runs) {
        expect(len).toBeGreaterThan(base * (1 - amount))
        expect(len).toBeLessThan(base * (1 + amount))
      }
      expect(span(runs)).toBeGreaterThan(0.2 * base)
    }
    // Each envelope draws its own variation.
    expect(worstDiff(varied[0], varied[1])).toBeGreaterThan(0.05 * base)
  })

  it('restarts from the present level on a trigger in the release, not from 0 V', async () => {
    const { engine } = await dual({ attack: 0.2, release: 0.7, sources: [['trigger']], seconds: 0.01 })
    engine.fire(F1)
    const first = renderJacks(engine, 0.5).outs[ENV1]
    engine.fire(F1)
    const second = renderJacks(engine, 0.2).outs[ENV1]
    const before = first[first.length - 1]
    expect(before).toBeGreaterThan(1)
    expect(before).toBeLessThan(9)
    // One block of 128 samples passes before the trigger reaches the wasm.
    expect(Math.min(...second)).toBeGreaterThan(before - 0.2)
    expect(Math.max(...second)).toBe(10)
  })

  it('lights the LED with envelope 1', async () => {
    const { engine } = await dual({ sources: [null, ['clock']], seconds: 0.01 })
    press(engine, TRIG1)
    let brightest = 0
    for (let b = 0; b < 400; b++) {
      const v = engine.process()[ENV1].buf[BLOCK - 1]
      expect(engine.lights()[0]).toBeCloseTo(v / 10, 6)
      brightest = Math.max(brightest, engine.lights()[0])
    }
    expect(brightest).toBeGreaterThan(0.9)
  })

  it('stays inside 0..10 V with no NaN at every knob extreme', async () => {
    for (const attack of [0, 1]) {
      for (const release of [0, 1]) {
        for (const vary of [0, 1]) {
          const sources = [
            ['clock', { width: 1 }],
            ['lfo', { rate: 7, level: 5, shape: 3 }],
          ]
          const { outs } = await dual({ attack, release, vary, sources, seconds: 2 })
          outs.forEach((out, j) =>
            expect(
              out.every((v) => Number.isFinite(v) && v >= 0 && v <= 10),
              `attack ${attack} release ${release} vary ${vary}, output ${j}`,
            ).toBe(true),
          )
        }
      }
    }
  })

  it('ignores a NaN on F1 and F3, and recovers', async () => {
    const nan = ['voltage', { volts: NaN }]
    const { engine, outs } = await dual({ sources: [nan, nan], seconds: 0.2 })
    for (const out of outs) expect(out.every((v) => v === 0)).toBe(true)
    engine.setSource(F1, 'clock')
    engine.setSource(F3, 'clock')
    const after = renderJacks(engine, 1.2).outs
    for (const out of after) {
      expect(out.every((v) => Number.isFinite(v))).toBe(true)
      expect(Math.max(...out)).toBe(10)
    }
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod1-logic-pair'))('mod1-logic-pair behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-logic-pair')
  const [MODE, OFFSET_A, OFFSET_B] = [0, 1, 2]
  const [F1, F2] = [0, 1]
  const [OUT_A, OUT_B] = [0, 1]
  // A knob position in the middle of each of the six modes (sc::select6).
  const MODES = { and: 0.05, or: 0.2, xor: 0.4, compare: 0.6, maxMin: 0.8, flipFlop: 0.95 }

  async function logic({ mode = 0, offsetA = 0, offsetB = 0, sources = [], seconds = 1, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(MODE, mode)
    engine.setControl(OFFSET_A, offsetA)
    engine.setControl(OFFSET_B, offsetB)
    sources.forEach((s, i) => s && engine.setSource(i, s[0], s[1]))
    return { engine, ...renderJacks(engine, seconds) }
  }

  // Fixed volts on both inputs; returns the last sample of each output.
  async function levels(mode, a, b) {
    const { outs } = await logic({
      mode,
      sources: [
        ['voltage', { volts: a }],
        ['voltage', { volts: b }],
      ],
      seconds: 0.02,
    })
    return outs.map((out) => out[out.length - 1])
  }

  // sc::select6: the firmware's thresholds 102, 308, 514, 720, 926 of 1023.
  const select6 = (v) => [102, 308, 514, 720, 926].filter((t) => v > f(t / 1023)).length

  // A JS Schmitt trigger at the Rack module's 2 V and 2.5 V thresholds, read
  // with isHigh().
  function levelSchmitt() {
    let state = 'unset'
    return (x) => {
      if (state === 'low' && x >= 2.5) state = 'high'
      else if (state === 'high' && x <= 2) state = 'low'
      else if (state === 'unset' && x >= 2.5) state = 'high'
      else if (state === 'unset' && x <= 2) state = 'low'
      return state === 'high'
    }
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-logic-pair.cpp) with the core's select6 and LogicPairCore::step
  // (LogicPairCore.h). It returns the F3 and F4 volts per sample.
  function rackReference({ mode, offsetA, offsetB, ins }) {
    const m = select6(f(mode))
    const schmittA = levelSchmitt()
    const schmittB = levelSchmitt()
    let flipA = false
    let flipB = false
    let lastA = false
    let lastB = false
    let primed = false
    const n = ins[F1].length
    const outs = [new Float64Array(n), new Float64Array(n)]
    for (let s = 0; s < n; s++) {
      const combinedA = f(f(f(offsetA) * 5) + ins[F1][s])
      const combinedB = f(f(f(offsetB) * 5) + ins[F2][s])
      const a = schmittA(combinedA)
      const b = schmittB(combinedB)
      const valA = rackClamp(f(combinedA / 5), 0, 1)
      const valB = rackClamp(f(combinedB / 5), 0, 1)
      // The first step takes the input levels as the edge memory.
      if (!primed) {
        lastA = a
        lastB = b
        primed = true
      }
      let outA = 0
      let outB = 0
      if (m === 0) [outA, outB] = [a && b, !(a && b)]
      else if (m === 1) [outA, outB] = [a || b, !(a || b)]
      else if (m === 2) [outA, outB] = [a !== b, a === b]
      else if (m === 3) [outA, outB] = [valA > valB, valB > valA]
      else if (m === 4) [outA, outB] = valA >= valB ? [valA, valB] : [valB, valA]
      else {
        if (a && !lastA) flipA = !flipA
        if (b && !lastB) flipB = !flipB
        ;[outA, outB] = [flipA, flipB]
      }
      lastA = a
      lastB = b
      outs[OUT_A][s] = f(Number(outA) * 10)
      outs[OUT_B][s] = f(Number(outB) * 10)
    }
    return outs
  }

  it('describes two 0..10 V gate outputs and two gate inputs, both on the clock', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([
      ['F3', 'gate', [0, 10]],
      ['F4', 'gate', [0, 10]],
    ])
    expect(desc.inputs.map((j) => [j.short, j.kind])).toEqual([
      ['F1', 'gate'],
      ['F2', 'gate'],
    ])
    // A new bench starts both inputs on the clock, so AND and NAND move at
    // once.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['clock', 'clock'])
    expect(defaultMonitor(desc.outputs)).toBe(desc.outputs[OUT_A].index)
  })

  it('maps the Mode knob to the six modes at the firmware thresholds', () => {
    expect(Object.values(MODES).map(select6)).toEqual([0, 1, 2, 3, 4, 5])
  })

  it('matches a JS copy of the Rack module in every mode, at 48000 and 44100 Hz', async () => {
    const clock = ['clock', { width: 30 }]
    const lfo = ['lfo', { rate: 1.3, level: 5, shape: 0 }]
    for (const sampleRate of [48000, 44100]) {
      for (const mode of [...Object.values(MODES), 0, 1, f(102 / 1023), f(926 / 1023)]) {
        for (const [offsetA, offsetB, sources] of [
          [0, 0.4, [clock, lfo]],
          [0.3, 0.55, [clock, lfo]],
          [0.45, 0, [lfo, clock]],
        ]) {
          const c = { mode, offsetA, offsetB, sources }
          const { outs, ins } = await logic({ ...c, sampleRate, seconds: 2 })
          const ref = rackReference({ ...c, ins })
          for (const j of [OUT_A, OUT_B]) {
            expect(worstDiff(outs[j], ref[j]), `${sampleRate} Hz, output ${j}, ${JSON.stringify(c)}`).toBeLessThan(1e-6)
          }
        }
      }
    }
  })

  it('gives each gate mode its truth table with 5 V gates', async () => {
    const table = {
      and: [
        [0, 10],
        [0, 10],
        [0, 10],
        [10, 0],
      ],
      or: [
        [0, 10],
        [10, 0],
        [10, 0],
        [10, 0],
      ],
      xor: [
        [0, 10],
        [10, 0],
        [10, 0],
        [0, 10],
      ],
    }
    for (const [name, rows] of Object.entries(table)) {
      const got = []
      for (const [a, b] of [
        [0, 0],
        [0, 5],
        [5, 0],
        [5, 5],
      ])
        got.push(await levels(MODES[name], a, b))
      expect(got, name).toEqual(rows)
    }
  })

  it('compares the two levels, and passes the larger and smaller in max/min', async () => {
    expect(await levels(MODES.compare, 1.5, 3.5)).toEqual([0, 10])
    expect(await levels(MODES.compare, 3.5, 1.5)).toEqual([10, 0])
    expect(await levels(MODES.compare, 2.5, 2.5)).toEqual([0, 0])
    // 5 V on an input is full scale, as on the MOD1 ADC, and full scale is
    // 10 V out.
    const [max, min] = await levels(MODES.maxMin, 2.5, 5)
    expect(max).toBeCloseTo(10, 5)
    expect(min).toBeCloseTo(5, 5)
    // Each level clamps to the 0..5 V input range.
    expect(await levels(MODES.maxMin, 12, -2)).toEqual([10, 0])
    // Two inputs above full scale are equal levels.
    expect(await levels(MODES.compare, 6, 9)).toEqual([0, 0])
  })

  it('toggles each flip-flop output on each rising edge of its input', async () => {
    // A 120 BPM clock on F1: gates start at 0, 0.5, 1 and 1.5 s. The gate at
    // 0 s is already high at the first step, so it does not toggle. The
    // gates at 0.5, 1 and 1.5 s do.
    const { outs } = await logic({ mode: MODES.flipFlop, sources: [['clock']], seconds: 1.75 })
    // Times rounded to 10 ms: the bench clock's edges can land one sample
    // late.
    const at = (edges) => edges.map((i) => Math.round((i / SR) * 100) / 100)
    expect(outs[OUT_A][0]).toBe(0)
    expect(at(risingEdges(outs[OUT_A]))).toEqual([0.5, 1.5])
    expect(at(risingEdges(outs[OUT_A].map((v) => 10 - v)))).toEqual([1])
    expect(outs[OUT_B].every((v) => v === 0)).toBe(true)
  })

  it('turns a gate on at 2.5 V and off at 2 V', async () => {
    // OR mode with B at 0 V: output A shows the state of input A.
    const { engine } = await logic({ mode: MODES.or, sources: [['voltage', { volts: 0 }]], seconds: 0.01 })
    const stateAt = (volts) => {
      engine.setSource(F1, 'voltage', { volts })
      const out = renderJacks(engine, 0.01).outs[OUT_A]
      return out[out.length - 1]
    }
    expect([2.4, 2.5, 2.6, 2.1, 2, 2.4].map(stateAt)).toEqual([0, 10, 10, 10, 0, 0])
    // AND mode with the same voltage on both inputs, from a new module.
    expect(await levels(MODES.and, 2.4, 2.4)).toEqual([0, 10])
    expect(await levels(MODES.and, 2.6, 2.6)).toEqual([10, 0])
  })

  it('adds 0..5 V from each offset knob to its input', async () => {
    // AND mode with both inputs Off: only the knobs make the gates.
    const and = async (offsetA, offsetB) => (await logic({ mode: MODES.and, offsetA, offsetB, seconds: 0.02 })).outs
    expect((await and(1, 1))[OUT_A].every((v) => v === 10)).toBe(true)
    expect((await and(0, 0))[OUT_A].every((v) => v === 0)).toBe(true)
    expect((await and(0.7, 0.7))[OUT_A].every((v) => v === 10)).toBe(true)
    expect((await and(0.7, 0.3))[OUT_A].every((v) => v === 0)).toBe(true)
    // Half of the knob is 2.5 V, the gate threshold.
    expect((await and(0.5, 0.5))[OUT_A].every((v) => v === 10)).toBe(true)
    expect((await and(0.45, 0.45))[OUT_A].every((v) => v === 0)).toBe(true)
    // In max/min the offset is a level: 0.35 is 1.75 V, plus 1 V on F1.
    // 2.75 V of the 5 V input range is 5.5 V out.
    const { outs } = await logic({ mode: MODES.maxMin, offsetA: 0.35, sources: [['voltage', { volts: 1 }]] })
    expect(outs[OUT_A][100]).toBeCloseTo(5.5, 5)
  })

  it('lights the LED with output A', async () => {
    const { engine } = await logic({ mode: MODES.maxMin, sources: [['lfo', { level: 5 }]], seconds: 0.01 })
    let brightest = 0
    for (let b = 0; b < 400; b++) {
      const v = engine.process()[OUT_A].buf[BLOCK - 1]
      expect(engine.lights()[0]).toBeCloseTo(v / 10, 6)
      brightest = Math.max(brightest, engine.lights()[0])
    }
    expect(brightest).toBeGreaterThan(0.4)
  })

  it('stays inside 0..10 V with no NaN in every mode at every knob and CV extreme', async () => {
    for (const mode of Object.values(MODES)) {
      for (const offset of [0, 1]) {
        for (const volts of [-5, 10]) {
          const sources = [
            ['voltage', { volts }],
            ['lfo', { rate: 20, level: 5, shape: 3 }],
          ]
          const { outs } = await logic({ mode, offsetA: offset, offsetB: 1 - offset, sources, seconds: 0.5 })
          outs.forEach((out, j) =>
            expect(
              out.every((v) => Number.isFinite(v) && v >= 0 && v <= 10),
              `mode ${mode} offset ${offset} volts ${volts}, output ${j}`,
            ).toBe(true),
          )
        }
      }
    }
  })

  it('reads a NaN on F1 as the top of the range, as Rack clamp() does, and recovers', async () => {
    const nan = ['voltage', { volts: NaN }]
    // max/min: a NaN level clamps to 1, so output A is 10 V.
    expect(await levels(MODES.maxMin, NaN, 3)).toEqual([10, expect.closeTo(6, 5)])
    // A NaN never changes a gate state, so AND stays low.
    const { engine, outs } = await logic({ mode: MODES.and, sources: [nan, ['clock']], seconds: 0.5 })
    expect(outs[OUT_A].every((v) => v === 0)).toBe(true)
    engine.setSource(F1, 'clock')
    const after = renderJacks(engine, 1).outs[OUT_A]
    expect(span(after)).toBe(10)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod1-random-cv'))('mod1-random-cv behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-random-cv')
  const [STEPS, LEVEL, PROB, RESEED] = [0, 1, 2, 3]
  const [CLOCK, RESEED_IN] = [0, 1]
  const [CV, GATE] = [0, 1]
  // A knob position in the middle of each step count (sc::select6).
  const STEP_KNOB = { 3: 0.05, 4: 0.2, 5: 0.4, 8: 0.6, 16: 0.8, 32: 0.95 }
  // 600 BPM: one counted clock edge every 0.1 s, the first at 0.1 s.
  const BPM = 600

  async function randomCv({
    steps = 0.5,
    level = 1,
    prob = 0.5,
    sources = [['clock']],
    bpm = BPM,
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setBpm(bpm)
    engine.setControl(STEPS, steps)
    engine.setControl(LEVEL, level)
    engine.setControl(PROB, prob)
    sources.forEach((s, i) => s && engine.setSource(i, s[0], s[1]))
    return { engine, ...renderJacks(engine, seconds) }
  }

  const select6 = (v) => [102, 308, 514, 720, 926].filter((t) => v > f(t / 1023)).length

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-random-cv.cpp) with the core's randomCvMapParams and RandomCvCore
  // (RandomCvCore.h), its xorshift32 generator included: the Rack module
  // seeds it with 0xDEADBEEF, so the copy follows the random pattern too.
  // `presses` holds the samples where the Reseed button acts. It returns the
  // F3 and F4 volts per sample.
  function rackReference({ steps, level, prob, ins, presses = [], sampleRate }) {
    const dt = f(1 / sampleRate)
    const next = xorshift32(0xdeadbeef)
    const cvValues = new Array(32)
    const trigValues = new Array(32)
    const fill = () => {
      for (let i = 0; i < 32; i++) {
        cvValues[i] = next() & 0xff
        trigValues[i] = next() & 0xff
      }
    }
    fill()
    let step = 0
    let total = 8
    let currentCv = 0
    let currentGate = false
    const randomize = () => {
      fill()
      step = 0
      currentCv = 0
      currentGate = false
    }
    const totalSteps = [3, 4, 5, 8, 16, 32][select6(f(steps))]
    const clockTrig = rackSchmitt()
    const reseedTrig = rackSchmitt()
    let remaining = 0
    const n = ins[CLOCK].length
    const outs = [new Float64Array(n), new Float64Array(n)]
    for (let s = 0; s < n; s++) {
      if (reseedTrig(ins[RESEED_IN][s])) randomize()
      if (presses.includes(s)) randomize()
      const clockRose = clockTrig(ins[CLOCK][s])
      if (clockRose) {
        if (totalSteps !== total) {
          if (step >= totalSteps) step %= totalSteps
          total = totalSteps
        }
        step = (step + 1) % total
        currentCv = f(cvValues[step] / 255)
        currentGate = f(trigValues[step] / 255) < f(prob)
      }
      const cv = f(currentCv * f(level))
      if (clockRose && currentGate && f(0.002) > remaining) remaining = f(0.002)
      let high = false
      if (remaining > 0) {
        remaining = f(remaining - dt)
        high = true
      }
      outs[CV][s] = f(cv * 10)
      outs[GATE][s] = high ? 10 : 0
    }
    return outs
  }

  // The CV of each step: the output just before each counted clock edge.
  const stepValues = (out, sampleRate = SR, bpm = BPM) => {
    const period = Math.round((60 / bpm) * sampleRate)
    const values = []
    for (let i = 2 * period - 1; i < out.length; i += period) values.push(out[i])
    return values
  }

  it('describes a 0..10 V CV and a 0..10 V gate, with the clock on F1', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([
      ['F3', 'cv', [0, 10]],
      ['F4', 'gate', [0, 10]],
    ])
    expect(desc.inputs.map((j) => [j.short, j.kind])).toEqual([
      ['F1', 'trigger'],
      ['F2', 'trigger'],
    ])
    // The clock steps the loop at once; the Reseed button serves F2's job.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['clock', 'off'])
    expect(desc.controls[RESEED].type).toBe('button')
    expect(defaultMonitor(desc.outputs)).toBe(desc.outputs[CV].index)
  })

  it('holds 0 V with every source off', async () => {
    const { outs } = await randomCv({ sources: [] })
    for (const out of outs) expect(out.every((v) => v === 0)).toBe(true)
  })

  it('matches a JS copy of the Rack module sample for sample, at 48000 and 44100 Hz', async () => {
    const cases = [
      { steps: 0.5, level: 1, prob: 0.5 },
      { steps: STEP_KNOB[3], level: 0.37, prob: 1 },
      { steps: STEP_KNOB[32], level: 0.8, prob: 0.2 },
      // A square LFO on F2 reseeds the pattern every 0.7 s.
      { steps: STEP_KNOB[5], level: 1, prob: 0.7, sources: [['clock'], ['lfo', { rate: 1.4, level: 5, shape: 3 }]] },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { outs, ins } = await randomCv({ ...c, sampleRate, seconds: 4 })
        const ref = rackReference({ ...c, ins, sampleRate })
        for (const j of [CV, GATE]) {
          expect(worstDiff(outs[j], ref[j]), `${sampleRate} Hz, output ${j}, ${JSON.stringify(c)}`).toBe(0)
        }
        expect(span(outs[CV])).toBeGreaterThan(1)
      }
    }
  })

  it('follows a JS copy of the Rack module through Reseed button presses', async () => {
    const { engine } = await load(desc)
    engine.setBpm(BPM)
    engine.setSource(CLOCK, 'clock')
    const presses = []
    const outs = [[], []]
    const ins = [[], []]
    for (let b = 0; b < 1200; b++) {
      if (b % 300 === 150) {
        press(engine, RESEED)
        presses.push(b * BLOCK)
      }
      engine.process().forEach(({ buf }, j) => outs[j].push(...buf))
      engine.inputs.forEach(({ buf }, j) => ins[j].push(...buf))
    }
    const ref = rackReference({ steps: 0.5, level: 1, prob: 0.5, ins, presses, sampleRate: SR })
    expect(worstDiff(outs[CV], ref[CV])).toBe(0)
    expect(worstDiff(outs[GATE], ref[GATE])).toBe(0)
  })

  it('repeats its loop after the number of steps the Steps knob picks', async () => {
    for (const [steps, knob] of Object.entries(STEP_KNOB)) {
      const values = stepValues((await randomCv({ steps: knob, seconds: 0.1 * (2 * steps + 2) })).outs[CV])
      const n = Number(steps)
      expect(values.slice(n, 2 * n), `${steps} steps`).toEqual(values.slice(0, n))
      // The loop is not shorter: some step differs from the step after it.
      expect(new Set(values.slice(0, n)).size, `${steps} steps`).toBeGreaterThan(1)
    }
  })

  it('scales the CV with the Level knob', async () => {
    const full = (await randomCv({ level: 1, seconds: 2 })).outs[CV]
    const part = (await randomCv({ level: 0.25, seconds: 2 })).outs[CV]
    for (let i = 0; i < full.length; i += 997) expect(part[i]).toBeCloseTo(full[i] / 4, 5)
    expect(Math.max(...full)).toBeGreaterThan(8)
    expect((await randomCv({ level: 0, seconds: 2 })).outs[CV].every((v) => v === 0)).toBe(true)
  })

  it('fires the gate on more steps as Gate probability rises', async () => {
    const gates = async (prob) =>
      risingEdges((await randomCv({ steps: STEP_KNOB[32], prob, seconds: 6.45 })).outs[GATE]).length
    expect(await gates(0)).toBe(0)
    const half = await gates(0.5)
    expect(half).toBeGreaterThan(15)
    expect(half).toBeLessThan(49)
    // At 1 a step fires unless its stored value is 255 (the firmware's < test).
    expect(await gates(1)).toBeGreaterThan(60)
    expect(await gates(1)).toBeLessThanOrEqual(64)
  })

  it('fires each gate as 10 V for 2 ms on the clock edge, at 48000 and 44100 Hz', async () => {
    for (const sampleRate of [48000, 44100]) {
      // 0.95 s: the last gate ends inside the render.
      const { outs, ins } = await randomCv({ prob: 1, sampleRate, seconds: 0.95 })
      expect(outs[GATE].every((v) => v === 0 || v === 10)).toBe(true)
      const edges = risingEdges(outs[GATE])
      expect(edges.length).toBeGreaterThan(5)
      const clockEdges = risingEdges(ins[CLOCK])
      for (const e of edges) {
        expect(clockEdges, `${sampleRate} Hz`).toContain(e)
        let len = 0
        while (outs[GATE][e + len] === 10) len++
        expect(len, `${sampleRate} Hz`).toBeGreaterThanOrEqual(Math.floor(0.002 * sampleRate))
        expect(len, `${sampleRate} Hz`).toBeLessThanOrEqual(Math.ceil(0.002 * sampleRate) + 1)
      }
    }
  })

  it('makes a new loop and starts it again on the button or a trigger at F2', async () => {
    const loopAfter = async (reseed) => {
      const { engine } = await randomCv({ steps: STEP_KNOB[8], seconds: 0.05, sources: [['clock'], ['trigger']] })
      reseed(engine)
      return stepValues(renderJacks(engine, 1).outs[CV]).slice(0, 8)
    }
    const plain = await loopAfter(() => {})
    const byButton = await loopAfter((engine) => press(engine, RESEED))
    const byJack = await loopAfter((engine) => engine.fire(RESEED_IN))
    expect(byButton).not.toEqual(plain)
    // Both reseeds draw the same next pattern from the core's generator.
    expect(byJack).toEqual(byButton)
  })

  it('lights the LED with the CV', async () => {
    const { engine } = await randomCv({ seconds: 0.01 })
    let brightest = 0
    for (let b = 0; b < 400; b++) {
      const v = engine.process()[CV].buf[BLOCK - 1]
      expect(engine.lights()[0]).toBeCloseTo(v / 10, 6)
      brightest = Math.max(brightest, engine.lights()[0])
    }
    expect(brightest).toBeGreaterThan(0.5)
  })

  it('stays inside 0..10 V with no NaN at every knob extreme', async () => {
    for (const steps of [0, 1]) {
      for (const level of [0, 1]) {
        for (const prob of [0, 1]) {
          const sources = [
            ['clock', { width: 1 }],
            ['lfo', { rate: 3, level: 5, shape: 3 }],
          ]
          const { outs } = await randomCv({ steps, level, prob, sources, bpm: 2400, seconds: 2 })
          outs.forEach((out, j) =>
            expect(
              out.every((v) => Number.isFinite(v) && v >= 0 && v <= 10),
              `steps ${steps} level ${level} prob ${prob}, output ${j}`,
            ).toBe(true),
          )
        }
      }
    }
  })

  it('ignores a NaN on F1 and F2, and recovers', async () => {
    const nan = ['voltage', { volts: NaN }]
    const { engine, outs } = await randomCv({ sources: [nan, nan], seconds: 0.3 })
    for (const out of outs) expect(out.every((v) => v === 0)).toBe(true)
    engine.setSource(CLOCK, 'clock')
    engine.setSource(RESEED_IN, 'off')
    const after = renderJacks(engine, 1).outs
    expect(after.every((out) => out.every((v) => Number.isFinite(v)))).toBe(true)
    expect(span(after[CV])).toBeGreaterThan(3)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod1-random-lag'))('mod1-random-lag behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-random-lag')
  const [RATE, BIAS, CHAOS, GRAVITY] = [0, 1, 2, 3]
  const [F1, F3] = [0, 1]
  // Output positions in the JSON list. The main walk comes first, so the
  // bench monitors it by default.
  const [MAIN, LAGGED] = [0, 1]

  async function lag({
    rate = 0.3,
    bias = 0.5,
    chaos = 0.5,
    gravity = 0,
    sources = [],
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(RATE, rate)
    engine.setControl(BIAS, bias)
    engine.setControl(CHAOS, chaos)
    engine.setControl(GRAVITY, gravity)
    sources.forEach((s, i) => s && engine.setSource(i, s[0], s[1]))
    return { engine, ...renderJacks(engine, seconds) }
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-random-lag.cpp) with the core's randomLagMapParams and
  // RandomLagCore (RandomLagCore.h), its xorshift32 generator included: the
  // core seeds it with 0xdeadbeef, so the copy follows the random walk too.
  // It returns the F4 and F2 volts per sample, in the JSON order.
  function rackReference({ rate, bias, chaos, gravity, ins, sampleRate }) {
    const dt = f(1 / sampleRate)
    const next = xorshift32(0xdeadbeef)
    const randF11 = () => {
      const top = next() >>> 16
      return f((top >= 32768 ? top - 65536 : top) / 32768)
    }
    const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x)
    const rateStep = f(f(0.001) * f(Math.pow(f(f(0.1) / f(0.001)), clamp01(f(rate)))))
    const biasV = f(f(clamp01(f(bias)) * f(0.8)) - f(0.4))
    const loopFactor = f(2000 * dt)
    const gravityPull = f(Math.pow(f(0.99), loopFactor))
    const stepScale = f(Math.sqrt(loopFactor))
    let walk = f(0.5)
    let lagged = f(0.5)
    const n = ins[F1].length
    const outs = [new Float64Array(n), new Float64Array(n)]
    for (let s = 0; s < n; s++) {
      const lagCV = rackClamp(f(ins[F1][s] / 5), 0, 1)
      const cv3 = rackClamp(f(ins[F3][s] / 5), 0, 1)
      const depth = clamp01(f(clamp01(f(chaos)) + clamp01(cv3)))
      const lagAmount = Math.min(f(0.9995), Math.max(f(0.98), f(f(0.9995) - f(clamp01(lagCV) * f(0.015)))))
      walk = f(walk + f(f(f(randF11() * depth) * rateStep) * stepScale))
      if (gravity) walk = f(walk * gravityPull)
      walk = clamp01(walk)
      const effLag = f(Math.pow(lagAmount, loopFactor))
      lagged = f(f(lagged * effLag) + f(walk * f(1 - effLag)))
      outs[MAIN][s] = f(clamp01(f(walk + biasV)) * 10)
      outs[LAGGED][s] = f(clamp01(f(lagged + biasV)) * 10)
    }
    return outs
  }

  const meanGap = (a, b) => mean(a.map((v, i) => Math.abs(v - b[i])))

  it('describes the main walk and the lagged walk, both 0..10 V, and two CV inputs', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([
      ['F4', 'cv', [0, 10]],
      ['F2', 'cv', [0, 10]],
    ])
    expect(desc.inputs.map((j) => [j.short, j.kind])).toEqual([
      ['F1', 'cv'],
      ['F3', 'cv'],
    ])
    // The walk runs on its own, so both inputs start Off.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['off', 'off'])
    expect(defaultMonitor(desc.outputs)).toBe(desc.outputs[MAIN].index)
    const latch = desc.controls[GRAVITY]
    expect(latch.type).toBe('latch')
    expect(controlText(latch, 0)).toBe('Random walk')
    expect(controlText(latch, 1)).toBe('Gravity')
  })

  it('matches a JS copy of the Rack module within 1 mV, at 48000 and 44100 Hz', async () => {
    const cases = [
      { rate: 0.3, bias: 0.5, chaos: 0.5, gravity: 0 },
      { rate: 1, bias: 0.7, chaos: 1, gravity: 0 },
      { rate: 0.8, bias: 0.2, chaos: 0.6, gravity: 1 },
      // LFOs on both CV inputs.
      {
        rate: 0.6,
        bias: 0.5,
        chaos: 0.1,
        gravity: 0,
        sources: [
          ['lfo', { rate: 0.5, level: 5 }],
          ['lfo', { rate: 0.3, level: 5, shape: 1 }],
        ],
      },
      // Half of the 5 V range on F1: a lagCV of 0.5.
      { rate: 0.7, bias: 0.5, chaos: 0.5, gravity: 0, sources: [['voltage', { volts: 2.5 }]] },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { outs, ins } = await lag({ ...c, sampleRate, seconds: 3 })
        const ref = rackReference({ ...c, ins, sampleRate })
        for (const j of [MAIN, LAGGED]) {
          expect(worstDiff(outs[j], ref[j]), `${sampleRate} Hz, output ${j}, ${JSON.stringify(c)}`).toBeLessThan(1e-3)
        }
        expect(span(outs[MAIN])).toBeGreaterThan(0.3)
      }
    }
  })

  it('walks faster with Rate and with Chaos, and stands still at Chaos 0', async () => {
    const main = async (opts) => (await lag({ ...opts, seconds: 3 })).outs[MAIN]
    expect(travel(await main({ rate: 0.6 }))).toBeGreaterThan(2.5 * travel(await main({ rate: 0.3 })))
    expect(travel(await main({ chaos: 1 }))).toBeGreaterThan(2.5 * travel(await main({ chaos: 0.25 })))
    expect((await main({ chaos: 0 })).every((v) => v === 5)).toBe(true)
  })

  it('adds the F3 CV to Chaos, 5 V for the whole range', async () => {
    const byKnob = (await lag({ chaos: 1, seconds: 2 })).outs
    const byCv = (await lag({ chaos: 0, sources: [null, ['voltage', { volts: 5 }]], seconds: 2 })).outs
    expect(worstDiff(byCv[MAIN], byKnob[MAIN])).toBe(0)
    expect(worstDiff(byCv[LAGGED], byKnob[LAGGED])).toBe(0)
  })

  it('shifts both outputs with Bias, 8 V over the knob', async () => {
    const mid = (await lag({ rate: 0.6, seconds: 2 })).outs
    const high = (await lag({ rate: 0.6, bias: 0.75, seconds: 2 })).outs
    for (const j of [MAIN, LAGGED]) {
      const shifted = mid[j].map((v) => Math.min(10, v + 2))
      expect(worstDiff(high[j], shifted), `output ${j}`).toBeLessThan(1e-4)
    }
  })

  it('makes F2 follow F4 closely with 5 V on F1, and loosely with 0 V', async () => {
    const withF1At = async (volts) => {
      const { outs } = await lag({ rate: 0.7, sources: [['voltage', { volts }]], seconds: 4 })
      return { gap: meanGap(outs[MAIN], outs[LAGGED]), out: outs[LAGGED] }
    }
    const tight = await withF1At(5)
    const half = await withF1At(2.5)
    const loose = await withF1At(0)
    // 0 V on F1 is a lag of about 1 s; 5 V is about 32 ms.
    expect(loose.gap).toBeGreaterThan(0.5)
    expect(tight.gap).toBeLessThan(loose.gap / 2.5)
    // 5 V is the top of the range, as on the MOD1 ADC: more volts change
    // nothing, and 2.5 V is between the two ends.
    expect(worstDiff((await withF1At(10)).out, tight.out)).toBe(0)
    expect(half.gap).toBeGreaterThan(tight.gap * 1.2)
    expect(half.gap).toBeLessThan(loose.gap / 1.2)
  })

  it('maps 0..5 V on F1 to the lag range, with 2.5 V in the middle', async () => {
    // The follower is lagged = lagged * e + walk * (1 - e), so a least-squares
    // fit of the two outputs gives e. The firmware's lag amount is e for one
    // 0.5 ms loop: 0.9995 with no CV, less 0.015 for a full-scale CV.
    const lagAmount = async (volts) => {
      const { outs } = await lag({ rate: 0.7, sources: [['voltage', { volts }]], seconds: 4 })
      const [walk, lagged] = [outs[MAIN], outs[LAGGED]]
      let num = 0
      let den = 0
      for (let i = 1; i < walk.length; i++) {
        const before = lagged[i - 1] - walk[i]
        num += (lagged[i] - walk[i]) * before
        den += before * before
      }
      return Math.pow(num / den, SR / 2000)
    }
    expect(await lagAmount(0)).toBeCloseTo(0.9995, 3)
    expect(await lagAmount(2.5)).toBeCloseTo(0.992, 3)
    expect(await lagAmount(5)).toBeCloseTo(0.9845, 3)
    expect(await lagAmount(10)).toBeCloseTo(0.9845, 3)
  })

  it('pulls the walk back to 0 in Gravity mode', async () => {
    // Bias 0.5 adds nothing, so a walk at 0 is 0 V.
    const tail = async (gravity) => mean((await lag({ rate: 0.6, gravity, seconds: 3 })).outs[MAIN].subarray(SR))
    expect(await tail(1)).toBeLessThan(0.3)
    expect(await tail(0)).toBeGreaterThan(2)
  })

  it('lights the LED with the main walk', async () => {
    const { engine } = await lag({ rate: 0.8, seconds: 0.01 })
    for (let b = 0; b < 400; b++) {
      const v = engine.process()[MAIN].buf[BLOCK - 1]
      expect(engine.lights()[0]).toBeCloseTo(v / 10, 6)
    }
  })

  it('stays inside 0..10 V with no NaN at every knob and CV extreme', async () => {
    for (const rate of [0, 1]) {
      for (const bias of [0, 1]) {
        for (const chaos of [0, 1]) {
          for (const gravity of [0, 1]) {
            const sources = [
              ['lfo', { rate: 2, level: 5, shape: 3 }],
              ['lfo', { rate: 5, level: 5, shape: 3 }],
            ]
            const { outs } = await lag({ rate, bias, chaos, gravity, sources, seconds: 1 })
            outs.forEach((out, j) =>
              expect(
                out.every((v) => Number.isFinite(v) && v >= 0 && v <= 10),
                `rate ${rate} bias ${bias} chaos ${chaos} gravity ${gravity}, output ${j}`,
              ).toBe(true),
            )
          }
        }
      }
    }
  })

  it('reads a NaN on F1 or F3 as the top of its range, as Rack clamp() does', async () => {
    const nan = ['voltage', { volts: NaN }]
    const run = async (sources) => (await lag({ rate: 0.7, chaos: 0.2, sources, seconds: 1 })).outs
    const top = await run([
      ['voltage', { volts: 5 }],
      ['voltage', { volts: 5 }],
    ])
    const withNan = await run([nan, nan])
    for (const j of [MAIN, LAGGED]) expect(worstDiff(withNan[j], top[j])).toBe(0)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod1-tap-tempo'))('mod1-tap-tempo behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-tap-tempo')
  const [MULT, DIV1, DIV2, TAP] = [0, 1, 2, 3]
  const [F1, F2, F3, F4] = [0, 1, 2, 3]
  // A knob position in the middle of each rate factor
  // (sc::tapTempoFactorFromPot).
  const FACTOR_KNOB = { 1: 0.05, 2: 0.25, 3: 0.4, 4: 0.6, 8: 0.75, 16: 0.95 }

  // Run `blocks` blocks and tap the button before each block in `tapBlocks`.
  // Returns every output and the samples where each tap acts.
  function runTaps(engine, blocks, tapBlocks = []) {
    const outs = engine.outputs.map(() => new Float32Array(blocks * BLOCK))
    const taps = []
    for (let b = 0; b < blocks; b++) {
      if (tapBlocks.includes(b)) {
        press(engine, TAP)
        taps.push(b * BLOCK)
      }
      engine.process().forEach(({ buf }, j) => outs[j].set(buf, b * BLOCK))
    }
    return { outs, taps }
  }

  async function tap({ mult = 0, div1 = 0, div2 = 0, seconds = 1, tapBlocks = [], sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(MULT, mult)
    engine.setControl(DIV1, div1)
    engine.setControl(DIV2, div2)
    return { engine, ...runTaps(engine, Math.ceil((seconds * sampleRate) / BLOCK), tapBlocks) }
  }

  // sc::tapTempoFactorFromPot: the firmware's thresholds 170, 340, 510, 680,
  // 850 of 1023.
  const factor = (pot) => [1, 2, 3, 4, 8, 16][[170, 340, 510, 680, 850].filter((t) => pot >= f(t / 1023)).length]

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-tap-tempo.cpp) with the core's TapTempoCore (TapTempoCore.h). `taps`
  // holds the samples where the Tap tempo button acts. It returns the four
  // output volts per sample and the LED per sample.
  function rackReference({ mult, div1, div2, taps = [], n, sampleRate }) {
    const dt = f(1 / sampleRate)
    const tapIntervals = [0, 0, 0]
    let tapCount = 0
    let sinceTap = 0
    let period = f(0.5)
    let master = 0
    const divBeats = [0, 0]
    const subEdge = (prev, cur, k, wrapped) => wrapped || Math.trunc(f(cur * k)) !== Math.trunc(f(prev * k))
    const divBeat = (i, k) => {
      divBeats[i]++
      if (divBeats[i] < k) return false
      divBeats[i] = 0
      return true
    }
    const remaining = [0, 0, 0, 0]
    let beatRemaining = 0
    const pulse = (i, on, length) => {
      if (on && length > remaining[i]) remaining[i] = length
      if (remaining[i] > 0) {
        remaining[i] = f(remaining[i] - dt)
        return true
      }
      return false
    }
    const outs = [0, 1, 2, 3].map(() => new Float64Array(n))
    const led = new Float64Array(n)
    for (let s = 0; s < n; s++) {
      sinceTap = Math.min(60, f(sinceTap + dt))
      if (taps.includes(s)) {
        tapIntervals.shift()
        tapIntervals.push(sinceTap)
        sinceTap = 0
        tapCount = Math.min(4, tapCount + 1)
        if (tapCount === 4) {
          let avg = f(f(f(tapIntervals[0] + tapIntervals[1]) + tapIntervals[2]) / 3)
          if (avg < f(f(0.01) + f(0.001))) avg = f(f(0.01) + f(0.01))
          period = avg
          master = 0
          divBeats[0] = 0
          divBeats[1] = 0
        }
      }
      const inv = period > f(1e-6) ? f(1 / period) : 0
      const old = master
      master = f(master + f(dt * inv))
      let wrapped = false
      while (master >= 1) {
        master = f(master - 1)
        wrapped = true
      }
      const edges = [
        subEdge(old, master, 4, wrapped),
        subEdge(old, master, factor(f(mult)), wrapped),
        wrapped && divBeat(0, factor(f(div1))),
        wrapped && divBeat(1, factor(f(div2))),
      ]
      edges.forEach((e, i) => (outs[i][s] = pulse(i, e, f(0.001)) ? 10 : 0))
      if (wrapped && f(0.04) > beatRemaining) beatRemaining = f(0.04)
      if (beatRemaining > 0) {
        beatRemaining = f(beatRemaining - dt)
        led[s] = 1
      }
    }
    return { outs, led }
  }

  // The core sums dt / period in floats, so the master beat has a small
  // rounding error: about 2 samples per beat at 120 BPM (0.008%). The divide
  // outputs count beats and add no error of their own. Allow 0.02%.
  const expectTime = (got, want, label) => expect(Math.abs(got - want), label).toBeLessThan(0.0002 * want + 2 / SR)

  const spacings = (out, sampleRate = SR) => {
    const edges = risingEdges(out)
    return edges.slice(1).map((e, i) => (e - edges[i]) / sampleRate)
  }

  it('describes four 0..10 V gate outputs, no inputs and a Tap tempo button', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([
      ['F1', 'gate', [0, 10]],
      ['F2', 'gate', [0, 10]],
      ['F3', 'gate', [0, 10]],
      ['F4', 'gate', [0, 10]],
    ])
    expect(desc.inputs).toEqual([])
    expect(desc.controls[TAP].type).toBe('button')
    // The bench monitors the 4x clock, the fastest output at the defaults.
    expect(defaultMonitor(desc.outputs)).toBe(desc.outputs[F1].index)
  })

  it('runs at 120 BPM from the start: 4x on F1, the beat on F2, F3 and F4', async () => {
    const { outs } = await tap({ seconds: 2.1 })
    expect(risingEdges(outs[F1]).length).toBe(16)
    for (const s of spacings(outs[F1])) expect(s).toBeCloseTo(0.125, 4)
    for (const j of [F2, F3, F4]) {
      expect(risingEdges(outs[j]).length, `output ${j}`).toBe(4)
      for (const s of spacings(outs[j])) expect(s, `output ${j}`).toBeCloseTo(0.5, 4)
    }
  })

  it('matches a JS copy of the Rack module sample for sample, taps included, at 48000 and 44100 Hz', async () => {
    const cases = [
      { mult: 0, div1: 0, div2: 0 },
      // Taps 150 blocks apart, then knobs between factors.
      { mult: 0.4, div1: 0.6, div2: 0.25, tapBlocks: [100, 250, 400, 550] },
      // Taps that change speed, and taps two blocks apart (the core's
      // shortest period).
      { mult: 0.95, div1: 0.75, div2: 0.05, tapBlocks: [50, 120, 260, 300, 302, 304, 306] },
      // Knobs on the thresholds.
      { mult: f(170 / 1023), div1: f(850 / 1023), div2: f(510 / 1023), tapBlocks: [10, 70, 130, 190] },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { engine } = await load(desc, sampleRate)
        engine.setControl(MULT, c.mult)
        engine.setControl(DIV1, c.div1)
        engine.setControl(DIV2, c.div2)
        const blocks = Math.ceil((4 * sampleRate) / BLOCK)
        const outs = engine.outputs.map(() => new Float32Array(blocks * BLOCK))
        const lights = []
        const taps = []
        for (let b = 0; b < blocks; b++) {
          if ((c.tapBlocks ?? []).includes(b)) {
            press(engine, TAP)
            taps.push(b * BLOCK)
          }
          engine.process().forEach(({ buf }, j) => outs[j].set(buf, b * BLOCK))
          lights.push(engine.lights()[0])
        }
        const ref = rackReference({ ...c, taps, n: blocks * BLOCK, sampleRate })
        for (const j of [F1, F2, F3, F4]) {
          expect(worstDiff(outs[j], ref.outs[j]), `${sampleRate} Hz, output ${j}, ${JSON.stringify(c)}`).toBe(0)
        }
        // The LED shows the last sample of each block.
        expect(lights).toEqual(lights.map((_, b) => ref.led[b * BLOCK + BLOCK - 1]))
        expect(risingEdges(outs[F1]).length).toBeGreaterThan(10)
      }
    }
  })

  it('takes the tempo from four taps: the mean of the last three intervals', async () => {
    // Taps 150 blocks apart: 0.4 s.
    const { outs, taps } = await tap({ seconds: 3, tapBlocks: [30, 180, 330, 480] })
    const after = (out) => risingEdges(out).filter((e) => e > taps[3])
    const beats = after(outs[F2])
    expect(beats.length).toBeGreaterThanOrEqual(4)
    for (let i = 1; i < beats.length; i++) expectTime((beats[i] - beats[i - 1]) / SR, 0.4)
    // The fourth tap starts a new period: the next beat comes 0.4 s later.
    expectTime((beats[0] - taps[3]) / SR, 0.4)
    const quarters = after(outs[F1])
    for (let i = 1; i < quarters.length; i++) expectTime((quarters[i] - quarters[i - 1]) / SR, 0.1)
  })

  // A float total of seconds loses precision in minutes: at 48 kHz it runs
  // 46% fast after 256 s and stops after 512 s, and then four taps gave the
  // 20 ms minimum period. The core keeps only the time since the last tap.
  it('takes the tempo from four taps after 10 minutes of running', async () => {
    const { engine } = await load(desc)
    engine.process()
    runSilent(engine, 600)
    const { outs, taps } = runTaps(engine, Math.ceil((3 * SR) / BLOCK), [30, 180, 330, 480])
    const beats = risingEdges(outs[F2]).filter((e) => e > taps[3])
    expect(beats.length).toBeGreaterThanOrEqual(4)
    for (let i = 1; i < beats.length; i++) expectTime((beats[i] - beats[i - 1]) / SR, 0.4)
  })

  it('keeps 120 BPM after only three taps', async () => {
    const { outs } = await tap({ seconds: 3, tapBlocks: [30, 180, 330] })
    for (const s of spacings(outs[F2])) expect(s).toBeCloseTo(0.5, 4)
  })

  it('holds the period at 20 ms or more for taps closer than 11 ms', async () => {
    const { outs, taps } = await tap({ seconds: 1, tapBlocks: [10, 12, 14, 16] })
    const beats = risingEdges(outs[F2]).filter((e) => e > taps[3])
    for (let i = 1; i < beats.length; i++) expectTime((beats[i] - beats[i - 1]) / SR, 0.02)
  })

  it('multiplies the beat on F2 by 1, 2, 3, 4, 8 or 16', async () => {
    for (const [k, knob] of Object.entries(FACTOR_KNOB)) {
      const { outs } = await tap({ mult: knob, seconds: 1.6 })
      const gaps = spacings(outs[F2])
      expect(gaps.length, `x${k}`).toBe(3 * Number(k) - 1 + Math.floor(0.1 / (0.5 / k)))
      for (const s of gaps) expect(s, `x${k}`).toBeCloseTo(0.5 / k, 3)
    }
  })

  it('divides the beat on F3 and F4 by 1, 2, 3, 4, 8 or 16', async () => {
    for (const [k, knob] of Object.entries(FACTOR_KNOB)) {
      const { outs } = await tap({ div1: knob, div2: FACTOR_KNOB[1], seconds: 2 * 0.5 * k + 0.1 })
      const edges = risingEdges(outs[F3]).map((e) => e / SR)
      expect(edges.length, `/${k}`).toBe(2)
      expectTime(edges[0], 0.5 * k, `/${k}`)
      expectTime(edges[1] - edges[0], 0.5 * k, `/${k}`)
    }
    const { outs } = await tap({ div2: FACTOR_KNOB[3], seconds: 3.1 })
    expect(risingEdges(outs[F4]).map((e) => Math.round((e / SR) * 100) / 100)).toEqual([1.5, 3])
  })

  // With Mult at 1, F2 fires on each master beat.
  it('fires F3 and F4 on the same sample as each Nth beat for over 60 s, at 48000 and 44100 Hz', async () => {
    for (const sampleRate of [48000, 44100]) {
      for (const [k3, k4] of [
        [1, 16],
        [2, 8],
        [3, 4],
      ]) {
        const { outs } = await tap({ div1: FACTOR_KNOB[k3], div2: FACTOR_KNOB[k4], seconds: 65, sampleRate })
        const beats = risingEdges(outs[F2])
        expect(beats.length).toBeGreaterThanOrEqual(129)
        for (const [j, k] of [
          [F3, k3],
          [F4, k4],
        ]) {
          expect(risingEdges(outs[j]), `${sampleRate} Hz, /${k}`).toEqual(beats.filter((_, i) => (i + 1) % k === 0))
        }
      }
    }
  })

  it('fires on the first beat where the count reaches a divide factor changed during the count', async () => {
    // [factor at the start, beats before the change, new factor, the beats
    // where the output fires]
    for (const [from, before, to, want] of [
      [3, 2, 8, [8, 16]], // higher: the count goes on to the new factor
      [16, 2, 4, [4, 8, 12, 16]], // lower, not reached yet
      [8, 5, 3, [6, 9, 12, 15]], // lower than the count: the next beat
      [16, 5, 1, [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]],
    ]) {
      for (const [control, output] of [
        [DIV1, F3],
        [DIV2, F4],
      ]) {
        const { engine } = await load(desc)
        engine.setControl(control, FACTOR_KNOB[from])
        // Turn the knob a quarter of a second after the last beat.
        const blocks = Math.ceil(((0.5 * before + 0.25) * SR) / BLOCK)
        const first = runTaps(engine, blocks)
        engine.setControl(control, FACTOR_KNOB[to])
        const second = runTaps(engine, Math.ceil((8.25 * SR) / BLOCK) - blocks)
        const edges = (j) => [
          ...risingEdges(first.outs[j]),
          ...risingEdges(second.outs[j]).map((e) => e + blocks * BLOCK),
        ]
        const beats = edges(F2)
        expect(beats.length).toBe(16)
        expect(
          edges(output).map((e) => beats.indexOf(e) + 1),
          `output ${output}, /${from} to /${to}`,
        ).toEqual(want)
      }
    }
  })

  it('starts the divide counts again on the fourth tap', async () => {
    // Taps 150 blocks apart (0.4 s). Two beats at 120 BPM come before the
    // fourth tap, so a count that went on would fire on the first new beat.
    const { outs, taps } = await tap({ div1: FACTOR_KNOB[3], seconds: 4, tapBlocks: [30, 180, 330, 480] })
    const beats = risingEdges(outs[F2])
    expect(beats.filter((e) => e < taps[3]).length).toBe(2)
    const after = beats.filter((e) => e > taps[3])
    expect(risingEdges(outs[F3])).toEqual([after[2], after[5]])
  })

  it('fires each output as 10 V for 1 ms, at 48000 and 44100 Hz', async () => {
    for (const sampleRate of [48000, 44100]) {
      const { outs } = await tap({ mult: FACTOR_KNOB[16], sampleRate, seconds: 1.9 })
      for (const j of [F1, F2, F3, F4]) {
        expect(outs[j].every((v) => v === 0 || v === 10)).toBe(true)
        for (const e of risingEdges(outs[j])) {
          let len = 0
          while (outs[j][e + len] === 10) len++
          expect(len, `${sampleRate} Hz, output ${j}`).toBeGreaterThanOrEqual(Math.floor(0.001 * sampleRate))
          expect(len, `${sampleRate} Hz, output ${j}`).toBeLessThanOrEqual(Math.ceil(0.001 * sampleRate) + 1)
        }
      }
    }
  })

  it('blinks the LED for 40 ms on each beat', async () => {
    const { engine } = await load(desc)
    const lit = []
    for (let b = 0; b < Math.ceil((2.1 * SR) / BLOCK); b++) {
      engine.process()
      lit.push(engine.lights()[0])
    }
    expect(lit.every((v) => v === 0 || v === 1)).toBe(true)
    // 40 ms is 15 blocks of 128 samples; the last sample of 15 or 16 blocks
    // falls inside the blink.
    const runs = activeRuns(lit)
    expect(runs.length).toBe(4)
    for (const [a, b] of runs) {
      expect(b - a).toBeGreaterThanOrEqual(14)
      expect(b - a).toBeLessThanOrEqual(16)
    }
  })

  it('stays inside 0..10 V with no NaN at every knob extreme', async () => {
    for (const k of [0, 1]) {
      const { outs } = await tap({ mult: k, div1: k, div2: 1 - k, seconds: 2, tapBlocks: [10, 12, 14, 16, 300] })
      outs.forEach((out, j) =>
        expect(
          out.every((v) => Number.isFinite(v) && v >= 0 && v <= 10),
          `knobs ${k}, output ${j}`,
        ).toBe(true),
      )
    }
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod1-terrain-lfo'))('mod1-terrain-lfo behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-terrain-lfo')
  const [SPEED, SLOMO, KNOTS, GEN] = [0, 1, 2, 3]
  const F1 = 0
  const [T1, T2, T3] = [0, 1, 2]
  const DETUNE = [f(0.9), 1, f(1.1)]

  // Run `seconds` and press the Generate button before each block in
  // `genBlocks`. Returns every output, input F1, the LED after each block and
  // the samples where each press acts.
  async function terrain({
    speed = 0.5,
    slomo = 0,
    knots = 0.5,
    sources = [],
    genBlocks = [],
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(SPEED, speed)
    engine.setControl(SLOMO, slomo)
    engine.setControl(KNOTS, knots)
    sources.forEach((s, i) => s && engine.setSource(i, s[0], s[1]))
    const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
    const outs = engine.outputs.map(() => new Float32Array(blocks * BLOCK))
    const f1 = new Float32Array(blocks * BLOCK)
    const lights = []
    const presses = []
    for (let b = 0; b < blocks; b++) {
      if (genBlocks.includes(b)) {
        press(engine, GEN)
        presses.push(b * BLOCK)
      }
      engine.process().forEach(({ buf }, j) => outs[j].set(buf, b * BLOCK))
      f1.set(engine.inputs[F1].buf, b * BLOCK)
      lights.push(engine.lights()[0])
    }
    return { engine, outs, f1, lights, presses }
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-terrain-lfo.cpp) with the core's terrainMapParams and
  // TerrainLfoCore (TerrainLfoCore.h), its TerrainRng included. Rack seeds
  // each new set of terrains with random::u32(); the copy takes the seeds
  // from the web module's documented stand-in (xorshift32 with the glue's
  // fixed seed), so it can follow the terrains too. The first seed makes the
  // terrains at the start with the default 7 knots, as the Rack module's
  // constructor does. `presses` holds the samples where the Generate button
  // acts. It returns the F2, F3 and F4 volts per sample.
  function rackReference({ speed, slomo, knots, f1, presses = [], sampleRate }) {
    const dt = f(1 / sampleRate)
    const seeds = xorshift32(GLUE_SEED)
    const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x)
    let rngState = 0
    const nextU32 = () => {
      rngState = (rngState ^ (rngState << 13)) >>> 0
      rngState = (rngState ^ (rngState >>> 17)) >>> 0
      rngState = (rngState ^ (rngState << 5)) >>> 0
      return rngState
    }
    const nextFloat = () => f((nextU32() >>> 8) * (1 / 16777216))
    const range = (lo, hi) => (hi <= lo ? lo : lo + Math.trunc(f(nextFloat() * (hi - lo))))
    const table = [0, 1, 2].map(() => new Uint16Array(256))
    const phase = [0, 0, 0]
    const out = [f(0.5), f(0.5), f(0.5)]
    const slow = [0, 1, 2].map(() => ({ active: false, factor: 1, duration: 0, elapsed: 0 }))
    const generate = (ch, n) => {
      const vals = []
      for (let k = 0; k < n; k++) vals.push(f(range(0, 1000) / 1000))
      vals[range(0, n)] = 0
      vals[range(0, n)] = 1
      const pos = []
      let total = 0
      for (let k = 0; k < n; k++) {
        total = f(total + f(range(50, 200) / 1000))
        pos.push(total)
      }
      if (total <= 0) total = 1
      for (let k = 0; k < n; k++) pos[k] = f(pos[k] / total)
      vals[n - 1] = vals[0]
      pos[n - 1] = 1
      const curved = range(0, n - 1)
      const curvature = f(range(-80, 80) / 100)
      for (let i = 0; i < 256; i++) {
        const t = f(i / 255)
        let k0 = 0
        while (k0 < n - 1 && t > pos[k0 + 1]) k0++
        const k1 = Math.min(k0 + 1, n - 1)
        const width = f(pos[k1] - pos[k0])
        const frac = width !== 0 ? f(f(t - pos[k0]) / width) : 0
        let v
        if (k0 === curved) {
          const [v0, v1] = [vals[k0], vals[k1]]
          const vMid = clamp01(f(f(f(v0 + v1) * 0.5) + curvature))
          const omt = f(1 - frac)
          v = f(f(f(f(omt * omt) * v0) + f(f(f(2 * omt) * frac) * vMid)) + f(f(frac * frac) * v1))
        } else {
          v = f(vals[k0] + f(f(vals[k1] - vals[k0]) * frac))
        }
        table[ch][i] = Math.trunc(f(clamp01(v) * 65535))
      }
    }
    const regenerate = (n, seed) => {
      rngState = seed || 0xc0ffee
      for (let c = 0; c < 3; c++) generate(c, n)
      for (let c = 0; c < 3; c++) {
        phase[c] = 0
        slow[c] = { active: false, factor: 1, duration: 0, elapsed: 0 }
      }
    }
    const read = (c) => {
      const i0 = Math.min(255, Math.max(0, Math.trunc(phase[c])))
      const i1 = i0 + 1 >= 256 ? 0 : i0 + 1
      const frac = f(phase[c] - i0)
      const v0 = f(table[c][i0] * f(1 / 65535))
      const v1 = f(table[c][i1] * f(1 / 65535))
      return f(v0 + f(f(v1 - v0) * frac))
    }
    const step = (stepDt, baseHz, cvHz, intensity) => {
      const tableHz = Math.min(10, Math.max(0, f(baseHz + cvHz)))
      for (let c = 0; c < 3; c++) {
        const s = slow[c]
        if (!s.active && range(0, 10000) < f(intensity * 5)) {
          s.active = true
          s.factor = f(range(10, 50) / 100)
          const durBaseMs = f(800 + range(200, 3000))
          s.duration = f(f(durBaseMs / f(tableHz + f(0.1))) * f(0.001))
          s.elapsed = 0
        }
        if (s.active) {
          s.elapsed = f(s.elapsed + stepDt)
          if (s.elapsed > s.duration) s.active = false
        }
        let speedHz = f(tableHz * DETUNE[c])
        if (s.active) speedHz = f(speedHz * s.factor)
        phase[c] = f(phase[c] + f(f(speedHz * 256) * stepDt))
        while (phase[c] >= 256) phase[c] = f(phase[c] - 256)
        while (phase[c] < 0) phase[c] = f(phase[c] + 256)
        out[c] = f(f(out[c] * f(0.9)) + f(read(c) * f(0.1)))
      }
    }
    const baseHz = f(f(0.01) * f(Math.pow(300, clamp01(f(speed)))))
    const intensity = clamp01(f(slomo))
    const knotCount = Math.trunc(f(3 + f(f(clamp01(f(knots)) * 9) / 1)))
    regenerate(7, seeds())
    let loopAccum = 0
    const n = f1.length
    const outs = [0, 1, 2].map(() => new Float64Array(n))
    for (let s = 0; s < n; s++) {
      if (presses.includes(s)) regenerate(knotCount, seeds())
      const cvHz = f(rackClamp(f1[s], 0, 5) / 5)
      loopAccum = f(loopAccum + f(1000 * dt))
      let iters = Math.trunc(loopAccum)
      loopAccum = f(loopAccum - iters)
      iters = Math.min(64, Math.max(0, iters))
      for (let i = 0; i < iters; i++) step(f(1 / 1000), baseHz, cvHz, intensity)
      for (let c = 0; c < 3; c++) outs[c][s] = rackClamp(f(out[c] * 10), 0, 10)
    }
    return outs
  }

  // Mean gap between a signal and itself `period` seconds later, after the
  // first second.
  const repeatGap = (out, period, sampleRate = SR) => {
    const lag = Math.round(period * sampleRate)
    let sum = 0
    let count = 0
    for (let i = sampleRate; i + lag < out.length; i++) {
      sum += Math.abs(out[i + lag] - out[i])
      count++
    }
    return sum / count
  }

  // Changes of direction in a signal.
  const turns = (xs) => {
    let n = 0
    let last = 0
    for (let i = 1; i < xs.length; i++) {
      const d = Math.sign(xs[i] - xs[i - 1])
      if (d !== 0 && last !== 0 && d !== last) n++
      if (d !== 0) last = d
    }
    return n
  }

  it('describes three 0..10 V CV outputs and a CV input for speed', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([
      ['F2', 'cv', [0, 10]],
      ['F3', 'cv', [0, 10]],
      ['F4', 'cv', [0, 10]],
    ])
    expect(desc.inputs.map((j) => [j.short, j.kind])).toEqual([['F1', 'cv']])
    // The LFOs run on their own, so F1 starts Off.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['off'])
    expect(desc.controls[GEN].type).toBe('button')
    expect(defaultMonitor(desc.outputs)).toBe(desc.outputs[T1].index)
  })

  it('matches a JS copy of the Rack module within 1 mV, at 48000 and 44100 Hz', async () => {
    const cases = [
      { speed: 0.5, slomo: 0, knots: 0.5 },
      // Fast, full SloMo, and an LFO on F1.
      { speed: 0.9, slomo: 1, knots: 0, sources: [['lfo', { rate: 0.7, level: 5 }]] },
      // Two Generate presses, the second with 12 knots.
      { speed: 0.7, slomo: 0.5, knots: 1, genBlocks: [200, 700] },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { outs, f1, presses } = await terrain({ ...c, sampleRate, seconds: 3 })
        const ref = rackReference({ ...c, f1, presses, sampleRate })
        for (const j of [T1, T2, T3]) {
          expect(worstDiff(outs[j], ref[j]), `${sampleRate} Hz, output ${j}, ${JSON.stringify(c)}`).toBeLessThan(1e-3)
          expect(span(outs[j])).toBeGreaterThan(1)
        }
      }
    }
  })

  it('reads the three terrains at 0.9, 1 and 1.1 times the speed', async () => {
    // Speed 1 is 3 Hz; with no SloMo each output repeats once a cycle.
    const { outs } = await terrain({ speed: 1, seconds: 4 })
    const baseHz = 0.01 * 300
    for (const j of [T1, T2, T3]) {
      const own = repeatGap(outs[j], 1 / (baseHz * DETUNE[j]))
      expect(own, `output ${j}`).toBeLessThan(0.05)
      for (const k of [T1, T2, T3].filter((x) => x !== j)) {
        expect(repeatGap(outs[j], 1 / (baseHz * DETUNE[k])), `output ${j} at the period of ${k}`).toBeGreaterThan(
          5 * own,
        )
      }
    }
  })

  it('adds 1 Hz to the speed for 5 V on F1', async () => {
    // Speed 0 is 0.01 Hz, so 5 V on F1 makes 1.01 Hz on F3.
    const { outs } = await terrain({ speed: 0, sources: [['voltage', { volts: 5 }]], seconds: 4 })
    expect(repeatGap(outs[T2], 1 / 1.01)).toBeLessThan(0.05)
    expect(repeatGap(outs[T2], 1 / 1.2)).toBeGreaterThan(0.2)
  })

  it('makes new terrains on Generate, with the Knots count it reads then', async () => {
    const plain = await terrain({ speed: 1, seconds: 3 })
    // Knots alone changes nothing until the next Generate.
    const turned = await terrain({ speed: 1, knots: 1, seconds: 3 })
    for (const j of [T1, T2, T3]) expect(worstDiff(turned.outs[j], plain.outs[j])).toBe(0)
    // A press makes new terrains.
    const pressed = await terrain({ speed: 1, genBlocks: [10], seconds: 3 })
    expect(worstDiff(pressed.outs[T1].subarray(SR), plain.outs[T1].subarray(SR))).toBeGreaterThan(1)
    // More knots make more hills and valleys in each cycle.
    const few = await terrain({ speed: 1, knots: 0, genBlocks: [10], seconds: 3 })
    const many = await terrain({ speed: 1, knots: 1, genBlocks: [10], seconds: 3 })
    const sumTurns = (r) => [T1, T2, T3].reduce((a, j) => a + turns(r.outs[j].subarray(SR)), 0)
    expect(sumTurns(many)).toBeGreaterThan(1.5 * sumTurns(few))
  })

  it('lights the LED for 200 ms after Generate', async () => {
    const { lights } = await terrain({ genBlocks: [100], seconds: 1 })
    const lit = activeRuns(lights)
    expect(lit.length).toBe(1)
    expect(lit[0][0]).toBe(100)
    // 200 ms is 75 blocks of 128 samples.
    expect(lit[0][1] - lit[0][0]).toBeGreaterThanOrEqual(74)
    expect(lit[0][1] - lit[0][0]).toBeLessThanOrEqual(76)
  })

  it('slows the terrains at random as SloMo probability rises', async () => {
    const moved = async (slomo) => {
      const { outs } = await terrain({ speed: 0.8, slomo, seconds: 10 })
      return [T1, T2, T3].reduce((a, j) => a + travel(outs[j]), 0)
    }
    const none = await moved(0)
    const full = await moved(1)
    expect(full).toBeLessThan(0.8 * none)
    expect(full).toBeGreaterThan(0.05 * none)
  })

  it('plays the same curves at 44100 Hz as at 48000 Hz', async () => {
    // The core runs 1000 loop steps a second at any sample rate, so the
    // curves agree in time. The outputs move in 1 ms steps, and a step can
    // land up to one sample apart at the two rates, so a steep slope gives a
    // short gap of a few tenths of a volt.
    const at48 = (await terrain({ speed: 0.8, slomo: 0.5, seconds: 3 })).outs
    const at44 = (await terrain({ speed: 0.8, slomo: 0.5, seconds: 3, sampleRate: 44100 })).outs
    for (const j of [T1, T2, T3]) {
      const gaps = []
      for (let i = 0; i < 3 * 44100; i += 7) gaps.push(Math.abs(at44[j][i] - at48[j][Math.round((i * 48000) / 44100)]))
      expect(Math.max(...gaps), `output ${j}`).toBeLessThan(0.3)
      expect(mean(gaps), `output ${j}`).toBeLessThan(0.02)
    }
  })

  it('stays inside 0..10 V with no NaN at every knob and CV extreme', async () => {
    for (const speed of [0, 1]) {
      for (const slomo of [0, 1]) {
        for (const knots of [0, 1]) {
          for (const volts of [-5, 10]) {
            const { outs } = await terrain({
              speed,
              slomo,
              knots,
              sources: [['voltage', { volts }]],
              genBlocks: [20],
              seconds: 1,
            })
            outs.forEach((out, j) =>
              expect(
                out.every((v) => Number.isFinite(v) && v >= 0 && v <= 10),
                `speed ${speed} slomo ${slomo} knots ${knots} F1 ${volts} V, output ${j}`,
              ).toBe(true),
            )
          }
        }
      }
    }
  })

  it('reads a NaN on F1 as 5 V, the top of its range, as Rack clamp() does', async () => {
    const top = await terrain({ speed: 0.2, sources: [['voltage', { volts: 5 }]], seconds: 1 })
    const nan = await terrain({ speed: 0.2, sources: [['voltage', { volts: NaN }]], seconds: 1 })
    for (const j of [T1, T2, T3]) expect(worstDiff(nan.outs[j], top.outs[j])).toBe(0)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod1-trigger-burst'))('mod1-trigger-burst behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-trigger-burst')
  const [NUM, DIV, CLOCK, MANUAL] = [0, 1, 2, 3]
  const [F1, F2, F3] = [0, 1, 2]
  // A knob position in the middle of each of the six choices (sc::select6),
  // and the choices.
  const SIX = [0.05, 0.2, 0.4, 0.6, 0.8, 0.95]
  const COUNTS = [1, 3, 4, 6, 8, 16]
  const RATIOS = [0.5, 0.3333, 0.25, 0.1667, 0.125, 0.0625].map(f)

  const select6 = (v) => [102, 308, 514, 720, 926].filter((t) => v > f(t / 1023)).length
  // sc::mapClampf onto 80..280 BPM.
  const bpmOf = (knob) => f(f(f(Math.min(1, Math.max(0, f(knob))) * 200) / 1) + 80)

  // Run `seconds` and press the Manual burst button before each block in
  // `pressBlocks`. Returns every output, every input and the samples where
  // each press acts.
  async function burst({
    num = 0.5,
    div = 0.5,
    clock = 0.5,
    sources = [],
    pressBlocks = [],
    bpm = 120,
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setBpm(bpm)
    engine.setControl(NUM, num)
    engine.setControl(DIV, div)
    engine.setControl(CLOCK, clock)
    sources.forEach((s, i) => s && engine.setSource(i, s[0], s[1]))
    const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
    const out = new Float32Array(blocks * BLOCK)
    const ins = engine.inputs.map(() => new Float32Array(blocks * BLOCK))
    const lights = []
    const presses = []
    for (let b = 0; b < blocks; b++) {
      if (pressBlocks.includes(b)) {
        press(engine, MANUAL)
        presses.push(b * BLOCK)
      }
      out.set(engine.process()[0].buf, b * BLOCK)
      engine.inputs.forEach(({ buf }, j) => ins[j].set(buf, b * BLOCK))
      lights.push(engine.lights()[0])
    }
    return { engine, out, ins, lights, presses }
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-trigger-burst.cpp), with the core's triggerBurstMapParams,
  // TriggerBurstClock and TriggerBurstCore (TriggerBurstCore.h).
  // `presses` holds the samples where the Manual burst button acts. It
  // returns the F4 volts per sample.
  function rackReference({ num, div, clock, ins, presses = [], sampleRate }) {
    const dt = f(1 / sampleRate)
    const extIn = rackSchmitt()
    const trigIn = rackSchmitt()
    const periods = [0, 0, 0]
    let measured = 0
    let idx = 0
    let seenEdge = false
    let sinceEdge = 0
    let extPeriod = 0
    let active = false
    let remaining = 0
    let timer = 0
    let gateOn = false
    const useExternal = f(clock) < f(50 / 1023)
    const ratio = RATIOS[select6(f(div))]
    const bpm = bpmOf(clock)
    const out = new Float64Array(ins[F1].length)
    for (let s = 0; s < out.length; s++) {
      sinceEdge = Math.min(60, f(sinceEdge + dt))
      if (extIn(ins[F1][s])) {
        // The first edge only starts the measurement. The period is the
        // mean of the periods measured so far, up to three.
        if (seenEdge && sinceEdge > 0) {
          periods[idx] = sinceEdge
          idx = (idx + 1) % 3
          if (measured < 3) measured++
          let sum = 0
          for (let i = 0; i < measured; i++) sum = f(sum + periods[i])
          extPeriod = f(sum / measured)
        }
        seenEdge = true
        sinceEdge = 0
      }
      const numNorm = rackClamp(f(f(num) + f(ins[F3][s] / 5)), 0, 1)
      const count = COUNTS[select6(numNorm)]
      const clockPeriod = useExternal && extPeriod > 0 ? extPeriod : f(60 / bpm)
      const start = trigIn(ins[F2][s]) || presses.includes(s)
      if (start && !active) {
        active = true
        remaining = count
        gateOn = true
        timer = f(0.005)
      }
      if (active) {
        timer = f(timer - dt)
        if (timer <= 0) {
          if (gateOn) {
            gateOn = false
            remaining--
            if (remaining > 0) {
              const off = f(f(clockPeriod * ratio) - f(0.005))
              timer = off < 0 ? 0 : off
            } else {
              active = false
            }
          } else {
            gateOn = true
            timer = f(0.005)
          }
        }
      }
      out[s] = gateOn ? 10 : 0
    }
    return out
  }

  const spacings = (out, sampleRate = SR) => {
    const edges = risingEdges(out)
    return edges.slice(1).map((e, i) => (e - edges[i]) / sampleRate)
  }

  it('describes a 0..10 V trigger output, clock and trigger inputs and a CV input', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['F4', 'gate', [0, 10]]])
    expect(desc.inputs.map((j) => [j.short, j.kind])).toEqual([
      ['F1', 'trigger'],
      ['F2', 'trigger'],
      ['F3', 'cv'],
    ])
    // A new bench starts F2 on the clock, so a burst plays on each beat. The
    // internal clock serves until the Clock knob is fully left, so F1 starts
    // Off.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['off', 'clock', 'off'])
    expect(desc.controls[MANUAL].type).toBe('button')
    expect(defaultMonitor(desc.outputs)).toBe(desc.outputs[0].index)
  })

  it('stays silent with every source off', async () => {
    expect((await burst({ seconds: 1 })).out.every((v) => v === 0)).toBe(true)
  })

  it('matches a JS copy of the Rack module sample for sample, at 48000 and 44100 Hz', async () => {
    const cases = [
      // The bench clock on F2 starts a burst on each beat.
      { num: 0.5, div: 0.5, clock: 0.5, sources: [null, ['clock']] },
      // Long bursts: the next trigger comes while one runs and is ignored.
      { num: 0.95, div: 0.05, clock: 1, sources: [null, ['clock', { width: 1 }]] },
      // The external clock on F1 sets the spacing; a square LFO on F2
      // starts the bursts, and an LFO on F3 moves the count.
      {
        num: 0.3,
        div: 0.6,
        clock: 0,
        sources: [['clock'], ['lfo', { rate: 0.6, level: 5, shape: 3 }], ['lfo', { rate: 0.25, level: 5 }]],
      },
      // The external clock on F1 with bursts from the first beat on: the
      // first bursts run before the module has one, two or three periods.
      { num: 0.95, div: 0.95, clock: 0, sources: [['clock'], ['lfo', { rate: 3.7, level: 5, shape: 3 }]] },
      // Button presses, and knobs on the thresholds.
      { num: f(514 / 1023), div: f(102 / 1023), clock: f(50 / 1023), pressBlocks: [10, 300, 700] },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { out, ins, presses } = await burst({ ...c, sampleRate, seconds: 4 })
        const ref = rackReference({ ...c, ins, presses, sampleRate })
        expect(worstDiff(out, ref), `${sampleRate} Hz, ${JSON.stringify(c)}`).toBe(0)
        expect(risingEdges(out).length).toBeGreaterThan(5)
      }
    }
  })

  it('fires 1, 3, 4, 6, 8 or 16 triggers on each press, by the Burst knob', async () => {
    for (let i = 0; i < 6; i++) {
      const { out } = await burst({ num: SIX[i], div: SIX[5], pressBlocks: [5], seconds: 1 })
      expect(risingEdges(out).length, `knob ${SIX[i]}`).toBe(COUNTS[i])
    }
  })

  it('spaces the triggers by the clock period times the division', async () => {
    for (let i = 0; i < 6; i++) {
      for (const clock of [0.25, 0.75]) {
        const { out } = await burst({ num: SIX[5], div: SIX[i], clock, pressBlocks: [5], seconds: 8 })
        const want = f(60 / bpmOf(clock)) * RATIOS[i]
        const gaps = spacings(out)
        expect(gaps.length).toBe(15)
        // The core counts each gap down in float steps of dt: allow 3 samples.
        for (const g of gaps) expect(Math.abs(g - want), `div ${i} clock ${clock}`).toBeLessThan(3 / SR)
      }
    }
  })

  it('takes the period from the F1 clock with the Clock knob fully left', async () => {
    // 80 BPM (the knob's left end) until a clock edge comes: 0.75 s x 1/2.
    const early = await burst({ num: SIX[1], div: SIX[0], clock: 0, pressBlocks: [5], seconds: 1.2 })
    for (const g of spacings(early.out)) expect(g).toBeCloseTo(0.375, 3)
    // The 120 BPM clock on F1 gives edges at 0.5, 1 and 1.5 s: two measured
    // periods of 0.5 s, so the spacing is 0.25 s.
    const late = await burst({
      num: SIX[1],
      div: SIX[0],
      clock: 0,
      sources: [['clock']],
      pressBlocks: [Math.ceil((1.6 * SR) / BLOCK)],
      seconds: 2.5,
    })
    for (const g of spacings(late.out)) expect(g).toBeCloseTo(0.25, 3)
    // Just right of the threshold, the internal clock runs at about 80 BPM.
    const internal = await burst({
      num: SIX[1],
      div: SIX[0],
      clock: 0.05,
      sources: [['clock']],
      pressBlocks: [Math.ceil((1.6 * SR) / BLOCK)],
      seconds: 2.5,
    })
    for (const g of spacings(internal.out)) expect(g).toBeCloseTo(f(60 / bpmOf(0.05)) * 0.5, 3)
  })

  // The module once took the time from start-up to the first edge as a
  // period, and divided by three before it had three periods: the first
  // edges gave a period that was much too short (issue #50).
  it('uses the internal clock until the second F1 edge, then the true period', async () => {
    // The 120 BPM clock on F1 gives edges at 0.5, 1 and 1.5 s. Division
    // 1/16 keeps each burst of three well inside one beat.
    const at = (seconds) =>
      burst({
        num: SIX[1],
        div: SIX[5],
        clock: 0,
        sources: [['clock']],
        pressBlocks: [Math.ceil((seconds * SR) / BLOCK)],
        seconds: seconds + 0.3,
      })
    // One edge seen: no period yet, so 80 BPM (the knob's left end).
    const one = spacings((await at(0.6)).out)
    expect(one.length).toBe(2)
    for (const g of one) expect(g).toBeCloseTo(0.75 / 16, 3)
    // Two edges seen: one period of 0.5 s.
    const two = spacings((await at(1.1)).out)
    expect(two.length).toBe(2)
    for (const g of two) expect(g).toBeCloseTo(0.5 / 16, 3)
  })

  // A float total of seconds loses precision in minutes: at 48 kHz it stops
  // after 512 s, every measured period was then 0, and the module fell back
  // to the internal clock. The module keeps only the time since the last edge.
  it('measures the F1 clock right after 10 minutes of running', async () => {
    const { engine } = await load(desc)
    engine.setControl(NUM, SIX[1])
    engine.setControl(DIV, SIX[0])
    engine.setControl(CLOCK, 0)
    engine.process()
    runSilent(engine, 600)
    engine.setSource(F1, 'clock')
    // Edges at 0, 0.5, 1 and 1.5 s from here; the first starts the
    // measurement, and the next three fill the mean with 0.5 s.
    render(engine, 1.6)
    press(engine, MANUAL)
    // The press acts on the first sample, so count from a 0 V sample.
    const gaps = spacings([0, ...render(engine, 1)])
    expect(gaps.length).toBe(2)
    for (const g of gaps) expect(g).toBeCloseTo(0.25, 3)
  })

  it('starts a burst on a trigger at F2 and ignores triggers while one runs', async () => {
    const { engine } = await load(desc)
    engine.setControl(NUM, SIX[3])
    engine.setControl(DIV, SIX[2])
    engine.setSource(F2, 'trigger')
    engine.process()
    engine.fire(F2)
    const first = render(engine, 0.2)
    engine.fire(F2)
    press(engine, MANUAL)
    const rest = render(engine, 1)
    // Six triggers, 1/4 of a 180 BPM beat apart: 0.42 s in all. The first
    // starts on the first sample of `first`, so count from a 0 V sample.
    expect(risingEdges([0, ...first, ...rest]).length).toBe(6)
  })

  it('fires each trigger as 10 V for 5 ms, at 48000 and 44100 Hz', async () => {
    for (const sampleRate of [48000, 44100]) {
      const { out } = await burst({ num: SIX[3], pressBlocks: [3], sampleRate, seconds: 1 })
      expect(out.every((v) => v === 0 || v === 10)).toBe(true)
      for (const e of risingEdges(out)) {
        let len = 0
        while (out[e + len] === 10) len++
        expect(len, `${sampleRate} Hz`).toBeGreaterThanOrEqual(Math.floor(0.005 * sampleRate))
        expect(len, `${sampleRate} Hz`).toBeLessThanOrEqual(Math.ceil(0.005 * sampleRate) + 1)
      }
    }
  })

  it('adds the F3 CV to the Burst knob, 5 V for the whole range', async () => {
    const plus = await burst({
      num: 0,
      div: SIX[5],
      sources: [null, null, ['voltage', { volts: 5 }]],
      pressBlocks: [5],
    })
    expect(risingEdges(plus.out).length).toBe(16)
    const minus = await burst({
      num: 1,
      div: SIX[5],
      sources: [null, null, ['voltage', { volts: -5 }]],
      pressBlocks: [5],
    })
    expect(risingEdges(minus.out).length).toBe(1)
  })

  it('lights the LED while the output is high', async () => {
    const { out, lights } = await burst({ num: SIX[5], div: SIX[3], pressBlocks: [5], seconds: 1 })
    expect(lights).toEqual(lights.map((_, b) => (out[b * BLOCK + BLOCK - 1] === 10 ? 1 : 0)))
    expect(lights.some((v) => v === 1)).toBe(true)
  })

  it('stays inside 0..10 V with no NaN at every knob and CV extreme', async () => {
    for (const num of [0, 1]) {
      for (const div of [0, 1]) {
        for (const clock of [0, 1]) {
          for (const volts of [-5, 10]) {
            const sources = [['clock', { width: 1 }], ['clock'], ['voltage', { volts }]]
            const { out } = await burst({ num, div, clock, sources, bpm: 600, seconds: 1 })
            expect(
              out.every((v) => Number.isFinite(v) && (v === 0 || v === 10)),
              `num ${num} div ${div} clock ${clock} F3 ${volts} V`,
            ).toBe(true)
          }
        }
      }
    }
  })

  it('reads a NaN on F3 as the top of its range, ignores a NaN on F1 and F2, and recovers', async () => {
    const nan = ['voltage', { volts: NaN }]
    const top = await burst({ num: 0, div: SIX[5], sources: [null, null, nan], pressBlocks: [5] })
    expect(risingEdges(top.out).length).toBe(16)
    const { engine, out } = await burst({ clock: 0, sources: [nan, nan], seconds: 0.5 })
    expect(out.every((v) => v === 0)).toBe(true)
    engine.setSource(F2, 'clock')
    // A NaN leaves the trigger uninitialized, so the clock's first gate only
    // sets its state; the burst starts on the next one.
    const after = render(engine, 1.5)
    expect(after.every((v) => v === 0 || v === 10)).toBe(true)
    expect(risingEdges(after).length).toBeGreaterThanOrEqual(4)
  })
})

describe('MOD1 utilities with a NaN on a knob', () => {
  const utilities = modules.filter((m) =>
    [
      'mod1-dual-ad-env',
      'mod1-logic-pair',
      'mod1-random-cv',
      'mod1-random-lag',
      'mod1-tap-tempo',
      'mod1-terrain-lfo',
      'mod1-trigger-burst',
    ].includes(m.slug),
  )

  // Rack never holds a NaN param, so each glue puts a knob that gets a NaN
  // back to its default. Each run starts from the module's default sources
  // and sends one manual trigger to each other trigger input, as a reader
  // would, so the outputs move.
  it.each(utilities.map((d) => [d.slug, d]))(
    '%s plays as at its defaults after a NaN on each knob',
    async (_, desc) => {
      const run = async (index) => {
        const { engine } = await load(desc)
        if (index !== null) engine.setControl(index, NaN)
        for (const j of desc.inputs) engine.setSource(j.index, initialSourceKind(j))
        const manual = desc.inputs.filter((j) => j.kind === 'trigger' && initialSourceKind(j) === 'off')
        for (const j of manual) engine.setSource(j.index, 'trigger')
        engine.process()
        for (const j of manual) engine.fire(j.index)
        return renderAll(engine, 2).outs
      }
      const base = await run(null)
      expect(base.some((out) => span(out) > 0.1)).toBe(true)
      for (const c of desc.controls.filter((x) => x.type === 'knob')) {
        const outs = await run(c.index)
        outs.forEach((out, j) => expect(worstDiff(out, base[j]), `${c.name}, output ${j}`).toBe(0))
      }
    },
  )
})

describe.runIf(modules.some((m) => m.slug === 'mod1-arp'))('mod1-arp behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-arp')
  const [PITCH, CHORD, STYLE, INVERSION] = [0, 1, 2, 3]
  const [F1, F2] = [0, 1]

  // The 16 chords as semitone lists, in Chord knob order, from the chord
  // names in ArpCore.h (Maj add2, major pentatonic, ..., minor scale).
  const CHORDS = [
    [0, 2, 4, 7],
    [0, 2, 4, 7, 9],
    [0, 2, 4, 7, 11],
    [0, 4, 7, 11],
    [0, 4, 7, 10],
    [0, 4, 7],
    [0, 7],
    [0, 3, 7],
    [0, 3, 7, 10],
    [0, 2, 3, 7, 10],
    [0, 2, 3, 7, 9, 10],
    [0, 2, 3, 7, 9],
    [0, 2, 3, 7],
    [0, 3, 6, 9],
    [0, 2, 4, 5, 7, 9, 11],
    [0, 2, 3, 5, 7, 8, 10],
  ]
  const [UP, DOWN, UPDOWN, UPDOWNPLUS, RANDOM, WALK, UP2, DOWN2, UPDOWN2, UPDOWNPLUS2, RANDOM2, WALK2] = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
  ]
  // A knob position in the middle of each chord and each style.
  const chordKnob = (i) => (i + 0.5) / 16
  const styleKnob = (i) => (i + 0.5) / 12

  // Run `seconds` with the given knobs and sources. Returns every output,
  // every input (as the sources filled them) and the LED after each block.
  async function run({
    pitch = 0,
    chord = 0,
    style = 0,
    inv = 0,
    sources = [],
    bpm = 120,
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setBpm(bpm)
    engine.setControl(PITCH, pitch)
    engine.setControl(CHORD, chord)
    engine.setControl(STYLE, style)
    engine.setControl(INVERSION, inv)
    sources.forEach((s, i) => s && engine.setSource(i, s[0], s[1]))
    const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
    const outs = engine.outputs.map(() => new Float32Array(blocks * BLOCK))
    const ins = engine.inputs.map(() => new Float32Array(blocks * BLOCK))
    const lights = []
    for (let b = 0; b < blocks; b++) {
      engine.process().forEach(({ buf }, j) => outs[j].set(buf, b * BLOCK))
      engine.inputs.forEach(({ buf }, j) => ins[j].set(buf, b * BLOCK))
      lights.push(engine.lights()[0])
    }
    return { engine, outs, ins, lights }
  }

  // A plain JS copy of sc::ArpCore (ArpCore.h), built from CHORDS rather
  // than from the core's bit masks.
  function arpCore() {
    const MAP_SIZE = 17
    const st = { map: [], mapLen: 0, idx: -1, dir: 0, chord: 0, style: 0, inv: 0, note: 0, rng: 0x1badb002 }
    const at = (i) => (i < 0 || i >= MAP_SIZE ? -1 : st.map[i])
    const nextRandom = () => {
      let r = st.rng
      r = (r ^ (r << 13)) >>> 0
      r = (r ^ (r >>> 17)) >>> 0
      r = (r ^ (r << 5)) >>> 0
      st.rng = r
      return r
    }
    const build = () => {
      st.map = new Array(MAP_SIZE).fill(-1)
      const notes = CHORDS[st.chord]
      let want = notes.length
      if (st.style === UPDOWNPLUS) want = notes.length + 1
      else if (st.style === UPDOWNPLUS2) want = notes.length * 2 + 1
      else if (st.style >= UP2) want = notes.length * 2
      let skip = st.inv
      let pos = 0
      for (let oct = 0; oct < 3 && pos < want; oct++) {
        for (let j = 0; j < 12; j++) {
          if (skip > 0) skip--
          else if (notes.includes(j)) {
            st.map[pos++] = oct * 12 + j
            if (pos >= want) break
          }
        }
      }
      st.mapLen = pos
    }
    const reset = () => {
      build()
      st.idx = -1
      st.dir = 0
      st.note = 0
    }
    const upDown = (top) => {
      if (st.dir === 0) {
        if (st.idx < 0) st.idx = 0
        st.note = at(st.idx)
        st.idx++
        if (at(st.idx) < 0) {
          st.dir = 1
          st.idx -= 2
        }
      } else {
        if (at(st.idx) < 0) st.idx = top
        st.note = at(st.idx)
        st.idx--
        if (st.idx < 0) {
          st.dir = 0
          st.idx = 1
        }
      }
    }
    reset()
    return {
      step(c, s, inv) {
        inv = Math.min(inv, CHORDS[c].length - 1)
        if (c !== st.chord || s !== st.style || inv !== st.inv) {
          Object.assign(st, { chord: c, style: s, inv })
          reset()
        }
        const n = CHORDS[st.chord].length
        switch (st.style) {
          case UP:
          case UP2:
            if (st.idx < 0 || at(st.idx) < 0) st.idx = 0
            st.note = at(st.idx++)
            break
          case DOWN:
          case DOWN2:
            if (st.idx < 0 || at(st.idx) < 0) st.idx = st.style === DOWN ? n - 1 : 2 * n - 1
            st.note = at(st.idx--)
            break
          case UPDOWN:
          case UPDOWNPLUS:
            upDown(n - 1)
            break
          case UPDOWN2:
          case UPDOWNPLUS2:
            upDown(2 * n - 1)
            break
          case RANDOM:
          case RANDOM2:
            if (st.mapLen <= 1) st.idx = 0
            else if (st.idx < 0 || st.idx >= st.mapLen) st.idx = nextRandom() % st.mapLen
            else {
              let v = nextRandom() % (st.mapLen - 1)
              if (v >= st.idx) v++
              st.idx = v
            }
            st.note = at(st.idx)
            break
          default: {
            if (st.mapLen <= 1) st.idx = 0
            else {
              let up
              if (st.idx <= 0) up = true
              else if (st.idx + 1 >= st.mapLen) up = false
              else up = (nextRandom() & 1) !== 0
              st.idx += up ? 1 : -1
            }
            st.note = at(st.idx)
          }
        }
        if (st.note < 0) st.note = 0
      },
      pitchSemitone(root) {
        let p = st.note + root
        while (p > 59) p -= 12
        return Math.max(0, p)
      },
    }
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-arp.cpp) with the core's panel mapping. Returns the F3 and F4 volts
  // and the LED brightness per sample.
  function rackReference({ pitch = 0, chord = 0, style = 0, inv = 0, ins, sampleRate }) {
    const dt = f(1 / sampleRate)
    const select = (v, count) => Math.min(count - 1, Math.trunc(f(rackClamp(f(v), 0, 1) * count)))
    const core = arpCore()
    const clock = rackSchmitt()
    let clockHigh = false
    let remaining = 0
    let armed = false
    let high = false
    const len = ins[F1].length
    const out = { pitch: new Float64Array(len), gate: new Float64Array(len), led: new Float64Array(len) }
    for (let s = 0; s < len; s++) {
      const pitch01 = rackClamp(f(f(pitch) + f(ins[F2][s] / 5)), 0, 1)
      const root = select(pitch01, 36)
      const x = ins[F1][s]
      if (clock(x)) {
        core.step(select(chord, 16), select(style, 12), inv)
        remaining = f(0.002)
        armed = true
        high = false
      }
      // rackSchmitt() hides its state, so track isHigh() beside it.
      if (x >= 1) clockHigh = true
      else if (x <= 0.1) clockHigh = false
      if (!clockHigh) {
        armed = false
        high = false
      } else if (armed) {
        remaining = f(remaining - dt)
        if (remaining <= 0) {
          armed = false
          high = true
        }
      }
      out.pitch[s] = f(core.pitchSemitone(root) / 12)
      out.gate[s] = high ? 10 : 0
      out.led[s] = f(core.pitchSemitone(root) / 60)
    }
    return out
  }

  it('describes a clock input, a pitch CV input, a 0..5 V pitch output and a 0..10 V gate output', () => {
    expect(desc.inputs.map((j) => [j.short, j.kind])).toEqual([
      ['F1', 'trigger'],
      ['F2', 'cv'],
    ])
    // The arpeggio steps only on a clock edge, so a new bench starts F1 on
    // the bench clock.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['clock', 'off'])
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([
      ['F3', 'cv', [0, 5]],
      ['F4', 'gate', [0, 10]],
    ])
    const inv = desc.controls[3]
    expect([inv.type, inv.min, inv.max, inv.default, inv.snap]).toEqual(['knob', 0, 3, 0, true])
    expect([0, 1, 2, 3].map((v) => controlText(inv, v))).toEqual(['Root position', '1st', '2nd', '3rd'])
    expect(desc.settings).toEqual([])
    expect(defaultMonitor(desc.outputs)).toBe(desc.outputs[0].index)
  })

  it('matches a JS copy of the Rack module at 48000 and 44100 Hz', async () => {
    const cases = [
      // Defaults: Maj add2, up, on the bench clock.
      { sources: [['clock']], bpm: 240 },
      // Every style over a seven-note scale, with an LFO on the pitch CV.
      ...[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((st) => ({
        pitch: 0.3,
        chord: chordKnob(14),
        style: styleKnob(st),
        sources: [
          ['clock', { width: 20 }],
          ['lfo', { rate: 0.7, level: 2 }],
        ],
        bpm: 480,
      })),
      // Each inversion on m7 add2 add6, a fast narrow clock, a negative CV.
      ...[0, 1, 2, 3].map((inv) => ({
        chord: chordKnob(10),
        style: styleKnob(9),
        inv,
        sources: [
          ['clock', { width: 5 }],
          ['voltage', { volts: -1 }],
        ],
        bpm: 900,
      })),
      // A slow sine on F1 crosses the Schmitt thresholds gradually.
      { chord: chordKnob(9), style: styleKnob(2), sources: [['lfo', { rate: 5, level: 1.2 }]] },
      // Knobs on the selection edges, and the CV pushing the root past the top.
      {
        pitch: f(35 / 36),
        chord: f(1 / 16),
        style: f(4 / 12),
        inv: 2,
        sources: [['clock'], ['voltage', { volts: 3 }]],
        bpm: 300,
      },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { outs, ins, lights } = await run({ ...c, sampleRate, seconds: 2 })
        const ref = rackReference({ ...c, ins, sampleRate })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        expect(worstDiff(outs[0], ref.pitch), label).toBeLessThan(0.001)
        expect(worstDiff(outs[1], ref.gate), label).toBe(0)
        expect(
          worstDiff(
            lights,
            lights.map((_, b) => ref.led[b * BLOCK + BLOCK - 1]),
          ),
          label,
        ).toBeLessThan(1e-6)
        expect(risingEdges(outs[1]).length, label).toBeGreaterThan(3)
      }
    }
  })

  // The notes played, in semitones: the pitch output at each gate rise.
  const notesOf = (outs) => risingEdges(outs[1]).map((e) => Math.round(outs[0][e] * 12))
  // A 10 Hz clock on F1 for two seconds gives 19 notes (the first edge only
  // sets the Schmitt trigger).
  const play = (opts) => run({ sources: [['clock']], bpm: 600, seconds: 2, ...opts }).then((r) => notesOf(r.outs))

  it('plays each of the 16 chords upward, note by note, by the Chord knob', async () => {
    for (let i = 0; i < 16; i++) {
      const notes = await play({ chord: chordKnob(i) })
      const n = CHORDS[i].length
      expect(notes.slice(0, 2 * n), `chord ${i}`).toEqual([...CHORDS[i], ...CHORDS[i]])
    }
  })

  it('walks the chord in each of the 12 patterns, by the Style knob', async () => {
    const major = chordKnob(5)
    const want = {
      [UP]: [0, 4, 7, 0, 4, 7],
      [DOWN]: [7, 4, 0, 7, 4, 0],
      [UPDOWN]: [0, 4, 7, 4, 0, 4, 7, 4],
      [UPDOWNPLUS]: [0, 4, 7, 12, 7, 4, 0, 4, 7, 12],
      [UP2]: [0, 4, 7, 12, 16, 19, 0],
      [DOWN2]: [19, 16, 12, 7, 4, 0, 19],
      [UPDOWN2]: [0, 4, 7, 12, 16, 19, 16, 12, 7, 4, 0, 4],
      [UPDOWNPLUS2]: [0, 4, 7, 12, 16, 19, 24, 19, 16, 12, 7, 4, 0, 4],
    }
    for (const [st, seq] of Object.entries(want)) {
      const notes = await play({ chord: major, style: styleKnob(Number(st)) })
      expect(notes.slice(0, seq.length), `style ${st}`).toEqual(seq)
    }
    // The random patterns never repeat a note and reach every note of the run.
    for (const [st, pool] of [
      [RANDOM, [0, 4, 7]],
      [RANDOM2, [0, 4, 7, 12, 16, 19]],
    ]) {
      const notes = await play({ chord: major, style: styleKnob(st), seconds: 4 })
      expect(
        notes.every((n) => pool.includes(n)),
        `style ${st}`,
      ).toBe(true)
      expect(new Set(notes).size, `style ${st}`).toBe(pool.length)
      expect(
        notes.slice(1).every((n, i) => n !== notes[i]),
        `style ${st}`,
      ).toBe(true)
    }
    // The random walks move one place up or down the run on each note.
    for (const [st, pool] of [
      [WALK, [0, 4, 7]],
      [WALK2, [0, 4, 7, 12, 16, 19]],
    ]) {
      const places = (await play({ chord: major, style: styleKnob(st), seconds: 4 })).map((n) => pool.indexOf(n))
      expect(
        places.every((p) => p >= 0),
        `style ${st}`,
      ).toBe(true)
      expect(
        places.slice(1).every((p, i) => Math.abs(p - places[i]) === 1),
        `style ${st}`,
      ).toBe(true)
      expect(new Set(places).size, `style ${st}`).toBe(pool.length)
    }
  })

  it('skips semitone slots from the bottom of the chord by the Inversion knob, up to one less than the notes', async () => {
    const maj2 = { chord: chordKnob(0) }
    expect((await play({ ...maj2, inv: 0 })).slice(0, 4)).toEqual([0, 2, 4, 7])
    expect((await play({ ...maj2, inv: 1 })).slice(0, 4)).toEqual([2, 4, 7, 12])
    // Slot 1 is not in the chord, so inversion 2 plays as inversion 1.
    expect((await play({ ...maj2, inv: 2 })).slice(0, 4)).toEqual([2, 4, 7, 12])
    expect((await play({ ...maj2, inv: 3 })).slice(0, 4)).toEqual([4, 7, 12, 14])
    // Root and 5th has two notes, so inversion 3 acts as inversion 1.
    expect((await play({ chord: chordKnob(6), inv: 3 })).slice(0, 4)).toEqual([7, 12, 7, 12])
  })

  it('restarts the run when the chord changes', async () => {
    const { engine, outs } = await run({ chord: chordKnob(5), sources: [['clock']], bpm: 600, seconds: 0.35 })
    expect(notesOf(outs)).toEqual([0, 4, 7])
    engine.setControl(CHORD, chordKnob(3))
    const blocks = Math.ceil((0.35 * SR) / BLOCK)
    const after = [new Float32Array(blocks * BLOCK), new Float32Array(blocks * BLOCK)]
    for (let b = 0; b < blocks; b++) engine.process().forEach(({ buf }, j) => after[j].set(buf, b * BLOCK))
    expect(notesOf(after).slice(0, 3)).toEqual([0, 4, 7])
  })

  it('moves the root 0-35 semitones by the Pitch knob', async () => {
    for (const k of [0, 5, 12, 35]) {
      const notes = await play({ chord: chordKnob(6), pitch: (k + 0.5) / 36 })
      expect(notes.slice(0, 4), `root ${k}`).toEqual([k, k + 7, k, k + 7])
    }
  })

  it('adds the F2 CV to the Pitch knob, 5 V for the whole root range, without a clock', async () => {
    const cases = [
      [0, 5, 35],
      [0, 2.5, 18],
      [0, 1, 7],
      [1, -5, 0],
      [0.5, -1, 10],
    ]
    for (const [pitch, volts, semis] of cases) {
      const { outs } = await run({ pitch, sources: [null, ['voltage', { volts }]], seconds: 0.05 })
      expect(
        outs[0].every((v) => v === f(semis / 12)),
        `pitch ${pitch} F2 ${volts} V`,
      ).toBe(true)
      expect(outs[1].every((v) => v === 0)).toBe(true)
    }
  })

  it('raises the gate 2 ms after each clock edge and drops it with the clock, at 48000 and 44100 Hz', async () => {
    for (const sampleRate of [48000, 44100]) {
      const { outs, ins } = await run({ sources: [['clock', { width: 30 }]], bpm: 300, seconds: 2, sampleRate })
      const gate = outs[1]
      // The clock rises at sample 0, which risingEdges() skips; the Schmitt
      // trigger also skips that first rise, as it starts uninitialized.
      expect(gate.every((v) => v === 0 || v === 10)).toBe(true)
      const clockUp = risingEdges(ins[F1])
      const gateUp = risingEdges(gate)
      expect(gateUp.length).toBe(clockUp.length)
      gateUp.forEach((e, i) => {
        expect(Math.abs(e - clockUp[i] - 0.002 * sampleRate), `${sampleRate} Hz`).toBeLessThanOrEqual(1.5)
      })
      // The gate is high exactly while the clock is high and 2 ms have passed.
      const clockDown = risingEdges(
        ins[F1].map((v) => -v),
        -0.1,
      )
      const gateDown = risingEdges(
        gate.map((v) => -v),
        -1,
      )
      expect(gateDown).toEqual(clockDown.slice(-gateDown.length))
    }
  })

  it('steps on a clock that reaches 1 V, and not on one that stops short of it', async () => {
    // A square LFO swings between -level and +level volts, 4 times a second.
    const square = (level) => ['lfo', { rate: 4, level, shape: 3 }]
    expect((await play({ sources: [square(1)] })).length).toBeGreaterThan(5)
    expect(await play({ sources: [square(0.95)] })).toEqual([])
  })

  it('lights the LED in step with the pitch output, 1 at 5 V', async () => {
    const { outs, lights } = await run({
      chord: chordKnob(14),
      style: styleKnob(UP2),
      pitch: 0.7,
      sources: [['clock']],
      bpm: 600,
      seconds: 2,
    })
    lights.forEach((l, b) => expect(Math.abs(l - outs[0][b * BLOCK + BLOCK - 1] / 5)).toBeLessThan(1e-6))
    expect(new Set(lights).size).toBeGreaterThan(5)
  })

  it('stays inside its ranges with no NaN at every knob and CV extreme', async () => {
    for (const pitch of [0, 1]) {
      for (const chord of [0, 1]) {
        for (const style of [0, 1]) {
          for (const inv of [0, 3]) {
            for (const volts of [-5, 10]) {
              const sources = [['clock'], ['voltage', { volts }]]
              const { outs, lights } = await run({ pitch, chord, style, inv, sources, bpm: 2000, seconds: 0.5 })
              const label = `pitch ${pitch} chord ${chord} style ${style} inv ${inv} F2 ${volts} V`
              expect(
                outs[0].every((v) => Number.isFinite(v) && v >= 0 && v <= 5),
                label,
              ).toBe(true)
              expect(
                outs[1].every((v) => v === 0 || v === 10),
                label,
              ).toBe(true)
              expect(
                lights.every((l) => l >= 0 && l <= 1),
                label,
              ).toBe(true)
            }
          }
        }
      }
    }
  })

  it('reads a NaN on F2 as the top of its range, ignores a NaN on F1, and recovers', async () => {
    const nan = ['voltage', { volts: NaN }]
    const top = await run({ sources: [null, nan], seconds: 0.05 })
    expect(top.outs[0].every((v) => v === f(35 / 12))).toBe(true)
    const { engine, outs } = await run({ sources: [nan, nan], seconds: 0.5 })
    expect(outs[1].every((v) => v === 0)).toBe(true)
    engine.setSource(F1, 'clock')
    engine.setSource(F2, 'voltage', { volts: 0 })
    engine.setBpm(600)
    const blocks = Math.ceil((2 * SR) / BLOCK)
    const after = [new Float32Array(blocks * BLOCK), new Float32Array(blocks * BLOCK)]
    for (let b = 0; b < blocks; b++) engine.process().forEach(({ buf }, j) => after[j].set(buf, b * BLOCK))
    expect(after[0].every((v) => Number.isFinite(v) && v >= 0 && v <= 5)).toBe(true)
    expect(notesOf(after).slice(0, 8)).toEqual([0, 2, 4, 7, 0, 2, 4, 7])
  })

  it('puts a NaN control back to its default', async () => {
    const { engine } = await load(desc)
    engine.setControl(PITCH, 0.5)
    engine.wm.wm_set_control(PITCH, NaN)
    const out = engine.process()[0].buf
    expect(out.every((v) => v === 0)).toBe(true)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod1-divmult'))('mod1-divmult behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-divmult')
  const [RATIO_A, RATIO_B, WIDTH, RESET] = [0, 1, 2, 3]
  const [A, B, THRU] = [0, 1, 2]
  // The ratio dial: index 8 is x1, the left side multiplies and the right
  // side divides (DivMultCore.h). POT[i] is the middle of slot i.
  const NAMES = [
    'x16',
    'x7',
    'x6',
    'x5',
    'x4',
    'x3',
    'swing 2',
    'x2',
    'x1',
    '/2',
    '/2 offset 1',
    '/3',
    '/4',
    '/4 offset 2',
    '/6',
    '/8',
    '/16',
    '/24',
    '/32',
    '/64',
    '/96',
  ]
  const POT = NAMES.map((_, i) => (i + 0.5) / 21)
  const UNITY = 8

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-divmult.cpp) around a JS copy of sc::DivMultCore (DivMultCore.h).
  // `controlsAt(b)` gives the four control values for block b, as the bench
  // set them; the glue reads controls once per block, and the core gets the
  // same values on each sample, as in Rack. Returns the three outputs per
  // sample and the LED at the end of each block.
  function rackReference({ controlsAt, ins, sampleRate }) {
    const dt = f(1 / sampleRate)
    const TRIG = f(0.01)
    const HYST = f(0.2)
    const MUL = [16, 7, 6, 5, 4, 3, 3, 2, 1]
    const DIV = [2, 2, 3, 4, 4, 6, 8, 16, 24, 32, 64, 96]
    const OFF = [0, 1, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0]
    const isDiv = (o) => o > UNITY
    const fromPot = (p) => Math.min(20, Math.max(0, Math.trunc(f(scClamp(p, 0, 1) * 21))))
    const hyst = (p, cur) => {
      const x = f(scClamp(p, 0, 1) * 21)
      return x >= f(cur + 1 + HYST) || x < f(cur - HYST) ? fromPot(p) : cur
    }
    const tracks = [0, 1, 2].map(() => ({}))
    let pw = 0.5
    let sinceClock = 0
    let period = 0
    let havePeriod = false
    const divGateClocks = (P) => Math.max(0, Math.min(P - 1, Math.trunc(f(pw * P))))
    const multGateSec = (jump) => {
      let g = f(pw * jump)
      if (g < TRIG) g = TRIG
      const cap = f(jump * f(0.95))
      return g > cap ? cap : g
    }
    const resetTrack = (tr) => {
      tr.gate = false
      tr.trigLeft = -1
      tr.elapsed = 0
      tr.jump = 0
      if (isDiv(tr.option)) {
        tr.divCount = OFF[tr.option - UNITY - 1]
        tr.total = 1
        tr.maxPulses = 1
      } else {
        tr.maxPulses = MUL[tr.option]
        tr.total = tr.maxPulses
      }
    }
    const coreReset = () => {
      sinceClock = 0
      period = 0
      havePeriod = false
      for (const tr of tracks) resetTrack(tr)
    }
    // The core's member defaults, before any reset.
    for (const tr of tracks)
      Object.assign(tr, {
        option: UNITY,
        divCount: 0,
        elapsed: 0,
        jump: 0,
        total: 1,
        maxPulses: 1,
        gate: false,
        trigLeft: -1,
        pending: UNITY,
        wait: -1,
      })
    const setOption = (t, opt) => {
      const tr = tracks[t]
      if (opt === tr.option) {
        tr.wait = -1
        return
      }
      if (tr.wait < 0 || opt !== tr.pending) {
        tr.pending = opt
        tr.wait = 16
      } else if (tr.wait === 0) {
        tr.option = opt
        tr.wait = -1
        resetTrack(tr)
      } else tr.wait--
    }
    const step = (clockEdge) => {
      sinceClock = f(sinceClock + dt)
      for (const tr of tracks) {
        const dividing = isDiv(tr.option)
        if (!dividing) tr.elapsed = f(tr.elapsed + dt)
        if (tr.trigLeft >= 0) {
          tr.trigLeft = f(tr.trigLeft - dt)
          if (tr.trigLeft <= 0) {
            tr.trigLeft = -1
            tr.gate = false
          }
          continue
        }
        if (dividing) {
          const P = DIV[tr.option - UNITY - 1]
          const g = divGateClocks(P)
          if (g !== 0 && tr.gate && tr.divCount + 1 <= P - g) tr.gate = false
        } else if (
          tr.gate &&
          tr.jump > 0 &&
          tr.total <= tr.maxPulses &&
          tr.elapsed >= f(f(tr.jump * (tr.total - 1)) + multGateSec(tr.jump))
        )
          tr.gate = false
      }
      if (clockEdge) {
        const p = sinceClock
        sinceClock = 0
        if (p >= f(0.002) && p <= 20) {
          period = p
          havePeriod = true
        }
        for (const tr of tracks) {
          if (isDiv(tr.option)) {
            const P = DIV[tr.option - UNITY - 1]
            if (tr.divCount === 0) {
              tr.divCount = P - 1
              tr.gate = true
              tr.trigLeft = -1
              if (divGateClocks(P) === 0) tr.trigLeft = TRIG
            } else tr.divCount--
          } else if (tr.total >= tr.maxPulses) {
            tr.maxPulses = MUL[tr.option]
            tr.jump = havePeriod ? f(period / tr.maxPulses) : 0
            tr.elapsed = 0
            tr.total = 1
            tr.gate = true
            tr.trigLeft = -1
            if (tr.jump <= 0) {
              tr.trigLeft = TRIG
              tr.total = tr.maxPulses
            }
          }
        }
      }
      for (const tr of tracks) {
        if (isDiv(tr.option) || tr.jump <= 0) continue
        if (tr.total < tr.maxPulses && tr.elapsed >= f(tr.jump * tr.total)) {
          if (!(tr.option === 6 && tr.total === 1)) {
            tr.gate = true
            tr.trigLeft = -1
          }
          tr.total++
        }
      }
    }

    // Rack calls onReset() only on a user reset; the glue's wm_init() calls
    // it once, so start from a reset core here too.
    coreReset()
    const clockIn = rackSchmitt()
    let btnLast = null
    let light = 0
    const n = ins[0].length
    const outs = [0, 1, 2].map(() => new Float32Array(n))
    const lights = []
    for (let b = 0; b < n / BLOCK; b++) {
      const c = controlsAt(b)
      for (let s = b * BLOCK; s < (b + 1) * BLOCK; s++) {
        const down = c[RESET] > 0.5
        if (btnLast === false && down) coreReset()
        btnLast = down
        setOption(0, hyst(c[RATIO_A], tracks[0].option))
        setOption(1, hyst(c[RATIO_B], tracks[1].option))
        setOption(2, UNITY)
        pw = scClamp(c[WIDTH], 0, 1)
        step(clockIn(ins[0][s]))
        const [a, bb, thru] = tracks.map((tr) => tr.gate)
        outs[0][s] = a ? 10 : 0
        outs[1][s] = bb ? 10 : 0
        outs[2][s] = thru ? 10 : 0
        light = smoothLight(light, a ? 1 : bb ? f(0.4) : thru ? f(0.1) : 0, dt)
      }
      lights.push(light)
    }
    return { outs, lights }
  }

  // Run `seconds` with the given knobs and F1 source. `changes` maps a block
  // number to control values set before that block; `pressBlocks` lists the
  // blocks before which the Reset button is pressed. Returns the outputs, F1
  // as the source filled it, the LED after each block and the control values
  // the wasm saw in each block.
  async function run({
    a = POT[UNITY],
    b = POT[UNITY],
    width = 0.5,
    source = ['clock'],
    bpm = 120,
    changes = {},
    pressBlocks = [],
    seconds = 2,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setBpm(bpm)
    const c = [a, b, width, 0]
    engine.setControl(RATIO_A, a)
    engine.setControl(RATIO_B, b)
    engine.setControl(WIDTH, width)
    if (source) engine.setSource(0, source[0], source[1])
    else engine.setSource(0, 'off')
    const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
    const outs = [0, 1, 2].map(() => new Float32Array(blocks * BLOCK))
    const in0 = new Float32Array(blocks * BLOCK)
    const lights = []
    const seen = []
    for (let k = 0; k < blocks; k++) {
      for (const [i, v] of Object.entries(changes[k] ?? {})) {
        c[i] = v
        engine.setControl(Number(i), v)
      }
      const pressed = pressBlocks.includes(k)
      if (pressed) press(engine, RESET)
      seen.push([...c.slice(0, 3), pressed ? 1 : 0])
      engine.process().forEach(({ buf }, j) => outs[j].set(buf, k * BLOCK))
      in0.set(engine.inputs[0].buf, k * BLOCK)
      lights.push(engine.lights()[0])
    }
    return { engine, outs, ins: [in0], lights, seen }
  }

  // Run the wasm and the JS copy of the Rack module on the same input.
  async function compare(opts) {
    const r = await run(opts)
    const ref = rackReference({ controlsAt: (k) => r.seen[k], ins: r.ins, sampleRate: opts.sampleRate ?? SR })
    return { ...r, ref }
  }

  it('matches a JS copy of the Rack module sample for sample, at 48000 and 44100 Hz', async () => {
    const at = (s) => Math.round((s * SR) / BLOCK)
    const cases = [
      // Both tracks at x1 at the defaults.
      {},
      // A multiplied and a divided track off one clock.
      { a: POT[4], b: POT[11] },
      // Swing 2 against /2 offset 1, narrow pulses.
      { a: POT[6], b: POT[10], width: 0 },
      // x16 against /4 offset 2, full width, at a fast clock.
      { a: POT[0], b: POT[13], width: 1, bpm: 300 },
      // An LFO square wave whose rate is not a whole number of samples, and
      // a narrow clock gate.
      { a: POT[7], b: POT[15], width: 0.3, source: ['lfo', { rate: 3.3, level: 5, shape: 3 }] },
      { a: POT[1], b: POT[9], width: 0.8, source: ['clock', { width: 5 }], bpm: 200 },
      // Knobs that move during the run, onto and across slot edges, and
      // Reset presses.
      {
        a: POT[3],
        b: POT[12],
        changes: {
          [at(0.6)]: { [RATIO_A]: f(4 / 21) },
          [at(0.9)]: { [RATIO_A]: f(4.21 / 21), [WIDTH]: 0.1 },
          [at(1.3)]: { [RATIO_B]: POT[20], [WIDTH]: 0.9 },
          [at(2.1)]: { [RATIO_A]: f(3.85 / 21), [RATIO_B]: POT[5] },
        },
        pressBlocks: [at(0.75), at(1.8), at(2.5)],
      },
      // Every knob at both ends.
      { a: 0, b: 1, width: 0 },
      { a: 1, b: 0, width: 1 },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { outs, ref, lights } = await compare({ ...c, sampleRate, seconds: 3 })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        for (const j of [A, B, THRU]) {
          expect(worstDiff(outs[j], ref.outs[j]), `${label}, output ${j}`).toBe(0)
          expect(risingEdges(outs[j]).length, `${label}, output ${j}`).toBeGreaterThan(0)
        }
        expect(worstDiff(lights, ref.lights), `${label}, LED`).toBeLessThan(1e-6)
      }
    }
  })

  it('describes three 0..10 V gate outputs and a clock input that starts on the bench clock', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([
      ['F2', 'gate', [0, 10]],
      ['F3', 'gate', [0, 10]],
      ['F4', 'gate', [0, 10]],
    ])
    expect(desc.inputs.map((j) => [j.short, j.kind])).toEqual([['F1', 'trigger']])
    // The module does nothing until a clock comes, so a new bench starts F1
    // on the bench clock.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['clock'])
    expect(desc.controls[3].type).toBe('button')
    expect(desc.settings).toEqual([])
    expect(defaultMonitor(desc.outputs)).toBe(desc.outputs[0].index)
  })

  // Pulses per 96 clocks on each dividing slot, and per 8 clocks on each
  // multiplying slot, from the two GRAINS tables. Swing 2 drops the middle
  // pulse of x3. /64 fires on clocks 1 and 65 of 96.
  const DIV_COUNTS = { 9: 48, 10: 48, 11: 32, 12: 24, 13: 24, 14: 16, 15: 12, 16: 6, 17: 4, 18: 3, 19: 2, 20: 1 }
  const MUL_COUNTS = { 0: 128, 1: 56, 2: 48, 3: 40, 4: 32, 5: 24, 6: 16, 7: 16, 8: 8 }

  // Pulse lengths in seconds, at each rising edge. A pulse still high at
  // the end of the run does not count.
  const lengths = (out, sampleRate = SR) =>
    risingEdges(out)
      .map((e) => {
        let len = 0
        while (e + len < out.length && out[e + len] === 10) len++
        return e + len < out.length ? len / sampleRate : null
      })
      .filter((len) => len !== null)

  // The bench clock adds up its beat in steps, so an edge can land one
  // sample off the exact time.
  const expectNear = (edges, want, label) => {
    expect(edges.length, label).toBe(want.length)
    edges.forEach((e, i) => expect(Math.abs(e - want[i]), `${label}, edge ${i}`).toBeLessThanOrEqual(1))
  }

  it('stays silent with no clock', async () => {
    const { outs, lights } = await run({ a: POT[0], b: POT[20], source: null })
    for (const out of outs) expect(out.every((v) => v === 0)).toBe(true)
    expect(lights.every((v) => v === 0)).toBe(true)
  })

  it('divides the clock by each dividing slot, on either ratio knob', async () => {
    // 1200 BPM: a clock edge every 50 ms. The bench clock is already high on
    // the first sample, so the trigger only sets its state there; the run
    // holds the edges of beats 1 to 96.
    for (const [slot, want] of Object.entries(DIV_COUNTS)) {
      for (const [knob, j] of [
        ['a', A],
        ['b', B],
      ]) {
        const { outs } = await run({ [knob]: POT[slot], width: 0, bpm: 1200, seconds: 96.5 * 0.05 })
        expect(risingEdges(outs[j]).length, `${NAMES[slot]} on ${knob}`).toBe(want)
        expect(risingEdges(outs[THRU]).length).toBe(96)
      }
    }
  })

  it('multiplies the clock by each multiplying slot, on either ratio knob', async () => {
    // 120 BPM: count the pulses of beats 2 to 9, after the first edge has
    // measured the period.
    const from = 2 * 24000 - 10
    const to = 10 * 24000 - 10
    for (const [slot, want] of Object.entries(MUL_COUNTS)) {
      for (const [knob, j] of [
        ['a', A],
        ['b', B],
      ]) {
        const { outs } = await run({ [knob]: POT[slot], seconds: 5.2 })
        const edges = risingEdges(outs[j]).filter((e) => e >= from && e < to)
        expect(edges.length, `${NAMES[slot]} on ${knob}`).toBe(want)
      }
    }
  })

  it('places the swing 2 pulses on the beat and at two thirds of it', async () => {
    const { outs } = await run({ a: POT[6], seconds: 3.2 })
    const edges = risingEdges(outs[A]).filter((e) => e >= 2 * 24000 - 10)
    const beat = 24000
    for (const e of edges) {
      const phase = ((e + 10) % beat) - 10
      expect(
        [0, 16000].some((p) => Math.abs(phase - p) <= 2),
        `edge at ${e}`,
      ).toBe(true)
    }
    expect(edges.length).toBeGreaterThanOrEqual(4)
  })

  it('fires /2 offset 1 one clock after /2, and /4 offset 2 two clocks after /4', async () => {
    const pair = async (a, b) => {
      const { outs } = await run({ a: POT[a], b: POT[b], width: 0, seconds: 4.2 })
      return [risingEdges(outs[A]), risingEdges(outs[B])]
    }
    const [half, halfOff] = await pair(9, 10)
    expectNear(
      halfOff.slice(0, 3),
      half.slice(0, 3).map((e) => e + 24000),
      '/2 offset 1',
    )
    const [quarter, quarterOff] = await pair(12, 13)
    expectNear(quarterOff.slice(0, 1), [quarter[0] + 2 * 24000], '/4 offset 2')
  })

  it('repeats the clock on F4 whatever the ratio knobs say', async () => {
    for (const [a, b] of [
      [0, 1],
      [1, 0],
      [POT[6], POT[13]],
    ]) {
      const { outs } = await run({ a, b, seconds: 4.2 })
      expectNear(
        risingEdges(outs[THRU]),
        [1, 2, 3, 4, 5, 6, 7, 8].map((k) => k * 24000),
        `${a} ${b}`,
      )
    }
  })

  it('sets the pulse width: whole clocks when dividing, a share of the sub-beat when multiplying', async () => {
    // /4 at 120 BPM: a clock every 0.5 s. Width rounds down to whole clocks,
    // never all four; at zero the output sends a 10 ms trigger.
    for (const [width, want] of [
      [0, 0.01],
      [0.3, 0.5],
      [0.5, 1],
      [1, 1.5],
    ]) {
      const { outs } = await run({ a: POT[12], width, seconds: 5 })
      for (const len of lengths(outs[A])) expect(len, `/4 width ${width}`).toBeCloseTo(want, 3)
    }
    // x2 at 120 BPM: a sub-beat of 0.25 s. Width is a share of it, at least
    // 10 ms and at most 95 %.
    for (const [width, want] of [
      [0, 0.01],
      [0.5, 0.125],
      [1, 0.2375],
    ]) {
      const { outs } = await run({ a: POT[7], width, seconds: 3 })
      // Skip the first pulse: the first edge has no measured period before it.
      for (const len of lengths(outs[A]).slice(2)) expect(len, `x2 width ${width}`).toBeCloseTo(want, 3)
    }
  })

  it('restarts every track on the Reset button', async () => {
    // /4 at 120 BPM: pulses on clocks 1, 5, 9. A press at 1.2 s restarts the
    // count, so the next pulse comes on the next clock, at 1.5 s.
    const press12 = Math.round((1.2 * SR) / BLOCK)
    const { outs } = await run({ a: POT[12], width: 0, pressBlocks: [press12], seconds: 4.2 })
    expectNear(
      risingEdges(outs[A]),
      [0.5, 1.5, 3.5].map((t) => t * SR),
      'with Reset',
    )
    const plain = await run({ a: POT[12], width: 0, seconds: 4.2 })
    expectNear(
      risingEdges(plain.outs[A]),
      [0.5, 2.5].map((t) => t * SR),
      'without Reset',
    )
  })

  it('changes a ratio only past a fifth of a slot into the next one', async () => {
    // From x4 (slot 4), a knob a tenth into slot 5 keeps x4; three tenths
    // in moves to x3. The knob moves at 1.1 s; count beats 3 to 7, from
    // 1.5 s on.
    const at = Math.round((1.1 * SR) / BLOCK)
    const count = async (knob) => {
      const { outs } = await run({ a: POT[4], changes: { [at]: { [RATIO_A]: knob } }, seconds: 4.1 })
      return risingEdges(outs[A]).filter((e) => e >= 3 * 24000 - 10 && e < 8 * 24000 - 10).length
    }
    expect(await count(5.1 / 21)).toBe(5 * 4)
    expect(await count(5.3 / 21)).toBe(5 * 3)
  })

  it('lights the LED full for track A, 0.4 for track B alone and 0.1 for the thru alone', async () => {
    // A at x1 with B and the thru: full.
    const both = await run({ seconds: 2 })
    expect(Math.max(...both.lights)).toBe(1)
    // At 1200 BPM a clock comes every 50 ms. A at /96 rises on clock 1 and,
    // at half width, holds 48 clocks, to 2.45 s. After that B at x1 and the
    // thru share each 25 ms gate: 0.4. The middle of each gate is the block
    // at clock + 12.5 ms.
    const mid = (clock) => Math.round(((clock * 0.05 + 0.0125) * SR) / BLOCK)
    const bOnly = await run({ a: POT[20], width: 0.5, bpm: 1200, seconds: 3.2 })
    for (const clock of [55, 56, 57, 58]) expect(bOnly.lights[mid(clock)], `clock ${clock}`).toBe(f(0.4))
    // Both tracks at /96: only the thru plays.
    const thruOnly = await run({ a: POT[20], b: POT[20], width: 0.5, bpm: 1200, seconds: 3.2 })
    for (const clock of [55, 56, 57, 58]) expect(thruOnly.lights[mid(clock)], `clock ${clock}`).toBe(f(0.1))
    // With the clock gone, the LED fades out.
    const { engine } = thruOnly
    engine.setSource(0, 'off')
    render(engine, 0.5)
    expect(engine.lights()[0]).toBeLessThan(0.001)
  })

  it('stays at 0 or 10 V with no NaN and the LED inside 0..1 at every knob extreme', async () => {
    for (const a of [0, 1]) {
      for (const b of [0, 1]) {
        for (const width of [0, 1]) {
          for (const source of [
            ['clock', { width: 1 }],
            ['lfo', { rate: 20, level: 5, shape: 3 }],
            ['voltage', { volts: 10 }],
          ]) {
            const { outs, lights } = await run({ a, b, width, source, bpm: 600, seconds: 1 })
            const label = `a ${a} b ${b} width ${width} ${source[0]}`
            for (const out of outs)
              expect(
                out.every((v) => v === 0 || v === 10),
                label,
              ).toBe(true)
            expect(
              lights.every((v) => Number.isFinite(v) && v >= 0 && v <= 1),
              label,
            ).toBe(true)
          }
        }
      }
    }
  })

  it('ignores a NaN on F1 and recovers', async () => {
    const { engine, outs } = await run({ source: ['voltage', { volts: NaN }], seconds: 0.5 })
    for (const out of outs) expect(out.every((v) => v === 0)).toBe(true)
    engine.setSource(0, 'clock')
    const after = [A, B, THRU].map(() => [])
    for (let k = 0; k < Math.ceil((2 * SR) / BLOCK); k++)
      engine.process().forEach(({ buf }, j) => after[j].push(...buf))
    for (const out of after) {
      expect(out.every((v) => v === 0 || v === 10)).toBe(true)
      expect(risingEdges(out).length).toBeGreaterThanOrEqual(3)
    }
  })

  it('plays as at its defaults after a NaN on each knob', async () => {
    const base = await run({ a: POT[4], seconds: 2 })
    const nanRun = async (index) => {
      const { engine } = await load(desc)
      engine.setBpm(120)
      engine.setControl(RATIO_A, POT[4])
      engine.setControl(index, NaN)
      engine.setSource(0, 'clock')
      const outs = [A, B, THRU].map(() => [])
      for (let k = 0; k < base.outs[0].length / BLOCK; k++)
        engine.process().forEach(({ buf }, j) => outs[j].push(...buf))
      return outs
    }
    const defaults = await run({ seconds: 2 })
    for (const index of [RATIO_B, WIDTH]) {
      const outs = await nanRun(index)
      outs.forEach((out, j) => expect(worstDiff(out, base.outs[j]), `control ${index}, output ${j}`).toBe(0))
    }
    const outs = await nanRun(RATIO_A)
    outs.forEach((out, j) => expect(worstDiff(out, defaults.outs[j]), `control 0, output ${j}`).toBe(0))
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod1-geiger'))('mod1-geiger behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-geiger')
  const [PROB1, PROB2, PROB3, MANUAL] = [0, 1, 2, 3]
  const F1 = 0
  // PROB3 here gives a probability of exactly 1 and is still not Bernoulli
  // mode. Any higher value selects Bernoulli mode, so on PROB3 the
  // always-fire plateau of PROB1 and PROB2 shrinks to this one point.
  const ALWAYS3 = f(1000 / 1023)

  // Run `seconds` and press the Manual clock button before each block in
  // `pressBlocks`. Returns the three outputs, the F1 input as the source
  // filled it, the LED at the end of each block, and the samples where each
  // press acts. `source` sets F1: the bench clock unless a test names
  // another. The same kind again keeps the source's state.
  async function geiger({
    p1 = 0.5,
    p2 = 0.5,
    p3 = 0.5,
    source = ['clock'],
    pressBlocks = [],
    bpm = 120,
    seconds = 1,
    sampleRate = SR,
    engine: given,
  } = {}) {
    const engine = given ?? (await load(desc, sampleRate)).engine
    engine.setBpm(bpm)
    engine.setControl(PROB1, p1)
    engine.setControl(PROB2, p2)
    engine.setControl(PROB3, p3)
    engine.setSource(F1, source[0], source[1])
    const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
    const outs = [0, 1, 2].map(() => new Float32Array(blocks * BLOCK))
    const in1 = new Float32Array(blocks * BLOCK)
    const lights = []
    const presses = []
    for (let b = 0; b < blocks; b++) {
      if (pressBlocks.includes(b)) {
        press(engine, MANUAL)
        presses.push(b * BLOCK)
      }
      engine.process().forEach(({ buf }, j) => outs[j].set(buf, b * BLOCK))
      in1.set(engine.inputs[F1].buf, b * BLOCK)
      lights.push(engine.lights()[0])
    }
    return { engine, outs, in1, lights, presses }
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-geiger.cpp), with the core's geigerMapParams and GeigerCore
  // (GeigerCore.h), seeded as the glue seeds it. `presses` holds the samples
  // where the Manual clock button acts. Returns the three outputs in volts
  // and the LED brightness after each sample.
  function rackReference({ p1, p2, p3, in1, presses = [], sampleRate }) {
    const dt = f(1 / sampleRate)
    const prob = (v) => {
      const x = f(f(v) * f(1023 / 1000))
      return x < 0 ? 0 : x > 1 ? 1 : x
    }
    const [q1, q2, q3] = [prob(p1), prob(p2), prob(p3)]
    const bernoulli = f(p3) > f(1000 / 1023)
    const next = xorshift32(GLUE_SEED)
    const uniform = () => (next() >>> 8) / 16777216
    const clockIn = rackSchmitt()
    const pressAt = new Set(presses)
    let timeSinceClock = f(1)
    let pulseTimer = 0
    let o = [false, false, false]
    let light = 0
    const outs = [0, 1, 2].map(() => new Float32Array(in1.length))
    const lights = new Float32Array(in1.length)
    for (let s = 0; s < in1.length; s++) {
      const clockRose = clockIn(in1[s])
      timeSinceClock = f(timeSinceClock + dt)
      if (clockRose || pressAt.has(s)) {
        o = [false, false, false]
        if (bernoulli) {
          if (uniform() < q1) o[0] = true
          else if (uniform() < q2) o[1] = true
          else o[2] = true
        } else {
          o = [uniform() < q1, uniform() < q2, uniform() < q3]
        }
        let width = f(0.01)
        if (timeSinceClock < f(2 * f(0.01))) width = f(0.5 * timeSinceClock)
        pulseTimer = width
        timeSinceClock = 0
      } else if (pulseTimer > 0) {
        pulseTimer = f(pulseTimer - dt)
        if (pulseTimer <= 0) {
          pulseTimer = 0
          o = [false, false, false]
        }
      }
      o.forEach((on, j) => (outs[j][s] = on ? 10 : 0))
      // Rack's setBrightnessSmooth() with its default lambda of 30.
      const b = o.some((on) => on) ? 1 : 0
      if (b < light) light = f(light + f(f(f(b - light) * 30) * dt))
      else light = b
      lights[s] = light
    }
    return { outs, lights }
  }

  // Share of the F1 clock edges on which each output fired.
  function rates({ outs, in1 }) {
    const clocks = risingEdges(in1).length
    return outs.map((out) => risingEdges(out).length / clocks)
  }

  it('describes three 0..10 V trigger outputs and a clock input that starts on the clock', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([
      ['F2', 'gate', [0, 10]],
      ['F3', 'gate', [0, 10]],
      ['F4', 'gate', [0, 10]],
    ])
    expect(desc.inputs.map((j) => [j.short, j.kind])).toEqual([['F1', 'trigger']])
    // The module does nothing without a clock, so a new bench starts F1 on
    // the bench clock.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['clock'])
    expect(sourceKindsFor('trigger')).toContain('clock')
    expect(desc.controls[MANUAL].type).toBe('button')
    expect(desc.settings).toEqual([])
    expect(controlText(desc.controls[PROB1], 0.5)).toContain('50')
    expect(defaultMonitor(desc.outputs)).toBe(desc.outputs[0].index)
    expect(desc.credit.license).toBe('Apache License 2.0')
    expect(desc.credit.text).toContain('Sean Luke')
    expect(desc.credit.url).toBe('https://github.com/eclab/grains')
  })

  it('stays silent with every source off', async () => {
    const { outs, lights } = await geiger({ p1: 1, p2: 1, p3: ALWAYS3, source: ['off'] })
    for (const out of outs) expect(out.every((v) => v === 0)).toBe(true)
    expect(lights.every((v) => v === 0)).toBe(true)
  })

  it('matches a JS copy of the Rack module sample for sample, at 48000 and 44100 Hz', async () => {
    const cases = [
      // The defaults on the bench clock.
      {},
      // Three different densities on a fast clock.
      { p1: 0.2, p2: 0.6, p3: 0.85, bpm: 900 },
      // Bernoulli mode with the even three-way split.
      { p1: 1 / 3, p2: 0.5, p3: 1, bpm: 600 },
      // PROB3 on the Bernoulli threshold (not Bernoulli) and just above it.
      { p1: 0.4, p2: 0.4, p3: f(1000 / 1023), bpm: 600 },
      { p1: 0.4, p2: 0.4, p3: 0.98, bpm: 600 },
      // A clock faster than 50 Hz: each trigger lasts half the clock period.
      { p1: 0.9, p2: 0.7, p3: 0.5, bpm: 4800 },
      // A square LFO on F1, and button presses between its edges.
      { p1: 0.7, p2: 0.3, p3: 0.5, source: ['lfo', { rate: 3.3, level: 5, shape: 3 }], pressBlocks: [10, 77, 300] },
      // Presses alone, some 2 blocks apart (under 20 ms). The bench holds a
      // press for one block, so presses in two blocks in a row would be one
      // long press.
      { p1: 0.6, p2: 0.6, p3: 0.6, source: ['off'], pressBlocks: [5, 7, 40, 200, 202, 204] },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const p = { p1: 0.5, p2: 0.5, p3: 0.5, ...c }
        const { outs, in1, lights, presses } = await geiger({ ...c, sampleRate, seconds: 3 })
        const ref = rackReference({ ...p, in1, presses, sampleRate })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        outs.forEach((out, j) => expect(worstDiff(out, ref.outs[j]), `${label} output ${j}`).toBe(0))
        const refLights = lights.map((_, b) => ref.lights[b * BLOCK + BLOCK - 1])
        expect(worstDiff(lights, refLights), label).toBeLessThan(1e-6)
        expect(outs.reduce((n, out) => n + risingEdges(out).length, 0) > 2, label).toBe(true)
      }
    }
  })

  it('never fires an output with its knob fully left, and fires it on every clock fully right', async () => {
    const want = [
      [
        [0, 1, ALWAYS3],
        [0, 1, 1],
      ],
      [
        [1, 0, ALWAYS3],
        [1, 0, 1],
      ],
      [
        [1, 1, 0],
        [1, 1, 0],
      ],
    ]
    for (const [[p1, p2, p3], rate] of want) {
      expect(rates(await geiger({ p1, p2, p3, bpm: 1200, seconds: 5 })), `${p1} ${p2} ${p3}`).toEqual(rate)
    }
    // On PROB1 and PROB2 the top 2.2% of the knob is a plateau where the
    // output always fires.
    const plateau = await geiger({ p1: f(1000 / 1023), p2: 0.98, p3: ALWAYS3, bpm: 1200, seconds: 5 })
    expect(rates(plateau)).toEqual([1, 1, 1])
  })

  it('fires each output on about the share of clocks its knob sets, independently', async () => {
    const run = await geiger({ p1: 0.25, p2: 0.5, p3: 0.75, bpm: 2400, seconds: 30 })
    expect(risingEdges(run.in1).length).toBeGreaterThan(1000)
    // The knob reads 0..1023 against a divisor of 1000, as upstream does.
    const want = [0.25, 0.5, 0.75].map((k) => k * 1.023)
    rates(run).forEach((r, j) => expect(Math.abs(r - want[j]), `output ${j}`).toBeLessThan(0.05))
    // Independent coins: F2 and F3 are high together on about p1 * p2 of
    // the clocks.
    const both = risingEdges(run.outs[0].map((v, i) => (v > 0 && run.outs[1][i] > 0 ? 10 : 0))).length
    expect(Math.abs(both / risingEdges(run.in1).length - want[0] * want[1])).toBeLessThan(0.04)
  })

  it('fires exactly one output per clock in Bernoulli mode, PROB3 fully right', async () => {
    const run = await geiger({ p1: 1 / 3, p2: 0.5, p3: 1, bpm: 2400, seconds: 30 })
    const clocks = risingEdges(run.in1).length
    expect(run.outs.reduce((n, out) => n + risingEdges(out).length, 0)).toBe(clocks)
    for (let i = 0; i < run.outs[0].length; i++) {
      const high = run.outs.filter((out) => out[i] > 0).length
      if (high > 1) throw new Error(`two outputs high at sample ${i}`)
    }
    // PROB1 at 1/3 and PROB2 at 1/2 split the clocks about evenly.
    for (const r of rates(run)) expect(Math.abs(r - 1 / 3)).toBeLessThan(0.05)
    // PROB1 fully right: always F2.
    const first = await geiger({ p1: 1, p2: 0, p3: 1, bpm: 1200, seconds: 3 })
    expect(rates(first)).toEqual([1, 0, 0])
    // PROB1 and PROB2 fully left: always F4.
    const last = await geiger({ p1: 0, p2: 0, p3: 1, bpm: 1200, seconds: 3 })
    expect(rates(last)).toEqual([0, 0, 1])
  })

  it('fires 10 V triggers of 10 ms, at 48000 and 44100 Hz', async () => {
    for (const sampleRate of [48000, 44100]) {
      const { outs } = await geiger({ p1: 1, p2: 1, p3: ALWAYS3, sampleRate, seconds: 3 })
      for (const out of outs) {
        expect(out.every((v) => v === 0 || v === 10)).toBe(true)
        // The last run can end at the end of the buffer: leave it out.
        const runs = activeRuns(out).filter(([, b]) => b < out.length)
        expect(runs.length).toBeGreaterThan(4)
        for (const [a, b] of runs) {
          expect(b - a, `${sampleRate} Hz`).toBeGreaterThanOrEqual(Math.floor(0.01 * sampleRate))
          expect(b - a, `${sampleRate} Hz`).toBeLessThanOrEqual(Math.ceil(0.01 * sampleRate) + 1)
        }
      }
    }
  })

  it('keeps each trigger under half the clock period above 50 Hz, so every clock gives an edge', async () => {
    // 6000 BPM: a clock every 10 ms (480 samples).
    const run = await geiger({ p1: 1, p2: 1, p3: ALWAYS3, bpm: 6000, seconds: 2 })
    const clocks = risingEdges(run.in1).length
    for (const out of run.outs) {
      // The first trigger is 10 ms wide, a full period, so it can join the
      // second one. Every later clock gives its own edge.
      expect(risingEdges(out).length).toBeGreaterThanOrEqual(clocks - 1)
      for (const [a, b] of activeRuns(out).slice(2)) expect(b - a).toBeLessThanOrEqual(241)
    }
  })

  it('fires on a press of the Manual clock button', async () => {
    const { outs, presses } = await geiger({ p1: 1, p2: 1, p3: ALWAYS3, source: ['off'], pressBlocks: [5, 100, 300] })
    for (const out of outs) expect(risingEdges([0, ...out]).map((e) => e - 1)).toEqual(presses)
  })

  it('fires on a manual trigger at F1', async () => {
    const { engine } = await load(desc)
    engine.setControl(PROB1, 1)
    engine.setSource(F1, 'trigger')
    engine.process()
    engine.fire(F1)
    const out = new Float32Array(BLOCK * 10)
    for (let b = 0; b < 10; b++) out.set(engine.process()[0].buf, b * BLOCK)
    expect(risingEdges([0, ...out]).length).toBe(1)
  })

  it('lights the LED while an output is high, then lets it fade', async () => {
    const { lights } = await geiger({ p1: 1, p2: 0, p3: 0, source: ['off'], pressBlocks: [5], seconds: 1 })
    expect(lights.slice(0, 5).every((v) => v === 0)).toBe(true)
    expect(lights[5]).toBe(1)
    // The 10 ms trigger ends in block 8; the light fades with a time
    // constant of 1/30 s.
    const at = (seconds) => lights[Math.round((seconds * SR) / BLOCK)]
    expect(at(0.05)).toBeLessThan(1)
    expect(at(0.05)).toBeGreaterThan(0.2)
    expect(at(0.5)).toBeLessThan(0.001)
  })

  it('stays inside 0..10 V with no NaN at every knob extreme', async () => {
    for (const p1 of [0, 1]) {
      for (const p2 of [0, 1]) {
        for (const p3 of [0, 1]) {
          for (const width of [1, 99]) {
            const { outs, lights } = await geiger({ p1, p2, p3, source: ['clock', { width }], bpm: 3000 })
            const label = `p1 ${p1} p2 ${p2} p3 ${p3} width ${width}`
            for (const out of outs)
              expect(
                out.every((v) => v === 0 || v === 10),
                label,
              ).toBe(true)
            expect(
              lights.every((v) => Number.isFinite(v) && v >= 0 && v <= 1),
              label,
            ).toBe(true)
          }
        }
      }
    }
  })

  it('ignores a NaN on F1 and recovers', async () => {
    const { engine, outs } = await geiger({ p1: 1, p2: 1, p3: ALWAYS3, source: ['voltage', { volts: NaN }] })
    for (const out of outs) expect(out.every((v) => v === 0)).toBe(true)
    const after = await geiger({ engine, p1: 1, p2: 1, p3: ALWAYS3, source: ['clock'], seconds: 2 })
    for (const out of after.outs) {
      expect(out.every((v) => v === 0 || v === 10)).toBe(true)
      expect(risingEdges(out).length).toBeGreaterThanOrEqual(3)
    }
  })

  it('puts a knob back to its default on a NaN', async () => {
    const { engine } = await load(desc)
    engine.wm.wm_set_control(PROB1, NaN)
    engine.wm.wm_set_control(PROB2, NaN)
    engine.wm.wm_set_control(PROB3, NaN)
    const run = await geiger({ engine, p1: NaN, p2: NaN, p3: NaN, seconds: 3, bpm: 600 })
    const ref = rackReference({ p1: 0.5, p2: 0.5, p3: 0.5, in1: run.in1, presses: [], sampleRate: SR })
    run.outs.forEach((out, j) => expect(worstDiff(out, ref.outs[j])).toBe(0))
  })

  it('plays the same pattern again after a reset', async () => {
    const { engine } = await load(desc)
    await geiger({ engine, bpm: 600, seconds: 1.3 })
    engine.wm.wm_reset()
    const run = await geiger({ engine, bpm: 600, seconds: 3 })
    const ref = rackReference({ p1: 0.5, p2: 0.5, p3: 0.5, in1: run.in1, presses: [], sampleRate: SR })
    run.outs.forEach((out, j) => expect(worstDiff(out, ref.outs[j])).toBe(0))
    expect(run.outs.some((out) => risingEdges(out).length > 5)).toBe(true)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod1-memoir'))('mod1-memoir behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-memoir')
  const [CV_KNOB, GATE_KNOB, LENGTH, PLAY] = [0, 1, 2, 4]
  const REC = 0
  const [F1, F2] = [0, 1]
  const [CV_OUT, GATE_OUT] = [0, 1]
  // A whole take is 512 frames at 128 frames per second (Length 4 s).
  const TAKE_SECONDS = 4

  // Run `seconds`, choose Record before each block in `recBlocks` and press
  // Play before each block in `playBlocks`. Returns every output and input
  // per sample, the lights and the settings after each block, and the samples
  // where Record and Play reach the wasm.
  async function memoir({
    cvKnob = 0,
    gateKnob = 0,
    length = 0,
    sources = [],
    recBlocks = [],
    playBlocks = [],
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine, wm } = await load(desc, sampleRate)
    engine.setControl(CV_KNOB, cvKnob)
    engine.setControl(GATE_KNOB, gateKnob)
    engine.setControl(LENGTH, length)
    sources.forEach((s, i) => s && engine.setSource(i, s[0], s[1]))
    const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
    const outs = engine.outputs.map(() => new Float32Array(blocks * BLOCK))
    const ins = engine.inputs.map(() => new Float32Array(blocks * BLOCK))
    const lights = []
    const settings = []
    for (let b = 0; b < blocks; b++) {
      if (recBlocks.includes(b)) engine.setSetting(REC, 1)
      if (playBlocks.includes(b)) press(engine, PLAY)
      engine.process().forEach(({ buf }, j) => outs[j].set(buf, b * BLOCK))
      engine.inputs.forEach(({ buf }, j) => ins[j].set(buf, b * BLOCK))
      lights.push(engine.lights())
      settings.push(engine.settings())
    }
    const recAt = recBlocks.map((b) => b * BLOCK)
    const playAt = playBlocks.map((b) => b * BLOCK)
    return { engine, wm, outs, ins, lights, settings, recAt, playAt }
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-memoir.cpp) with the core's MemoirCore (MemoirCore.h). Record and
  // Play act at the samples in recAt and playAt. It returns the F3 and F4
  // volts per sample, in the JSON order, and the light per sample.
  function rackReference({ cvKnob = 0, gateKnob = 0, length = 0, ins, recAt = [], playAt = [], sampleRate }) {
    const dt = f(1 / sampleRate)
    const data = new Uint8Array(1024)
    let state = 'idle'
    let cursor = 0
    let committed = true
    let recPending = false
    let playPending = false
    let accum = 0
    let blink = 0
    let cv = 0
    let gate = false
    let gateIn = false
    let light = 0
    const interval = f((length + 1) / 128)
    const quantise = (x) => Math.trunc(f(f(Math.min(Math.max(x, 0), 1) * 511) + 0.5))
    const writeFrame = (v, g) => {
      cv = v
      gate = g
      data[cursor] = v & 255
      data[cursor + 1] = (v >> 8) | (g ? 2 : 0)
      cursor += 2
    }
    const readFrame = () => {
      cv = data[cursor] | ((data[cursor + 1] & 1) << 8)
      gate = ((data[cursor + 1] >> 1) & 1) !== 0
      cursor += 2
    }
    const commit = () => {
      if (cursor >= 2 && cursor < 1024) for (let i = cursor; i < 1024; i++) data[i] = data[i - 2]
      committed = true
    }
    const advanceFrame = (cvIn) => {
      if (recPending) {
        recPending = false
        committed = false
        cursor = 0
        state = 'record'
        writeFrame(quantise(cvIn), gateIn)
      } else if (state === 'record' && !committed) {
        if (cursor < 1023) writeFrame(quantise(cvIn), gateIn)
        if (cursor >= 1024) commit()
      }
      if (playPending) {
        playPending = false
        if (state === 'record' && !committed) commit()
        cursor = 0
        state = 'play'
        readFrame()
      } else if (state === 'play') {
        if (cursor < 1023) readFrame()
        if (cursor >= 1024) cursor = 1024
      }
    }
    const n = ins[F1].length
    const outs = [new Float64Array(n), new Float64Array(n)]
    const led = new Float64Array(n)
    for (let s = 0; s < n; s++) {
      if (recAt.includes(s)) recPending = true
      if (playAt.includes(s)) playPending = true
      const cvIn = rackClamp(f(f(cvKnob) + f(ins[F1][s] / 5)), 0, 1)
      const gateLevel = rackClamp(f(f(gateKnob) + f(ins[F2][s] / 5)), 0, 1)
      if (gateLevel > f(600 / 1023)) gateIn = true
      else if (gateLevel < f(400 / 1023)) gateIn = false
      accum = f(accum + dt)
      if (accum >= interval) {
        accum = f(accum - interval)
        if (accum >= interval) accum = 0
        advanceFrame(cvIn)
      }
      blink = f(blink + f(dt * 4))
      while (blink >= 1) blink = f(blink - 1)
      const cv01 = f(cv / 511)
      outs[CV_OUT][s] = f(cv01 * 5)
      outs[GATE_OUT][s] = gate ? 10 : 0
      const target = state === 'record' && !committed ? (blink < 0.5 ? 1 : 0) : state === 'play' ? cv01 : 0
      light = smoothLight(light, target, dt)
      led[s] = light
    }
    return { outs, led }
  }

  // An LFO on F1 and a clock on F2, the default sources: a take to record.
  const DEMO = [
    ['lfo', { rate: 1, level: 5, shape: 1 }],
    ['clock', { width: 50 }],
  ]

  it('describes a 0..5 V CV output, a 0..10 V gate output, an LFO on F1, a clock on F2 and a Record setting', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([
      ['F3', 'cv', [0, 5]],
      ['F4', 'gate', [0, 10]],
    ])
    expect(desc.inputs.map((j) => [j.short, j.kind, initialSourceKind(j)])).toEqual([
      ['F1', 'cv', 'lfo'],
      ['F2', 'gate', 'clock'],
    ])
    expect(desc.settings).toEqual([
      { index: REC, name: 'Record (erases the current take)', default: 0, choices: ['Off', 'Record now'] },
    ])
    expect(desc.controls.map((c) => [c.index, c.type])).toEqual([
      [CV_KNOB, 'knob'],
      [GATE_KNOB, 'knob'],
      [LENGTH, 'knob'],
      [PLAY, 'button'],
    ])
    expect(controlText(desc.controls[LENGTH], 0)).toBe('4 s')
    expect(controlText(desc.controls[LENGTH], 7)).toBe('32 s')
    expect(defaultMonitor(desc.outputs)).toBe(desc.outputs[CV_OUT].index)
    for (const j of desc.inputs) expect(sourceKindsFor(j.kind)).toContain(j.defaultSource)
  })

  it('matches a JS copy of the Rack module within 1 mV, at 48000 and 44100 Hz', async () => {
    const cases = [
      // Record a whole take, then play it.
      { sources: DEMO, recBlocks: [3], playBlocks: [1700], seconds: 6 },
      // Stop a take early with Play: the rest holds the last frame.
      { sources: DEMO, recBlocks: [10], playBlocks: [600, 1500], seconds: 5 },
      // Knob offsets under the jacks, at Length 8 s, and Record again during playback.
      {
        cvKnob: 0.3,
        gateKnob: 0.2,
        length: 1,
        sources: [
          ['lfo', { rate: 3, level: 2, shape: 0 }],
          ['clock', { width: 20 }],
        ],
        recBlocks: [0, 900],
        playBlocks: [400, 1200],
        seconds: 5,
      },
      // Knobs alone, at Length 32 s.
      { cvKnob: 0.8, gateKnob: 1, length: 7, recBlocks: [5], playBlocks: [300], seconds: 2 },
      // Record and Play in the same block.
      { sources: DEMO, recBlocks: [20], playBlocks: [20], seconds: 1 },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { outs, ins, lights, recAt, playAt } = await memoir({ ...c, sampleRate })
        const ref = rackReference({ ...c, ins, recAt, playAt, sampleRate })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        expect(worstDiff(outs[CV_OUT], ref.outs[CV_OUT]), `F3, ${label}`).toBeLessThan(1e-3)
        expect(worstDiff(outs[GATE_OUT], ref.outs[GATE_OUT]), `F4, ${label}`).toBe(0)
        expect(worstLightDiff(lights, ref.led), `LED, ${label}`).toBeLessThan(1e-4)
      }
      const { outs } = await memoir({ sources: DEMO, recBlocks: [3], playBlocks: [1700], seconds: 6, sampleRate })
      expect(span(outs[CV_OUT])).toBeGreaterThan(4)
      expect(risingEdges(outs[GATE_OUT]).length).toBeGreaterThan(10)
    }
  })

  it('stays silent and dark until Record, with an empty take on Play', async () => {
    const { outs, lights } = await memoir({ sources: DEMO, playBlocks: [100], seconds: 2 })
    expect(outs[CV_OUT].every((v) => v === 0)).toBe(true)
    expect(outs[GATE_OUT].every((v) => v === 0)).toBe(true)
    expect(lights.every((l) => l[0] === 0)).toBe(true)
  })

  it('takes Record from the setting and sets it back to Off after one block', async () => {
    const { settings, outs } = await memoir({ sources: DEMO, recBlocks: [10], seconds: 0.5 })
    expect(settings.slice(0, 10).every((s) => s[REC] === 0)).toBe(true)
    expect(settings.slice(10).every((s) => s[REC] === 0)).toBe(true)
    // While it records, the outputs pass the live input through.
    expect(span(outs[CV_OUT])).toBeGreaterThan(1)
    // With no Record, the same sources leave the output at rest.
    const idle = await memoir({ sources: DEMO, recBlocks: [], seconds: 0.5 })
    expect(span(idle.outs[CV_OUT])).toBe(0)
  })

  it('takes a Record sent before the first block', async () => {
    const { engine } = await load(desc)
    engine.setSource(F1, 'voltage', { volts: 3 })
    engine.setSetting(REC, 1)
    // The setting holds until a block takes it.
    expect(engine.settings()[REC]).toBe(1)
    for (let b = 0; b < 20; b++) engine.process()
    expect(engine.settings()[REC]).toBe(0)
    expect(engine.process()[CV_OUT].buf[0]).toBeCloseTo(3, 2)
  })

  it('replays a take and holds its last frame when Play cut it short', async () => {
    // Record 2 V for about 1 s, then 4 V, then press Play after about 2 s.
    const { engine } = await load(desc)
    engine.setSource(F1, 'voltage', { volts: 2 })
    engine.setSetting(REC, 1)
    for (let b = 0; b < 375; b++) engine.process()
    engine.setSource(F1, 'voltage', { volts: 4 })
    for (let b = 0; b < 375; b++) engine.process()
    press(engine, PLAY)
    const cv = []
    for (let b = 0; b < 1500; b++) cv.push(engine.process()[CV_OUT].buf[0])
    const at = (seconds) => cv[Math.floor((seconds * SR) / BLOCK)]
    expect(at(0.5)).toBeCloseTo(2, 2)
    expect(at(1.5)).toBeCloseTo(4, 2)
    // The take stopped at about 2 s; the rest of the 4 s holds the last frame.
    expect(at(3.5)).toBeCloseTo(4, 2)
    // Play again restarts from the first frame.
    press(engine, PLAY)
    for (let b = 0; b < 10; b++) engine.process()
    expect(engine.process()[CV_OUT].buf[0]).toBeCloseTo(2, 2)
  })

  it('records the CV and Gate knobs as offsets added to F1 and F2', async () => {
    const { outs } = await memoir({ cvKnob: 0.5, gateKnob: 0.7, recBlocks: [0], seconds: 0.2 })
    // 0.5 of 5 V, quantised to 9 bits.
    expect(outs[CV_OUT].at(-1)).toBeCloseTo(f(f(256 / 511) * 5), 5)
    expect(outs[GATE_OUT].at(-1)).toBe(10)
    const summed = await memoir({ cvKnob: 0.2, sources: [['voltage', { volts: 1.5 }]], recBlocks: [0], seconds: 0.2 })
    expect(summed.outs[CV_OUT].at(-1)).toBeCloseTo(2.5, 1)
    // The sum clamps at 5 V.
    const top = await memoir({ cvKnob: 0.8, sources: [['voltage', { volts: 4 }]], recBlocks: [0], seconds: 0.2 })
    expect(top.outs[CV_OUT].at(-1)).toBe(5)
  })

  it('reads the gate with the firmware hysteresis: high above 2.93 V, low below 1.96 V', async () => {
    const gateAt = async (volts, gateKnob = 0) =>
      (await memoir({ gateKnob, sources: [null, ['voltage', { volts }]], recBlocks: [0], seconds: 0.1 })).outs[
        GATE_OUT
      ].at(-1)
    expect(await gateAt(2.9)).toBe(0)
    expect(await gateAt(3)).toBe(10)
    // The knob adds to the jack.
    expect(await gateAt(1, 0.4)).toBe(10)
    // Between the thresholds the gate keeps its state.
    const { engine } = await load(desc)
    engine.setSetting(REC, 1)
    engine.setSource(F2, 'voltage', { volts: 3 })
    for (let b = 0; b < 20; b++) engine.process()
    engine.setSource(F2, 'voltage', { volts: 2 })
    for (let b = 0; b < 20; b++) engine.process()
    expect(engine.process()[GATE_OUT].buf[0]).toBe(10)
    engine.setSource(F2, 'voltage', { volts: 1.9 })
    for (let b = 0; b < 20; b++) engine.process()
    expect(engine.process()[GATE_OUT].buf[0]).toBe(0)
  })

  it('stretches the same take with Length, read live: 4 s at Length 0, 8 s at Length 1, 32 s at Length 7', async () => {
    // A take that is high for its first half: Record, then press Play.
    const takeLength = async (playLength) => {
      const { engine } = await load(desc)
      engine.setSource(F2, 'voltage', { volts: 5 })
      engine.setSetting(REC, 1)
      const blocks = Math.ceil((TAKE_SECONDS * SR) / BLOCK)
      for (let b = 0; b < blocks / 2; b++) engine.process()
      engine.setSource(F2, 'voltage', { volts: 0 })
      for (let b = 0; b < blocks / 2 + 10; b++) engine.process()
      engine.setControl(LENGTH, playLength)
      press(engine, PLAY)
      const gate = []
      for (let b = 0; b < 5 * blocks; b++) gate.push(engine.process()[GATE_OUT].buf[0])
      // Play starts at the next frame, so measure from the first high block.
      const start = gate.indexOf(10)
      return ((gate.indexOf(0, start) - start) * BLOCK) / SR
    }
    // Half of the 512 frames, within two frames (1/128 s each at Length 0).
    for (const length of [0, 1, 7]) {
      const frame = (length + 1) / 128
      const want = ((length + 1) * TAKE_SECONDS) / 2
      expect(Math.abs((await takeLength(length)) - want), `Length ${length}`).toBeLessThan(2 * frame)
    }
  })

  it('blinks the LED at 4 Hz while it records, follows the CV while it plays and goes dark at Reset', async () => {
    const { engine, wm } = await load(desc)
    engine.setSource(F1, 'voltage', { volts: 2.5 })
    engine.setSetting(REC, 1)
    const rec = []
    for (let b = 0; b < 375; b++) {
      engine.process()
      rec.push(engine.lights()[0])
    }
    // 1 s of blocks: four blinks, on for half of each. The light rises at
    // once and fades, so it is exactly 1 only while the blink is on.
    expect(risingEdges(rec, 1).length).toBeGreaterThanOrEqual(3)
    expect(rec.filter((l) => l === 1).length / rec.length).toBeCloseTo(0.5, 1)
    press(engine, PLAY)
    for (let b = 0; b < 200; b++) engine.process()
    expect(engine.lights()[0]).toBeCloseTo(f(256 / 511), 3)
    wm.wm_reset()
    for (let b = 0; b < 200; b++) engine.process()
    expect(engine.lights()[0]).toBeLessThan(1e-3)
    // Reset erases the take, as Rack's onReset() does.
    press(engine, PLAY)
    engine.setSource(F1, 'off')
    for (let b = 0; b < 40; b++) engine.process()
    expect(engine.process()[CV_OUT].buf[0]).toBe(0)
  })

  it('stays inside its range with no NaN at every knob and CV extreme', async () => {
    for (const cvKnob of [0, 1]) {
      for (const gateKnob of [0, 1]) {
        for (const length of [0, 7]) {
          const sources = [
            ['lfo', { rate: 20, level: 5, shape: 3 }],
            ['lfo', { rate: 13, level: 5, shape: 3 }],
          ]
          const { outs } = await memoir({ cvKnob, gateKnob, length, sources, recBlocks: [0], playBlocks: [200] })
          const label = `cv ${cvKnob} gate ${gateKnob} length ${length}`
          expect(
            outs[CV_OUT].every((v) => Number.isFinite(v) && v >= 0 && v <= 5),
            label,
          ).toBe(true)
          expect(
            outs[GATE_OUT].every((v) => v === 0 || v === 10),
            label,
          ).toBe(true)
        }
      }
    }
  })

  it('reads a NaN on F1 or F2 as the top of its range, as Rack clamp() does, and recovers after it', async () => {
    const { engine } = await load(desc)
    engine.setSource(F1, 'voltage', { volts: NaN })
    engine.setSource(F2, 'voltage', { volts: NaN })
    engine.setSetting(REC, 1)
    for (let b = 0; b < 20; b++) engine.process()
    let out = engine.process()
    expect([out[CV_OUT].buf[0], out[GATE_OUT].buf[0]]).toEqual([5, 10])
    engine.setSource(F1, 'voltage', { volts: 1 })
    engine.setSource(F2, 'voltage', { volts: 0 })
    for (let b = 0; b < 20; b++) engine.process()
    out = engine.process()
    expect(out[CV_OUT].buf[0]).toBeCloseTo(1, 2)
    expect(out[GATE_OUT].buf[0]).toBe(0)
    expect(engine.lights()[0]).not.toBeNaN()
  })

  it('puts a NaN control back to its default', async () => {
    const { engine, wm } = await load(desc)
    engine.setSetting(REC, 1)
    for (const i of [CV_KNOB, GATE_KNOB, LENGTH]) wm.wm_set_control(i, NaN)
    for (let b = 0; b < 20; b++) engine.process()
    const out = engine.process()
    expect([out[CV_OUT].buf[0], out[GATE_OUT].buf[0]]).toEqual([0, 0])
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod1-motif'))('mod1-motif behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-motif')
  const [VARIANCE, RANDOM, PATTERN, RESET] = [0, 1, 2, 3]
  const [F1, F2] = [0, 1]
  const [PITCH, TRIG] = [0, 1]

  // The top of the pitch output: 41 semitones (sc::kMotifSemitoneMax).
  const TOP_VOLTS = f(41 * f(1 / 12))

  // The 287 noise bytes of sc::MotifCore::fillNoise(): xorshift64 from 1234.
  const NOISE = (() => {
    const mask = (1n << 64n) - 1n
    let s = 1234n
    const bytes = []
    for (let i = 0; i < 287; i++) {
      s ^= (s << 21n) & mask
      s ^= s >> 35n
      s ^= (s << 4n) & mask
      bytes.push(Number(s & 0xffn))
    }
    return bytes
  })()

  // sc::motifMapParams: each knob through the 10-bit ADC arithmetic.
  function mapParams(variance, random, pattern) {
    const adc = (v) => Math.trunc(f(f(Math.min(1, Math.max(0, f(v))) * 1023) + 0.5))
    const patScale = adc(pattern) >> 5
    return {
      pattern: 15 - (patScale & 15),
      major: patScale >= 16,
      variance: adc(variance) >> 6,
      randomSel: adc(random) >> 5,
    }
  }

  // sc::motifScaleDegree.
  const MAJOR = [0, 2, 4, 5, 7, 9, 11]
  const MINOR = [0, 2, 3, 5, 7, 8, 10]
  const scaleDegree = (major, i) => 12 * Math.floor(i / 7) + (major ? MAJOR : MINOR)[i % 7]

  // A JS copy of sc::MotifCore after reset().
  function motifCore() {
    const c = { position: 0, note: 14, semitone: 0 }
    c.resetPosition = () => (c.position = 0)
    c.step = (p) => {
      if (c.position === 0) {
        if ([7, 11, 13, 14, 15].includes(p.pattern)) c.note = 0
        else if ([8, 4, 2, 1, 0].includes(p.pattern)) c.note = 21
        else if ((p.pattern & 3) === 0) c.note = 14
        else c.note = 7
      } else {
        const rnd = NOISE[p.pattern * 16 + p.randomSel + c.position]
        let jump = ((rnd - 128) * p.variance) >> 4
        jump = (jump * 9) >> 7
        if (jump < 0) jump++
        let delta = (p.pattern >> (c.position >> 2)) & 1 ? 1 : -1
        delta += jump
        if (delta === 0) delta += jump
        if (delta + c.note < 0 || delta + c.note > 25) delta = -delta
        if (delta + c.note >= 0 && delta + c.note <= 25) c.note += delta
      }
      c.semitone = Math.min(41, Math.max(0, scaleDegree(p.major, c.note)))
      c.position = (c.position + 1) % 16
      return c.semitone
    }
    return c
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-motif.cpp) around the core copy above. `presses` holds the samples
  // where the Reset button acts. Returns the volts of both outputs and the
  // LED per sample.
  function rackReference({ variance, random, pattern, ins, presses = [], sampleRate }) {
    const dt = f(1 / sampleRate)
    const core = motifCore()
    const clockIn = rackSchmitt()
    const resetIn = rackSchmitt()
    const p = mapParams(variance, random, pattern)
    let remaining = 0
    const n = ins[F1].length
    const pitch = new Float64Array(n)
    const trig = new Float64Array(n)
    const led = new Float64Array(n)
    for (let s = 0; s < n; s++) {
      if (resetIn(ins[F2][s])) core.resetPosition()
      if (presses.includes(s)) core.resetPosition()
      if (clockIn(ins[F1][s])) {
        core.step(p)
        if (f(10e-3) > remaining) remaining = f(10e-3)
      }
      pitch[s] = f(core.semitone * f(1 / 12))
      let high = false
      if (remaining > 0) {
        remaining = f(remaining - dt)
        high = true
      }
      trig[s] = high ? 10 : 0
      led[s] = f(core.semitone / 41)
    }
    return { pitch, trig, led }
  }

  // Run `seconds` with the knobs and sources given, and press the Reset
  // button before each block in `pressBlocks`. Returns both outputs, both
  // inputs, the LED after each block and the samples where each press acts.
  async function run({
    variance = 0.5,
    random = 0.5,
    pattern = 0.25,
    sources = [['clock']],
    pressBlocks = [],
    bpm = 120,
    seconds = 2,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setBpm(bpm)
    engine.setControl(VARIANCE, variance)
    engine.setControl(RANDOM, random)
    engine.setControl(PATTERN, pattern)
    sources.forEach((s, i) => s && engine.setSource(i, s[0], s[1]))
    const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
    const outs = [new Float32Array(blocks * BLOCK), new Float32Array(blocks * BLOCK)]
    const ins = engine.inputs.map(() => new Float32Array(blocks * BLOCK))
    const lights = []
    const presses = []
    for (let b = 0; b < blocks; b++) {
      if (pressBlocks.includes(b)) {
        press(engine, RESET)
        presses.push(b * BLOCK)
      }
      const jacks = engine.process()
      jacks.forEach(({ buf }, j) => outs[j].set(buf, b * BLOCK))
      engine.inputs.forEach(({ buf }, j) => ins[j].set(buf, b * BLOCK))
      lights.push(engine.lights()[0])
    }
    return { engine, pitch: outs[PITCH], trig: outs[TRIG], ins, lights, presses }
  }

  // The semitone of each note: the pitch just after each trigger starts.
  const notes = ({ pitch, trig }) => risingEdges(trig).map((e) => Math.round(pitch[e] * 12))

  it('describes a pitch CV and a trigger output, and clock and reset trigger inputs', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([
      ['F3', 'cv', [0, 3.417]],
      ['F4', 'gate', [0, 10]],
    ])
    expect(TOP_VOLTS).toBeLessThanOrEqual(3.417)
    expect(desc.inputs.map((j) => [j.short, j.kind])).toEqual([
      ['F1', 'trigger'],
      ['F2', 'trigger'],
    ])
    // Motif plays nothing until F1 gets a clock, so a new bench starts F1 on
    // the bench clock. F2 starts Off.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['clock', 'off'])
    expect(desc.controls.map((c) => c.type)).toEqual(['knob', 'knob', 'knob', 'button'])
    expect(desc.settings).toEqual([])
    expect(defaultMonitor(desc.outputs)).toBe(desc.outputs[PITCH].index)
  })

  it('holds 0 V on both outputs with every source off', async () => {
    const { pitch, trig } = await run({ sources: [], seconds: 1 })
    expect(pitch.every((v) => v === 0)).toBe(true)
    expect(trig.every((v) => v === 0)).toBe(true)
  })

  it('matches a JS copy of the Rack module, at 48000 and 44100 Hz', async () => {
    const cases = [
      // The defaults on the bench clock.
      { variance: 0.5, random: 0.5, pattern: 0.25 },
      // Full variance in major, a fast clock and a square LFO on F2 that
      // resets now and then.
      {
        variance: 1,
        random: 0.9,
        pattern: 0.8,
        bpm: 600,
        sources: [['clock'], ['lfo', { rate: 0.7, level: 5, shape: 3 }]],
      },
      // No variance: the bare pattern, and Reset button presses.
      { variance: 0, random: 0.1, pattern: 0.55, bpm: 400, pressBlocks: [50, 900, 1700] },
      // Knobs on the ADC boundaries.
      { variance: f(64 / 1023), random: f(32 / 1023), pattern: f(512 / 1023), bpm: 300 },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const r = await run({ ...c, sampleRate, seconds: 6 })
        const ref = rackReference({ ...c, ins: r.ins, presses: r.presses, sampleRate })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        expect(worstDiff(r.pitch, ref.pitch), label).toBeLessThan(0.001)
        expect(worstDiff(r.trig, ref.trig), label).toBe(0)
        // The LED changes once per block: compare it at the last sample.
        r.lights.forEach((l, b) => expect(Math.abs(l - ref.led[(b + 1) * BLOCK - 1]), label).toBeLessThan(1e-6))
        expect(risingEdges(r.trig).length, label).toBeGreaterThan(10)
        expect(span(r.pitch), label).toBeGreaterThan(0.1)
      }
    }
  })

  it('plays the same 16 notes over and over for one set of knobs', async () => {
    const played = notes(await run({ bpm: 480, seconds: 8.5 }))
    expect(played.length).toBeGreaterThanOrEqual(48)
    expect(played.slice(16, 32)).toEqual(played.slice(0, 16))
    expect(played.slice(32, 48)).toEqual(played.slice(0, 16))
    expect(new Set(played.slice(0, 16)).size).toBeGreaterThan(3)
  })

  it('climbs on an all-up pattern and falls on an all-down pattern with no variance', async () => {
    // Pattern just above the middle: major, all four groups up, from the
    // bottom note.
    const up = notes(await run({ variance: 0, pattern: 0.51, bpm: 480, seconds: 2.2 })).slice(0, 16)
    expect(up).toEqual([0, 2, 4, 5, 7, 9, 11, 12, 14, 16, 17, 19, 21, 23, 24, 26])
    // Pattern just below the middle: minor, all down, from degree 21.
    const down = notes(await run({ variance: 0, pattern: 0.49, bpm: 480, seconds: 2.2 })).slice(0, 16)
    expect(down).toEqual([36, 34, 32, 31, 29, 27, 26, 24, 22, 20, 19, 17, 15, 14, 12, 10])
  })

  it('changes the melody with each knob', async () => {
    const base = notes(await run({ bpm: 480, seconds: 2.2 })).slice(0, 16)
    for (const [knob, value] of [
      ['variance', 1],
      ['random', 0],
      ['pattern', 0.9],
    ]) {
      const other = notes(await run({ bpm: 480, seconds: 2.2, [knob]: value })).slice(0, 16)
      expect(other, knob).not.toEqual(base)
    }
  })

  it('goes back to the first step on a Reset press and on an F2 trigger', async () => {
    const want = notes(await run({ bpm: 480, seconds: 0.6 })).slice(0, 4)
    for (const how of ['F2', 'button']) {
      const { engine } = await load(desc)
      engine.setBpm(480)
      engine.setSource(F1, 'clock')
      engine.setSource(F2, 'trigger')
      // 0.9 s at 480 BPM: seven notes in, then the reset.
      render(engine, 0.9)
      if (how === 'F2') engine.fire(F2)
      else press(engine, RESET)
      const blocks = Math.ceil((0.6 * SR) / BLOCK)
      const pitch = new Float32Array(blocks * BLOCK)
      const trig = new Float32Array(blocks * BLOCK)
      for (let b = 0; b < blocks; b++) {
        const jacks = engine.process()
        pitch.set(jacks[PITCH].buf, b * BLOCK)
        trig.set(jacks[TRIG].buf, b * BLOCK)
      }
      expect(notes({ pitch, trig }).slice(0, 4), how).toEqual(want)
    }
  })

  it('fires a 10 V trigger of 10 ms on each clock, at 48000 and 44100 Hz', async () => {
    for (const sampleRate of [48000, 44100]) {
      const { trig, ins } = await run({ sampleRate, seconds: 2.2 })
      expect(trig.every((v) => v === 0 || v === 10)).toBe(true)
      expect(risingEdges(trig)).toEqual(risingEdges(ins[F1]))
      for (const e of risingEdges(trig)) {
        let len = 0
        while (trig[e + len] === 10) len++
        expect(len, `${sampleRate} Hz`).toBeGreaterThanOrEqual(Math.floor(0.01 * sampleRate))
        expect(len, `${sampleRate} Hz`).toBeLessThanOrEqual(Math.ceil(0.01 * sampleRate) + 1)
      }
    }
  })

  it('lights the LED by the height of the note', async () => {
    const { pitch, lights } = await run({ bpm: 480, seconds: 2 })
    expect(lights).toEqual(lights.map((_, b) => f(f(Math.round(pitch[(b + 1) * BLOCK - 1] * 12)) / 41)))
    expect(span(lights)).toBeGreaterThan(0.2)
  })

  it('stays inside its range with no NaN at every knob extreme and a fast clock', async () => {
    for (const variance of [0, 1]) {
      for (const random of [0, 1]) {
        for (const pattern of [0, 0.49, 0.51, 1]) {
          const label = `variance ${variance} random ${random} pattern ${pattern}`
          const { pitch, trig } = await run({
            variance,
            random,
            pattern,
            bpm: 1200,
            seconds: 1,
            sources: [
              ['clock', { width: 1 }],
              ['lfo', { rate: 3, level: 5, shape: 3 }],
            ],
          })
          expect(
            pitch.every((v) => Number.isFinite(v) && v >= 0 && v <= TOP_VOLTS),
            label,
          ).toBe(true)
          expect(
            trig.every((v) => v === 0 || v === 10),
            label,
          ).toBe(true)
        }
      }
    }
  })

  it('plays as at its defaults after a NaN on each knob', async () => {
    const base = await run({ bpm: 480, seconds: 2 })
    for (const index of [VARIANCE, RANDOM, PATTERN]) {
      const { engine } = await load(desc)
      engine.setBpm(480)
      engine.setControl(index, NaN)
      engine.setSource(F1, 'clock')
      const pitch = render(engine, 2, PITCH)
      expect(worstDiff(pitch, base.pitch), desc.controls[index].name).toBe(0)
    }
  })

  it('ignores a NaN on F1 and F2, and recovers', async () => {
    const nan = ['voltage', { volts: NaN }]
    const { engine, pitch, trig } = await run({ sources: [nan, nan], seconds: 0.5 })
    expect(pitch.every((v) => v === 0)).toBe(true)
    expect(trig.every((v) => v === 0)).toBe(true)
    engine.setSource(F1, 'clock')
    engine.setSource(F2, 'off')
    // A NaN leaves the trigger uninitialized, so the clock's first gate only
    // sets its state; the notes start on the next one.
    const after = render(engine, 2, TRIG)
    expect(after.every((v) => v === 0 || v === 10)).toBe(true)
    expect(risingEdges(after).length).toBeGreaterThanOrEqual(3)
  })

  it('keeps time after 10 minutes of running', async () => {
    const { engine } = await load(desc)
    engine.process()
    runSilent(engine, 600)
    engine.setSource(F1, 'clock')
    const trig = render(engine, 2, TRIG)
    const edges = risingEdges(trig)
    expect(edges.length).toBeGreaterThanOrEqual(3)
    edges.slice(1).forEach((e, i) => expect(Math.abs(e - edges[i] - 0.5 * SR)).toBeLessThanOrEqual(1))
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod1-quant'))('mod1-quant behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-quant')
  const [TUNE, BANK, SCALE] = [0, 1, 2]
  const F1 = 0
  // Output positions in the JSON list.
  const [PITCH, TRIG] = [0, 1]
  // One semitone in volts, as the core computes it.
  const SEMI = f(1 / 12)

  // Run `seconds` with F1 Off unless `source` names one. Returns the outputs,
  // the input and the LED after each block.
  async function quant({ tune = 0, bank = 0, scale = 0, source = null, seconds = 1, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(TUNE, tune)
    engine.setControl(BANK, bank)
    engine.setControl(SCALE, scale)
    if (source) engine.setSource(F1, source[0], source[1])
    const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
    const outs = engine.outputs.map(() => new Float32Array(blocks * BLOCK))
    const ins = [new Float32Array(blocks * BLOCK)]
    const lights = []
    for (let b = 0; b < blocks; b++) {
      engine.process().forEach(({ buf }, j) => outs[j].set(buf, b * BLOCK))
      ins[F1].set(engine.inputs[F1].buf, b * BLOCK)
      lights.push(engine.lights()[0])
    }
    return { engine, outs, ins, lights }
  }

  // The scale masks of sc::quantScaleMask (QuantCore.h), bit n for semitone n.
  // prettier-ignore
  const MASKS = [
    0xab5, 0x9ad, 0xaad, 0x6ad, 0x5ab, 0xad5, 0x6b5, 0x5ad, 0x56b, 0xfff,
    0x4e9, 0x295, 0x4a9, 0x1a3, 0x555, 0x5cd, 0x5b9, 0x973, 0xb6d, 0x999,
    0x001, 0x081, 0x091, 0x089, 0x291, 0x289, 0x491, 0x891, 0x489, 0x249,
  ]
  const select3 = (v) => (v <= f(340 / 1023) ? 0 : v <= f(681 / 1023) ? 1 : 2)
  const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x)
  // sc::quantSelectScale with the Rack module's bank / 2.
  const selectScale = (bank, scale) => select3(f(f(bank) / 2)) * 10 + Math.min(9, Math.trunc(f(clamp01(f(scale)) * 10)))
  // sc::quantizeNote.
  const quantize = (note, scale) => {
    note = Math.min(59, note)
    const octave = Math.floor(note / 12) * 12
    let degree = note - octave
    while (!(MASKS[scale] & (1 << degree))) degree--
    return octave + degree
  }
  const median3 = (a, b, c) => (a <= b ? (b <= c ? b : a < c ? c : a) : a <= c ? a : b < c ? c : b)

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-quant.cpp) with sc::QuantCore (QuantCore.h): the 256 Hz control
  // clock, the median-and-IIR tracker in ADC counts, the scale masks, the
  // 10 ms PulseGenerator and setBrightnessSmooth on the LED. It returns the
  // F3 and F4 volts per sample, in the JSON order, and the LED at the end of
  // each block.
  function rackReference({ tune = 0, bank = 0, scale = 0, ins, sampleRate }) {
    const dt = f(1 / sampleRate)
    const period = f(1 / 256)
    const sel = selectScale(bank, scale)
    let [pitchCv, pA, pB, freqCounter, note, accum] = [0, 0, 0, 0, 0, 0]
    let remaining = 0
    let light = 0
    const track = (p) => {
      const diff = Math.abs(p - pitchCv)
      if (diff >= 32) {
        pitchCv = p
        freqCounter = 4
      } else if (freqCounter > 0) {
        freqCounter--
        pitchCv = (pitchCv + p) >> 1
        pB = pA
        pA = pitchCv
      } else {
        const p1 = median3(p, pA, pB)
        pB = pA
        pA = p
        pitchCv = (pitchCv * 7 + p1) >> 3
      }
      return Math.min(59, (pitchCv * 60) >> 10)
    }
    const n = ins[F1].length
    const outs = [new Float64Array(n), new Float64Array(n)]
    const lights = []
    for (let s = 0; s < n; s++) {
      const sum01 = f(f(tune) + f(ins[F1][s] / 5))
      const adc = Math.trunc(rackClamp(f(sum01 * 1023), 0, 1023))
      accum = f(accum + dt)
      let changed = false
      for (let i = 0; i < 4 && accum >= period; i++) {
        accum = f(accum - period)
        const q = quantize(track(adc), sel)
        if (q !== note) {
          note = q
          changed = true
        }
      }
      if (accum > f(period * 4)) accum = 0
      if (changed && 0.01 > remaining) remaining = f(0.01)
      let high = false
      if (remaining > 0) {
        remaining = f(remaining - dt)
        high = true
      }
      outs[PITCH][s] = f(note * SEMI)
      outs[TRIG][s] = high ? 10 : 0
      const target = high ? f(0.78) : 0
      if (target < light) light = f(light + f(f(f(target - light) * 30) * dt))
      else light = target
      if (s % BLOCK === BLOCK - 1) lights.push(light)
    }
    return { outs, lights }
  }

  it('matches a JS copy of the Rack module within 1 mV, gates and LED included, at 48000 and 44100 Hz', async () => {
    const cases = [
      // The default source: a 1 V sine LFO in Major.
      { source: ['lfo', {}] },
      { bank: 1, scale: 0.15, source: ['lfo', { rate: 0.7, level: 5, shape: 1 }] },
      { bank: 2, scale: 0.75, tune: 0.2, source: ['lfo', { rate: 3, level: 5, shape: 2 }] },
      { bank: 0, scale: 0.95, tune: 0.1, source: ['sequence', { notes: '0 1 2 3 4 13 25 -3' }] },
      // A slow ramp over small steps, where the median and the IIR glide.
      { bank: 0, scale: 0.95, source: ['lfo', { rate: 0.2, level: 0.3, shape: 1 }] },
      { tune: 0.37, bank: 1, scale: 0.5 },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { outs, ins, lights } = await quant({ ...c, sampleRate, seconds: 3 })
        const ref = rackReference({ ...c, ins, sampleRate })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        expect(worstDiff(outs[PITCH], ref.outs[PITCH]), label).toBeLessThan(1e-3)
        expect(Array.from(outs[TRIG]), label).toEqual(Array.from(ref.outs[TRIG]))
        expect(worstDiff(lights, ref.lights), label).toBeLessThan(1e-6)
        expect(span(outs[PITCH]), label).toBeGreaterThan(0.1)
        expect(risingEdges(outs[TRIG]).length, label).toBeGreaterThan(0)
        expect(Math.max(...lights), label).toBeGreaterThan(0.1)
      }
    }
  })

  // The settled note on F3, in semitones, after half a second.
  const settledNote = async (opts) => {
    const { outs } = await quant({ seconds: 0.5, ...opts })
    return Math.round(outs[PITCH][outs[PITCH].length - 1] * 12)
  }
  // A voltage or a Tune position in the middle of note k, so that the ADC
  // count rounds to k and not to a neighbor.
  const noteVolts = (k) => (k + 0.5) / 12
  const noteTune = (k) => (k + 0.5) / 60
  const CHROMATIC = { bank: 0, scale: 0.95 }

  it('passes each note through in the chromatic scale, F1 at 1 V/oct', async () => {
    for (const k of [0, 5, 12, 23, 37, 48, 59]) {
      expect(await settledNote({ ...CHROMATIC, source: ['voltage', { volts: noteVolts(k) }] }), `note ${k}`).toBe(k)
    }
  })

  it('transposes with Tune, 60 semitones over the knob', async () => {
    for (const k of [0, 7, 30, 59]) {
      expect(await settledNote({ ...CHROMATIC, tune: noteTune(k) }), `note ${k}`).toBe(k)
    }
  })

  it('sums Tune and F1, and clamps the sum at note 59', async () => {
    const both = { ...CHROMATIC, tune: noteTune(10), source: ['voltage', { volts: 14 / 12 }] }
    expect(await settledNote(both)).toBe(24)
    expect(await settledNote({ ...CHROMATIC, tune: 1, source: ['voltage', { volts: 10 }] })).toBe(59)
    // A negative CV pulls Tune down, and the sum stops at note 0.
    expect(await settledNote({ ...CHROMATIC, tune: noteTune(12), source: ['voltage', { volts: -0.5 }] })).toBe(6)
    expect(await settledNote({ ...CHROMATIC, tune: noteTune(12), source: ['voltage', { volts: -5 }] })).toBe(0)
  })

  it('snaps down to the scale that Bank and Scale select', async () => {
    // Semitones 0..11 above the octave at 24, then where each one lands.
    const lands = async (bank, scale) => {
      const notes = []
      for (let k = 24; k < 36; k++) notes.push((await settledNote({ bank, scale, tune: noteTune(k) })) - 24)
      return notes
    }
    // Bank 1, Scale 0: Major.
    expect(await lands(0, 0)).toEqual([0, 0, 2, 2, 4, 5, 5, 7, 7, 9, 9, 11])
    // Bank 1, Scale 0.35: Dorian.
    expect(await lands(0, 0.35)).toEqual([0, 0, 2, 3, 3, 5, 5, 7, 7, 9, 10, 10])
    // Bank 2, Scale 0.15: Pentatonic.
    expect(await lands(1, 0.15)).toEqual([0, 0, 2, 2, 4, 4, 4, 7, 7, 9, 9, 9])
    // Bank 3, Scale 0.25: Major Triad.
    expect(await lands(2, 0.25)).toEqual([0, 0, 0, 0, 4, 4, 4, 7, 7, 7, 7, 7])
    // Bank 3, Scale 0: Octave.
    expect(await lands(2, 0)).toEqual(new Array(12).fill(0))
  })

  it('fires a 10 ms trigger on F4 and flashes the LED at each note change, and is quiet while the note holds', async () => {
    const { outs, lights } = await quant({ ...CHROMATIC, source: ['sequence', { notes: '0 5 5 9' }], seconds: 2.1 })
    // 120 BPM: a new note each 0.5 s; the repeated 5 makes no trigger. The
    // first note is 0, the note the core starts on.
    const edges = risingEdges(outs[TRIG])
    expect(edges.length).toBe(3)
    const width = Math.round(0.01 * SR)
    for (const e of edges) {
      const high = outs[TRIG].subarray(e, e + width + 5).filter((v) => v === 10).length
      expect(Math.abs(high - width)).toBeLessThanOrEqual(1)
      // F3 changes in the same sample as the trigger rises.
      expect(outs[PITCH][e]).not.toBe(outs[PITCH][e - 1])
      // The LED shows 0.78 at the end of the block that holds the pulse.
      expect(lights[Math.floor((e + 50) / BLOCK)]).toBeCloseTo(0.78, 5)
    }
    // A fall fades with a time constant of 1/30 s: dark again 0.4 s later.
    expect(lights[Math.floor((edges[0] + 0.4 * SR) / BLOCK)]).toBeLessThan(1e-3)
    expect(outs[TRIG].filter((v) => v !== 0 && v !== 10).length).toBe(0)
  })

  it('stays inside its range with no NaN at every knob and CV extreme', async () => {
    for (const tune of [0, 1]) {
      for (const bank of [0, 1, 2]) {
        for (const scale of [0, 1]) {
          for (const source of [
            ['lfo', { rate: 7, level: 5, shape: 3 }],
            ['voltage', { volts: -5 }],
            ['voltage', { volts: 10 }],
          ]) {
            const { outs, lights } = await quant({ tune, bank, scale, source, seconds: 0.5 })
            const label = `tune ${tune} bank ${bank} scale ${scale} ${JSON.stringify(source)}`
            expect(
              outs[PITCH].every((v) => Number.isFinite(v) && v >= 0 && v <= 5),
              label,
            ).toBe(true)
            expect(
              outs[TRIG].every((v) => v === 0 || v === 10),
              label,
            ).toBe(true)
            expect(
              lights.every((v) => Number.isFinite(v) && v >= 0 && v <= 1),
              label,
            ).toBe(true)
          }
        }
      }
    }
  })

  it('reads a NaN on F1 as the top of the range, as Rack clamp() does, and recovers after it', async () => {
    const { engine, outs } = await quant({ ...CHROMATIC, source: ['voltage', { volts: NaN }], seconds: 0.5 })
    // The top of the range is note 59.
    expect(outs[PITCH].at(-1)).toBeCloseTo(59 / 12, 6)
    expect(outs[PITCH].every((v) => Number.isFinite(v))).toBe(true)
    engine.setSource(F1, 'voltage', { volts: noteVolts(14) })
    const after = renderJacks(engine, 0.5).outs
    expect(after[PITCH].every((v) => Number.isFinite(v))).toBe(true)
    expect(Math.round(after[PITCH].at(-1) * 12)).toBe(14)
  })

  it('puts a NaN control back to its default', async () => {
    const { engine } = await quant({ ...CHROMATIC, tune: noteTune(20), seconds: 0.1 })
    engine.wm.wm_set_control(TUNE, NaN)
    engine.wm.wm_set_control(SCALE, NaN)
    const { outs } = renderJacks(engine, 0.5)
    // Tune 0 and Scale 0 (Major) with F1 Off: note 0.
    expect(outs[PITCH].at(-1)).toBe(0)
    expect(outs[PITCH].every((v) => Number.isFinite(v))).toBe(true)
  })

  it('describes a 1 V/oct input that starts on an LFO, a 0..5 V pitch output and a 10 V trigger', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([
      ['F3', 'cv', [0, 5]],
      ['F4', 'gate', [0, 10]],
    ])
    expect(desc.inputs.map((j) => [j.short, j.kind])).toEqual([['F1', 'voct']])
    // With no input and Tune at 0 the output holds 0 V, so the bench starts
    // F1 on an LFO: the reader hears the LFO stepped through the scale.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['lfo'])
    expect(sourceKindsFor('voct')).toContain('lfo')
    expect(defaultMonitor(desc.outputs)).toBe(0)
    expect(desc.controls.map((c) => [c.index, c.min, c.max, c.default])).toEqual([
      [TUNE, 0, 1, 0],
      [BANK, 0, 2, 0],
      [SCALE, 0, 1, 0],
    ])
    // Tune reads in semitones, 60 over the knob, as the Rack tooltip does.
    expect(controlText(desc.controls[TUNE], 0.5)).toBe('30 semitones')
    expect([0, 1, 2].map((v) => controlText(desc.controls[BANK], v))).toEqual(['Modes & chromatic', 'Scales', 'Chords'])
    expect(desc.lights.map((l) => l.name)).toEqual(['Note change'])
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod1-switchblade'))('mod1-switchblade behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-switchblade')
  const [LEVEL, ATTENUVERT, SHAPE, MANUAL] = [0, 1, 2, 3]
  const [F1, F2] = [0, 1]
  const [F3, F4] = [0, 1]
  // The core ticks at 256 Hz and holds its output in between.
  const TICK_HZ = 256

  async function blade({
    level = 1,
    attenuvert = 1,
    shape = 0.5,
    manual = 0,
    sources = [],
    seconds = 0.5,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(LEVEL, level)
    engine.setControl(ATTENUVERT, attenuvert)
    engine.setControl(SHAPE, shape)
    engine.setControl(MANUAL, manual)
    // Every input starts Off unless the case names a source, so a case does
    // not pick up the JSON default source by accident.
    desc.inputs.forEach((j) => engine.setSource(j.index, 'off'))
    sources.forEach((s, i) => s && engine.setSource(i, s[0], s[1]))
    return { engine, ...renderJacks(engine, seconds) }
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-switchblade.cpp) with the core's switchbladeMapParams and
  // SwitchbladeCore (SwitchbladeCore.h) in float32 arithmetic, its xorshift32
  // noise included: the core seeds it with 0x5b1ade, so the copy follows the
  // fuzz too. It returns the F3 and F4 volts per sample, in the JSON order.
  function rackReference({ level = 1, attenuvert = 1, shape = 0.5, manual = 0, ins, sampleRate }) {
    const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x)
    const dt = f(1 / sampleRate)
    const period = f(1 / TICK_HZ)

    // switchbladeMapParams()
    const atten = clamp01(f(level))
    const gain = f(f(clamp01(f(attenuvert)) * 2) - 1)
    const adc = f(clamp01(f(shape)) * 1023)
    let lagWeight = 0
    let fuzz = 0
    if (adc < 512) {
      const sm = Math.min(127, Math.max(0, Math.floor(f(f(511 - adc) * 0.25))))
      lagWeight = f(sm * f(1 / 128))
    } else {
      fuzz = f(f(adc - 512) * f(1 / 1023))
    }
    const manualMode = f(manual) > 0.5

    // SwitchbladeCore state after reset().
    let accum = 0
    let hist1 = 0
    let hist2 = 0
    let lag = 0
    let lagPrimed = false
    let held = f(0.5)
    let rng = 0x5b1ade
    const nextNoise = () => {
      rng = (rng ^ (rng << 13)) >>> 0
      rng = (rng ^ (rng >>> 17)) >>> 0
      rng = (rng ^ (rng << 5)) >>> 0
      return f(f((rng >>> 8) * f(2 / 16777216)) - 1)
    }
    const median3 = (a, b, c) => {
      if (a <= b) return b <= c ? b : a < c ? c : a
      return a <= c ? a : b < c ? c : b
    }
    const controlStep = (inA, inB) => {
      const input = f((manualMode ? atten : f(inA * atten)) + inB)
      let cv = median3(input, hist2, hist1)
      hist2 = hist1
      hist1 = input
      cv = clamp01(cv)
      if (lagWeight > 0) {
        if (!lagPrimed) {
          lag = cv
          lagPrimed = true
        } else {
          lag = f(f(lag * lagWeight) + f(cv * f(1 - lagWeight)))
        }
        cv = lag
      } else {
        lag = cv
        lagPrimed = true
        if (fuzz > 0) {
          cv = f(cv + f(f(nextNoise() * fuzz) * 0.5))
          cv = clamp01(cv)
        }
      }
      held = clamp01(f(f(f(cv - 0.5) * gain) + 0.5))
    }

    const n = ins[F1].length
    const outs = [new Float64Array(n), new Float64Array(n)]
    for (let s = 0; s < n; s++) {
      const inA = rackClamp(f(ins[F1][s] / 10), 0, 1)
      const inB = rackClamp(f(ins[F2][s] / 10), 0, 1)
      accum = f(accum + dt)
      if (accum >= period) {
        accum = f(accum - period)
        if (accum > period) accum = 0
        controlStep(inA, inB)
      }
      outs[F3][s] = f(held * 10)
      outs[F4][s] = f(f(1 - held) * 10)
    }
    return outs
  }

  // The output value after the first `seconds`, read at the last sample.
  const last = (xs) => xs[xs.length - 1]

  it('describes two 0..10 V CV outputs, two CV inputs with an LFO on F1, and the Level source latch', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([
      ['F3', 'cv', [0, 10]],
      ['F4', 'cv', [0, 10]],
    ])
    expect(desc.inputs.map((j) => [j.short, j.kind])).toEqual([
      ['F1', 'cv'],
      ['F2', 'cv'],
    ])
    // A CV processor does nothing to hear with nothing on its inputs, so F1
    // starts on an LFO.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['lfo', 'off'])
    expect(sourceKindsFor('cv')).toContain('lfo')
    expect(defaultMonitor(desc.outputs)).toBe(desc.outputs[F3].index)
    const latch = desc.controls[MANUAL]
    expect(latch.type).toBe('latch')
    expect(controlText(latch, 0)).toBe('F1 input')
    expect(controlText(latch, 1)).toBe('Manual')
    expect(controlText(desc.controls[LEVEL], 0.5)).toBe('50 %')
    // Rack shows Attenuvert as -100..+100 %. The page has no display offset,
    // so the knob claims no unit and shows its plain 0..1 value.
    const att = desc.controls[ATTENUVERT]
    expect('unit' in att || 'displayScale' in att).toBe(false)
  })

  it('matches a JS copy of the Rack module within 1 mV, at 48000 and 44100 Hz', async () => {
    const lfo = (rate, level, shape = 0) => ['lfo', { rate, level, shape }]
    const cases = [
      // Defaults: F1 on the JSON default LFO.
      { sources: [lfo(1, 1)] },
      // Full lag, a square on F1 and a slow sine on F2.
      { shape: 0, sources: [lfo(2, 5, 3), lfo(0.3, 5)] },
      // Part lag, inverted.
      { shape: 0.3, attenuvert: 0.1, level: 0.7, sources: [lfo(3, 5, 1), ['voltage', { volts: 2 }]] },
      // Full fuzz on a fixed voltage.
      { shape: 1, sources: [['voltage', { volts: 5 }]] },
      // Part fuzz, half gain, a saw on F1.
      { shape: 0.8, attenuvert: 0.75, level: 0.4, sources: [lfo(4, 5, 2), lfo(1, 3)] },
      // Manual level: F1 is ignored.
      { manual: 1, level: 0.3, shape: 0.2, sources: [lfo(5, 5, 3), lfo(0.5, 4)] },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { outs, ins } = await blade({ ...c, sampleRate, seconds: 2 })
        const ref = rackReference({ ...c, ins, sampleRate })
        for (const j of [F3, F4]) {
          expect(worstDiff(outs[j], ref[j]), `${sampleRate} Hz, output ${j}, ${JSON.stringify(c)}`).toBeLessThan(1e-3)
        }
        expect(span(outs[F3]), JSON.stringify(c)).toBeGreaterThan(0.1)
      }
    }
  })

  it('steps the output at the 256 Hz control rate, not per sample', async () => {
    // The input clamps at 0 V, so a bipolar LFO holds the output still for
    // half of each cycle. Check the spacing of the steps, not their count.
    const { outs } = await blade({ sources: [['lfo', { rate: 5, level: 5 }]], seconds: 1 })
    const steps = []
    for (let i = 1; i < outs[F3].length; i++) if (outs[F3][i] !== outs[F3][i - 1]) steps.push(i)
    const gaps = steps.slice(1).map((v, i) => v - steps[i])
    expect(steps.length).toBeGreaterThan(100)
    // 48000 / 256 = 187.5 samples per tick.
    expect(Math.min(...gaps)).toBe(187)
    expect(gaps.every((g) => g >= 187)).toBe(true)
    expect(gaps.filter((g) => g <= 188).length).toBeGreaterThan(90)
  })

  it('attenuates F1 with Level and adds F2 at unity', async () => {
    const out = async (opts) => last((await blade({ ...opts, seconds: 0.1 })).outs[F3])
    expect(await out({ level: 0.5, sources: [['voltage', { volts: 4 }]] })).toBeCloseTo(2, 4)
    expect(await out({ level: 1, sources: [['voltage', { volts: 4 }]] })).toBeCloseTo(4, 4)
    expect(await out({ level: 0, sources: [['voltage', { volts: 4 }]] })).toBeCloseTo(0, 4)
    expect(await out({ level: 0, sources: [null, ['voltage', { volts: 3 }]] })).toBeCloseTo(3, 4)
    expect(
      await out({
        level: 0.5,
        sources: [
          ['voltage', { volts: 4 }],
          ['voltage', { volts: 3 }],
        ],
      }),
    ).toBeCloseTo(5, 4)
    // The sum stops at 10 V.
    expect(
      await out({
        sources: [
          ['voltage', { volts: 8 }],
          ['voltage', { volts: 8 }],
        ],
      }),
    ).toBe(10)
  })

  it('makes Level a level of its own and ignores F1 when the latch is on Manual', async () => {
    const out = async (opts) => last((await blade({ ...opts, seconds: 0.1 })).outs[F3])
    expect(await out({ manual: 1, level: 0.5, sources: [['voltage', { volts: 9 }]] })).toBeCloseTo(5, 4)
    expect(await out({ manual: 1, level: 0.2 })).toBeCloseTo(2, 4)
    expect(await out({ manual: 1, level: 0.2, sources: [null, ['voltage', { volts: 3 }]] })).toBeCloseTo(5, 4)
  })

  it('attenuverts about 5 V: CCW inverts, centre holds 5 V, CW passes', async () => {
    const out = async (attenuvert) =>
      last((await blade({ attenuvert, sources: [['voltage', { volts: 8 }]], seconds: 0.1 })).outs[F3])
    expect(await out(1)).toBeCloseTo(8, 4)
    expect(await out(0.5)).toBeCloseTo(5, 4)
    expect(await out(0)).toBeCloseTo(2, 4)
    expect(await out(0.75)).toBeCloseTo(6.5, 4)
  })

  it('mirrors F3 about 5 V on F4', async () => {
    const { outs } = await blade({ shape: 0.9, sources: [['lfo', { rate: 2, level: 5 }]], seconds: 1 })
    for (let i = 0; i < outs[F3].length; i++) expect(outs[F4][i]).toBeCloseTo(10 - outs[F3][i], 4)
  })

  it('lags with Shape CCW, fuzzes with Shape CW, and passes clean at the centre', async () => {
    // Time for F3 to reach 63 % of a 0 -> 10 V step on F2 that starts after
    // 0.1 s at 0 V.
    const riseTime = async (shape) => {
      const { engine } = await blade({ shape, seconds: 0.1 })
      engine.setSource(F2, 'voltage', { volts: 10 })
      const { outs } = renderJacks(engine, 2)
      const i = outs[F3].findIndex((v) => v >= 6.3)
      return i < 0 ? Infinity : i / SR
    }
    const clean = await riseTime(0.5)
    const full = await riseTime(0)
    // The 3-tap median delays a step by one tick, about 4 ms.
    expect(clean).toBeLessThan(0.02)
    // Full CCW keeps 127/128 per tick: a time constant near 0.5 s.
    expect(full).toBeGreaterThan(0.4)
    expect(full).toBeLessThan(0.6)
    expect(await riseTime(0.25)).toBeLessThan(full)

    // The last 0.5 s of 4 s on a fixed 5 V: the full lag has settled by then.
    const steady = async (shape) =>
      (await blade({ shape, sources: [['voltage', { volts: 5 }]], seconds: 4 })).outs[F3].subarray(3.5 * SR)
    expect(span(await steady(0.5))).toBe(0)
    expect(span(await steady(0))).toBeLessThan(0.01)
    // Full CW: noise of up to +/-25 % of full scale, so +/-2.5 V around 5 V.
    const fuzzed = await steady(1)
    expect(span(fuzzed)).toBeGreaterThan(3)
    expect(span(fuzzed)).toBeLessThanOrEqual(5.01)
    expect(span(await steady(0.75))).toBeLessThan(span(fuzzed))
  })

  it('lights the LED with F3', async () => {
    const { engine } = await blade({ shape: 0.9, sources: [['lfo', { rate: 3, level: 5 }]], seconds: 0.01 })
    for (let b = 0; b < 400; b++) {
      const v = engine.process()[F3].buf[BLOCK - 1]
      expect(engine.lights()[0]).toBeCloseTo(v / 10, 6)
    }
  })

  it('stays inside 0..10 V with no NaN at every knob and CV extreme', async () => {
    for (const level of [0, 1]) {
      for (const attenuvert of [0, 0.5, 1]) {
        for (const shape of [0, 0.5, 1]) {
          for (const manual of [0, 1]) {
            const sources = [
              ['lfo', { rate: 7, level: 5, shape: 3 }],
              ['lfo', { rate: 3, level: 5, shape: 3 }],
            ]
            const { outs } = await blade({ level, attenuvert, shape, manual, sources, seconds: 0.5 })
            const c = JSON.stringify({ level, attenuvert, shape, manual })
            outs.forEach((out, j) =>
              expect(
                out.every((v) => Number.isFinite(v) && v >= 0 && v <= 10),
                `${c}, output ${j}`,
              ).toBe(true),
            )
          }
        }
      }
    }
  })

  it('reads a NaN on F1 or F2 as 10 V, as Rack clamp() does, and recovers', async () => {
    const nan = ['voltage', { volts: NaN }]
    const ten = ['voltage', { volts: 10 }]
    for (const [withNan, top] of [
      [[nan], [ten]],
      [
        [null, nan],
        [null, ten],
      ],
    ]) {
      const a = (await blade({ level: 0.3, attenuvert: 0.8, shape: 0.2, sources: withNan })).outs
      const b = (await blade({ level: 0.3, attenuvert: 0.8, shape: 0.2, sources: top })).outs
      for (const j of [F3, F4]) expect(worstDiff(a[j], b[j])).toBe(0)
    }
    // Recovery: after the NaN goes away, the output settles on the new input.
    const { engine } = await blade({ sources: [nan, nan], seconds: 0.2 })
    engine.setSource(F1, 'voltage', { volts: 2 })
    engine.setSource(F2, 'voltage', { volts: 1 })
    const { outs } = renderJacks(engine, 0.1)
    expect(outs[F3].every(Number.isFinite)).toBe(true)
    expect(last(outs[F3])).toBeCloseTo(3, 4)
    expect(last(outs[F4])).toBeCloseTo(7, 4)
  })

  it('puts a control that gets a NaN back to its default', async () => {
    const run = async (nanIndex) => {
      const { engine } = await load(desc)
      desc.inputs.forEach((j) => engine.setSource(j.index, 'off'))
      engine.setSource(F1, 'lfo', { rate: 3, level: 5 })
      if (nanIndex !== null) engine.setControl(nanIndex, NaN)
      return renderJacks(engine, 0.5).outs
    }
    const defaults = await run(null)
    for (const i of [LEVEL, ATTENUVERT, SHAPE, MANUAL]) {
      const outs = await run(i)
      for (const j of [F3, F4]) expect(worstDiff(outs[j], defaults[j]), `control ${i}`).toBe(0)
    }
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod1-tardy'))('mod1-tardy behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod1-tardy')
  const [DELAY_A, DELAY_B, RANGE, LINK] = [0, 1, 2, 3]
  const [F1, F2] = [0, 1]
  const [OUT_A, OUT_B] = [0, 1]
  // A Range knob position in the middle of each range (sc::select3).
  const RANGES = { short: 0.15, medium: 0.5, long: 0.85 }
  // The longest delay of each range, in ticks of the core's 2400 Hz grid.
  const MAX_TICKS = { short: 257, medium: 1024, long: 2047 }

  async function tardy({
    delayA = 0,
    delayB = 0,
    range = 1,
    link = 0,
    sources = [['clock'], ['clock']],
    bpm = 120,
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setBpm(bpm)
    engine.setControl(DELAY_A, delayA)
    engine.setControl(DELAY_B, delayB)
    engine.setControl(RANGE, range)
    engine.setControl(LINK, link)
    desc.inputs.forEach((j, i) => engine.setSource(j.index, ...(sources[i] ?? ['off'])))
    return { engine, ...renderBlocks(engine, seconds) }
  }

  // sc::select3: the firmware's thresholds 340 and 681 of 1023.
  const select3 = (v) => (v <= f(340 / 1023) ? 0 : v <= f(681 / 1023) ? 1 : 2)

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod1-tardy.cpp) with sc::TardyCore (TardyCore.h). It returns the F3 and
  // F4 volts and the LED per sample.
  function rackReference({ delayA, delayB, range, link, ins, sampleRate }) {
    const dt = f(1 / sampleRate)
    const period = f(1 / 2400)
    const scale = [0.125, 0.5, 1][select3(f(range))]
    const linked = link > 0.5
    const target = [delayA, delayB].map((v) => f(Math.min(1, Math.max(0, f(v))) * 1023))
    const adc = [0, 0]
    const pending = [false, false]
    const out = [false, false]
    const ring = [new Uint8Array(4096), new Uint8Array(4096)]
    let head = 0
    let acc = 0
    const delayTicks = (ch) => {
      const t = f(f(1 + f(f(2 * adc[ch]) * scale)) + 0.5)
      if (t <= 1) return 1
      if (t >= 2047) return 2047
      return Math.trunc(t)
    }
    const tick = () => {
      for (const ch of [0, 1]) {
        const tgt = linked && ch === 1 ? target[0] : target[ch]
        adc[ch] = f(adc[ch] + f(f(tgt - adc[ch]) * 0.0625))
        out[ch] = ring[ch][head] === 1
        let at = head + delayTicks(ch)
        if (at >= 4096) at -= 4096
        ring[ch][at] = pending[ch] ? 1 : 0
        pending[ch] = false
      }
      if (++head >= 4096) head = 0
    }
    const gates = [rackSchmittState(), rackSchmittState()]
    const n = ins[F1].length
    const outs = [new Float64Array(n), new Float64Array(n)]
    const light = new Float64Array(n)
    const held = [0, 0]
    let led = 0
    for (let s = 0; s < n; s++) {
      gates[0].process(ins[F1][s])
      gates[1].process(ins[F2][s])
      if (gates[0].state === 'high') pending[0] = true
      if (gates[1].state === 'high') pending[1] = true
      acc = f(acc + dt)
      if (acc > 0.25) acc = 0.25
      let ticked = false
      while (acc >= period) {
        acc = f(acc - period)
        tick()
        ticked = true
      }
      if (ticked) {
        held[0] = out[0] ? 10 : 0
        held[1] = out[1] ? 10 : 0
      }
      outs[OUT_A][s] = held[0]
      outs[OUT_B][s] = held[1]
      led = smoothLight(led, out[0] || out[1] ? 1 : linked ? f(0.08) : 0, dt)
      light[s] = led
    }
    return { outs, light }
  }

  // Seconds from the input edge at 1.5 s (40 BPM) to the output edge it
  // makes. The knob has long settled by then.
  async function echoDelay(opts, j = OUT_A) {
    const { outs, ins } = await tardy({ bpm: 40, seconds: 2.6, ...opts })
    const input = risingEdges(ins[j]).find((i) => i > SR)
    const output = risingEdges(outs[j]).find((i) => i >= input)
    return (output - input) / SR
  }

  it('describes two 0/10 V gate outputs and two gate inputs, both on the clock', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([
      ['F3', 'gate', [0, 10]],
      ['F4', 'gate', [0, 10]],
    ])
    expect(desc.inputs.map((j) => [j.short, j.kind])).toEqual([
      ['F1', 'gate'],
      ['F2', 'gate'],
    ])
    // The module is silent until a gate arrives, so a new bench clocks both.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['clock', 'clock'])
    expect(defaultMonitor(desc.outputs)).toBe(desc.outputs[OUT_A].index)
    expect(desc.controls[LINK].type).toBe('latch')
    expect(controlText(desc.controls[LINK], 1)).toBe('On')
    // The delay in milliseconds depends on Range, so the page shows the knob
    // position with no unit.
    expect(controlText(desc.controls[DELAY_A], 0.5)).toBe('0.50')
    expect(controlText(desc.controls[DELAY_B], 0.5)).toBe('0.50')
  })

  it('maps the Range knob to the three ranges at the firmware thresholds', () => {
    expect(Object.values(RANGES).map(select3)).toEqual([0, 1, 2])
  })

  it('matches a JS copy of the Rack module sample for sample, at 48000 and 44100 Hz', async () => {
    const square = ['lfo', { rate: 3.1, level: 5, shape: 3 }]
    const cases = [
      { delayA: 0, delayB: 0, range: 1, link: 0 },
      { delayA: 0.3, delayB: 0.8, range: RANGES.long, link: 0 },
      { delayA: 0.7, delayB: 0.1, range: RANGES.medium, link: 1, sources: [['clock', { width: 10 }], square] },
      { delayA: 1, delayB: 0.45, range: RANGES.short, link: 0, sources: [square, ['clock', { width: 1 }]] },
      { delayA: 0.5, delayB: 1, range: f(340 / 1023), link: 0, bpm: 600 },
      { delayA: 0.25, delayB: 0.6, range: f(681 / 1023), link: 1, bpm: 900 },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { outs, ins, lights } = await tardy({ ...c, sampleRate, seconds: 3 })
        const ref = rackReference({ ...c, ins, sampleRate })
        for (const j of [OUT_A, OUT_B]) {
          expect(worstDiff(outs[j], ref.outs[j]), `${sampleRate} Hz, output ${j}, ${JSON.stringify(c)}`).toBe(0)
          expect(span(outs[j]), `${sampleRate} Hz, output ${j}`).toBe(10)
        }
        expect(worstLightDiff(lights, ref.light), `${sampleRate} Hz, LED, ${JSON.stringify(c)}`).toBeLessThan(1e-6)
      }
    }
  })

  it('delays each gate by up to 107, 427 or 853 ms, as Range picks', async () => {
    for (const [name, knob] of Object.entries(RANGES)) {
      const want = MAX_TICKS[name] / 2400
      // The input waits for the next tick, so the echo can be up to one tick
      // late.
      const got = await echoDelay({ delayA: 1, range: knob })
      expect(got, name).toBeGreaterThanOrEqual(want - 1 / SR)
      expect(got, name).toBeLessThanOrEqual(want + 1 / 2400 + 1 / SR)
    }
  })

  it('sets the delay of each channel with its own knob', async () => {
    const a = await echoDelay({ delayA: 0.5, delayB: 0.1, range: RANGES.long }, OUT_A)
    const b = await echoDelay({ delayA: 0.5, delayB: 0.1, range: RANGES.long }, OUT_B)
    // Ticks: 1 + 2 * 1023 * knob, rounded.
    expect(a).toBeCloseTo(1024 / 2400, 2)
    expect(b).toBeCloseTo(205 / 2400, 2)
    // At 0 the echo comes one tick later, about 0.4 ms.
    expect(await echoDelay({ delayA: 0 })).toBeLessThan(1 / 1000)
  })

  it('makes channel B follow the Delay A knob while Link is on', async () => {
    const opts = { delayA: 0.6, delayB: 0, range: RANGES.medium, link: 1 }
    const a = await echoDelay(opts, OUT_A)
    expect(await echoDelay(opts, OUT_B)).toBe(a)
    expect(a).toBeGreaterThan(0.2)
    expect(await echoDelay({ ...opts, link: 0 }, OUT_B)).toBeLessThan(1 / 1000)
  })

  it('keeps the length of each gate, and echoes a 10 ms manual trigger', async () => {
    const { outs, ins } = await tardy({ delayA: 0.2, sources: [['clock', { width: 30 }]], seconds: 2 })
    const high = (xs) => xs.filter((v) => v >= 1).length
    // The echo has the same length within one tick at each end.
    expect(Math.abs(high(outs[OUT_A]) - high(ins[F1]))).toBeLessThan((2 * risingEdges(ins[F1]).length * SR) / 2400)

    const { engine } = await tardy({ sources: [['trigger'], ['off']], seconds: 0.05 })
    engine.fire(F1)
    const after = renderJacks(engine, 0.2).outs[OUT_A]
    expect(risingEdges(after)).toHaveLength(1)
    expect(after.filter((v) => v === 10).length / SR).toBeCloseTo(0.01, 3)
  })

  it('turns a gate on at 1 V and off at 0.1 V', async () => {
    const { engine } = await tardy({ sources: [['voltage', { volts: 0 }]], seconds: 0.01 })
    const stateAt = (volts) => {
      engine.setSource(F1, 'voltage', { volts })
      const out = renderJacks(engine, 0.01).outs[OUT_A]
      return out[out.length - 1]
    }
    expect([0.9, 1, 0.2, 0.1, 0.9].map(stateAt)).toEqual([0, 10, 10, 0, 0])
  })

  it('lights the LED while either output is high, and dims it at idle while Link is on', async () => {
    const idle = async (link) => {
      const { lights } = await tardy({ link, sources: [], seconds: 0.5 })
      return lights[lights.length - 1][0]
    }
    expect(await idle(0)).toBe(0)
    expect(await idle(1)).toBeCloseTo(0.08, 6)
    // Only F2 has a gate, so the LED follows output B.
    const { outs, lights } = await tardy({ sources: [['off'], ['clock']], seconds: 1 })
    lights.forEach((l, b) => {
      if (outs[OUT_B][(b + 1) * BLOCK - 1] === 10) expect(l[0]).toBe(1)
    })
    expect(Math.min(...lights.map((l) => l[0]))).toBeLessThan(0.01)
  })

  it('clears the gates in flight on reset', async () => {
    const { engine } = await tardy({ delayA: 1, range: RANGES.long, sources: [['clock'], ['off']], seconds: 0.4 })
    engine.setSource(F1, 'off')
    engine.wm.wm_reset()
    const after = renderJacks(engine, 1).outs[OUT_A]
    expect(after.every((v) => v === 0)).toBe(true)
  })

  it('stays at 0 or 10 V with no NaN at every knob and CV extreme', async () => {
    for (const delay of [0, 1]) {
      for (const range of [0, 1]) {
        for (const link of [0, 1]) {
          for (const volts of [-5, 10]) {
            const sources = [
              ['voltage', { volts }],
              ['lfo', { rate: 20, level: 5, shape: 3 }],
            ]
            const { outs, lights } = await tardy({
              delayA: delay,
              delayB: 1 - delay,
              range,
              link,
              sources,
              seconds: 0.5,
            })
            const label = `delay ${delay} range ${range} link ${link} volts ${volts}`
            outs.forEach((out, j) =>
              expect(
                out.every((v) => v === 0 || v === 10),
                `${label}, output ${j}`,
              ).toBe(true),
            )
            expect(
              lights.every((l) => l[0] >= 0 && l[0] <= 1),
              label,
            ).toBe(true)
          }
        }
      }
    }
  })

  it('ignores a NaN on F1 and F2, and recovers', async () => {
    const nan = ['voltage', { volts: NaN }]
    const { engine, outs } = await tardy({ sources: [nan, nan], seconds: 0.3 })
    for (const out of outs) expect(out.every((v) => v === 0)).toBe(true)
    engine.setSource(F1, 'clock')
    engine.setSource(F2, 'clock')
    const after = renderJacks(engine, 1).outs
    for (const out of after) expect(span(out)).toBe(10)
  })

  it('puts a NaN control back to its default', async () => {
    const { engine } = await tardy({ delayA: 1, range: RANGES.long, seconds: 0.01 })
    engine.wm.wm_set_control(DELAY_A, NaN)
    engine.wm.wm_set_control(RANGE, NaN)
    const { outs, ins } = renderJacks(engine, 2)
    // Delay A goes back to 0, so the echo follows its input within a tick.
    const input = risingEdges(ins[F1]).find((i) => i > SR)
    const output = risingEdges(outs[OUT_A]).find((i) => i >= input)
    expect((output - input) / SR).toBeLessThan(1 / 1000)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-square-vco'))('mod2-square-vco behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-square-vco')
  const [TUNE, OCTAVE, VIB, CHIP] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  // An Octave knob value inside each of the six steps (1, 2, 4, 8, 16, 32x).
  const OCTAVE_STEPS = [0, 0.2, 0.4, 0.6, 0.8, 1]
  const VIB_DEFAULT = desc.controls[VIB].default

  // Set the knobs and the sources, run one block, press the chiptune button
  // `chip` times, then run `seconds`. Each press takes two blocks: one with
  // the button down and one with it up, because the web module reads the
  // button once per block and counts only a change from up to down. The
  // first block lets the button trigger see the button up: like Rack's, it
  // starts uninitialized. The returned jacks include all these blocks; `ins`
  // holds IN1, IN2 and CV as the sources filled them.
  async function sq({
    tune = 0,
    octave = 0,
    vib = VIB_DEFAULT,
    chip = 0,
    in1 = null,
    in2 = null,
    cv = null,
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(TUNE, tune)
    engine.setControl(OCTAVE, octave)
    engine.setControl(VIB, vib)
    if (in1) engine.setSource(IN1, in1[0], in1[1])
    if (in2) engine.setSource(IN2, in2[0], in2[1])
    if (cv) engine.setSource(CV, cv[0], cv[1])
    const out = []
    const ins = [[], [], []]
    const step = () => {
      out.push(...engine.process()[0].buf)
      engine.inputs.forEach(({ buf }, j) => ins[j].push(...buf))
    }
    step()
    for (let i = 0; i < chip; i++) {
      engine.setControl(CHIP, 1)
      engine.setControl(CHIP, 0)
      step()
      step()
    }
    const run = renderJacks(engine, seconds)
    return {
      engine,
      out: Float32Array.from([...out, ...run.outs[0]]),
      ins: ins.map((xs, j) => Float32Array.from([...xs, ...run.ins[j]])),
    }
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod2-square-vco.cpp) with the core's knob mappings and
  // SquareVcoCore::process (SquareVcoCore.h), in 32-bit floats. It returns
  // the audio volts per sample. Press number i of the chiptune button lands
  // at the start of block 2i - 1, as in sq() above.
  function rackReference({ tune, octave, vib, chip, ins, sampleRate }) {
    const dt = f(1 / sampleRate)
    const edges = [102, 308, 514, 720, 926].map((a) => f(a / 1023))
    const octaveIdx = (v) => {
      const z = edges.findIndex((edge) => v < edge)
      return z === -1 ? 5 : z
    }
    const freqFactor = f(1 + f(tune))
    const out = new Float64Array(ins[0].length)
    let [oscPhase, lfoPhase, chipPhase] = [0, 0, 0]
    for (let s = 0; s < out.length; s++) {
      const chiptuneOn = Math.min(chip, Math.floor((Math.floor(s / BLOCK) + 1) / 2)) % 2 === 1
      const idx = octaveIdx(rackClamp(f(f(octave) + f(ins[IN1][s] / 10)), 0, 1))
      const vibDepth = f(rackClamp(f(f(vib) + f(ins[IN2][s] / 10)), 0, 1) * f(0.05))
      const cvMult = f(2 ** ins[CV][s])
      // SquareVcoCore::process().
      lfoPhase = f(lfoPhase + f(10 * dt))
      if (lfoPhase >= 1) lfoPhase = f(lfoPhase - 1)
      const vibratoMod = f(1 + f(f(Math.sin(f(lfoPhase * TWO_PI))) * vibDepth))
      let freq = f(f(f(f(40 * freqFactor) * 2 ** idx) * cvMult) * vibratoMod)
      if (chiptuneOn) {
        chipPhase = f(chipPhase + f(20 * dt))
        if (chipPhase >= 1) chipPhase = f(chipPhase - 1)
        if (chipPhase >= 0.5) freq = f(freq * 2)
      }
      freq = scClamp(freq, 1, 20000)
      oscPhase = f(oscPhase + f(freq * dt))
      if (oscPhase >= 1) oscPhase = f(oscPhase - 1)
      out[s] = oscPhase < 0.5 ? 5 : -5
    }
    return out
  }

  // Pitch in Hz: rising edges per second over the whole render, which runs
  // one block longer than `seconds`.
  async function hz(opts) {
    const sampleRate = opts.sampleRate ?? SR
    const { out } = await sq({ ...opts, seconds: 1 })
    return risingZeroCrossings(out) / (out.length / sampleRate)
  }

  // Rising edges of a signal in the first and the second half of each
  // vibrato LFO cycle (10 Hz, from phase 0 at the first sample). It counts
  // only whole LFO cycles.
  function edgesByLfoHalf(out, sampleRate) {
    const halves = [0, 0]
    const cycle = sampleRate / 10
    const end = Math.floor(out.length / cycle) * cycle
    for (let i = 1; i < end; i++) {
      if (out[i - 1] < 0 && out[i] >= 0) halves[Math.floor((i * 20) / sampleRate) % 2]++
    }
    return halves
  }

  it('describes one +/-5 V audio output, two CV inputs and a 1 V/oct input', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['OUT', 'audio', [-5, 5]]])
    expect(desc.inputs.map((j) => [j.index, j.short, j.kind])).toEqual([
      [IN1, 'IN1', 'cv'],
      [IN2, 'IN2', 'cv'],
      [CV, 'CV', 'voct'],
    ])
    expect(desc.controls[CHIP].type).toBe('button')
    expect(desc.settings).toEqual([])
    expect(desc.credit.license).toBe('CC0 1.0 Universal')
    // An audio output plays directly, so the monitor starts off.
    expect(defaultMonitor(desc.outputs)).toBe(null)
  })

  it('matches a JS copy of the Rack module sample for sample, at 48000 and 44100 Hz', async () => {
    const cases = [
      ...OCTAVE_STEPS.map((octave, i) => ({ tune: i / 5, octave, vib: i / 5, chip: i % 3 })),
      // Sources on each CV jack.
      { tune: 0.3, octave: 0.3, vib: 0.4, chip: 0, cv: ['sequence', { notes: '0 7 12 3', octave: 1 }] },
      { tune: 0.7, octave: 0.5, vib: 0.2, chip: 1, cv: ['lfo', { rate: 3, level: 0.5 }] },
      { tune: 0.1, octave: 0.2, vib: 0.4, chip: 0, in1: ['lfo', { rate: 2, level: 5 }] },
      { tune: 0.5, octave: 0.6, vib: 0, chip: 1, in2: ['lfo', { rate: 4, level: 5 }] },
      { tune: 0.9, octave: 1, vib: 1, chip: 0, in1: ['voltage', { volts: -5 }], in2: ['voltage', { volts: -5 }] },
      // Two presses turn the chiptune mode back off.
      { tune: 0.2, octave: 0.4, vib: 0.6, chip: 2 },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { out, ins } = await sq({ ...c, sampleRate, seconds: 0.5 })
        const ref = rackReference({ chip: 0, ...c, ins, sampleRate })
        expect(worstDiff(out, ref), `${sampleRate} Hz, ${JSON.stringify(c)}`).toBe(0)
        expect(span(out)).toBe(10)
      }
    }
  })

  it('plays a 40 Hz square at the defaults, from 40 to 80 Hz across Tune', async () => {
    const { out } = await sq()
    expect(out.every((v) => v === 5 || v === -5)).toBe(true)
    expect(Math.abs((await hz({})) - 40)).toBeLessThanOrEqual(1)
    expect(Math.abs((await hz({ vib: 0, tune: 0.5 })) - 60)).toBeLessThanOrEqual(1)
    expect(Math.abs((await hz({ vib: 0, tune: 1 })) - 80)).toBeLessThanOrEqual(1)
  })

  it('steps the pitch 1, 2, 4, 8, 16 and 32 times across Octave', async () => {
    for (const [k, octave] of OCTAVE_STEPS.entries()) {
      expect(Math.abs((await hz({ vib: 0, octave })) - 40 * 2 ** k), `octave ${octave}`).toBeLessThanOrEqual(1)
    }
  })

  it('adds IN1 to the Octave knob, 10 V for the full turn', async () => {
    // Knob 0.4 and knob 0 with 4 V on IN1 give the same samples.
    const knob = (await sq({ octave: 0.4, seconds: 0.25 })).out
    const cv = (await sq({ octave: 0, in1: ['voltage', { volts: 4 }], seconds: 0.25 })).out
    expect(worstDiff(knob, cv)).toBe(0)
    expect(Math.abs((await hz({ vib: 0, octave: 0, in1: ['voltage', { volts: 4 }] })) - 160)).toBeLessThanOrEqual(1)
    // A negative CV lowers the step, and the sum stops at the knob ends.
    expect(Math.abs((await hz({ vib: 0, octave: 1, in1: ['voltage', { volts: -5 }] })) - 160)).toBeLessThanOrEqual(1)
    expect(Math.abs((await hz({ vib: 0, octave: 0.2, in1: ['voltage', { volts: -5 }] })) - 40)).toBeLessThanOrEqual(1)
    expect(Math.abs((await hz({ vib: 0, octave: 0.8, in1: ['voltage', { volts: 10 }] })) - 1280)).toBeLessThanOrEqual(1)
  })

  it('bends the pitch at 10 Hz by the Vibrato depth, and holds it still at 0', async () => {
    // Near 1750 Hz, the first half of each LFO cycle runs fast and the second
    // half runs slow, by 2/pi of the depth on average. The pitch is not a
    // whole multiple of 10 Hz, so no edge falls on each cycle's start.
    const halves = async (opts) => edgesByLfoHalf((await sq({ tune: 0.37, octave: 1, ...opts })).out, SR)
    const ratio = (depth) => (1 + (2 / Math.PI) * depth) / (1 - (2 / Math.PI) * depth)
    const [up0, down0] = await halves({ vib: 0 })
    expect(Math.abs(up0 - down0)).toBeLessThanOrEqual(2)
    const [up, down] = await halves({ vib: 1 })
    expect(Math.abs(up / down - ratio(0.05))).toBeLessThan(0.005)
    const [upDefault, downDefault] = await halves({})
    expect(Math.abs(upDefault / downDefault - ratio(0.02))).toBeLessThan(0.005)
  })

  it('adds IN2 to the Vibrato depth knob, 10 V for the full turn', async () => {
    const knob = (await sq({ octave: 1, vib: 1, seconds: 0.25 })).out
    const cv = (await sq({ octave: 1, vib: 0, in2: ['voltage', { volts: 10 }], seconds: 0.25 })).out
    expect(worstDiff(knob, cv)).toBe(0)
    // -5 V from the default 0.4 reaches 0: no vibrato.
    const still = (await sq({ octave: 1, vib: 0, seconds: 0.25 })).out
    const cut = (await sq({ octave: 1, in2: ['voltage', { volts: -5 }], seconds: 0.25 })).out
    expect(worstDiff(still, cut)).toBe(0)
  })

  it('doubles the pitch for +1 V on CV, and plays the same pitch at 44100 Hz as at 48000 Hz', async () => {
    const f0 = await hz({ vib: 0, octave: 0.4, cv: ['voltage', { volts: 0 }] })
    const f1 = await hz({ vib: 0, octave: 0.4, cv: ['voltage', { volts: 1 }] })
    expect(Math.abs(f0 - 160)).toBeLessThanOrEqual(1)
    expect(Math.abs(f1 - 320)).toBeLessThanOrEqual(1)
    const at44 = await hz({ octave: 0.4, sampleRate: 44100 })
    expect(Math.abs(at44 - (await hz({ octave: 0.4 })))).toBeLessThanOrEqual(1)
  })

  it('turns the chiptune mode on and off with the button, and shows it on the LED', async () => {
    const { engine } = await sq({ vib: 0, octave: 0.4, seconds: 0.01 })
    const pitch = () => risingZeroCrossings(render(engine, 1))
    expect(engine.lights()[0]).toBe(0)
    expect(Math.abs(pitch() - 160)).toBeLessThanOrEqual(1)
    for (const [light, edges] of [
      [1, 240],
      [0, 160],
    ]) {
      engine.setControl(CHIP, 1)
      engine.setControl(CHIP, 0)
      engine.process()
      expect(engine.lights()[0]).toBe(light)
      // On, the pitch spends half of each 20 Hz cycle an octave up: 1.5 times
      // as many edges in all.
      expect(Math.abs(pitch() - edges), `light ${light}`).toBeLessThanOrEqual(2)
    }
  })

  it('jumps an octave up in the second half of each 20 Hz chiptune cycle', async () => {
    const { out } = await sq({ vib: 0, octave: 0.4, chip: 1, seconds: 1 })
    // The chiptune phase starts at the press, at the start of block 1.
    const halves = [0, 0]
    for (let i = BLOCK + 1; i < out.length; i++) {
      if (out[i - 1] < 0 && out[i] >= 0) halves[Math.floor(((i - BLOCK) * 40) / SR) % 2]++
    }
    expect(halves[1] / halves[0]).toBeCloseTo(2, 1)
  })

  it('turns the chiptune mode off and starts over on reset', async () => {
    const opts = { tune: 0.3, octave: 0.6, vib: 0.8, seconds: 0.25 }
    const fresh = (await sq(opts)).out
    const { engine } = await sq({ ...opts, chip: 1 })
    expect(engine.lights()[0]).toBe(1)
    engine.wm.wm_reset()
    expect(engine.lights()[0]).toBe(0)
    // The button trigger is uninitialized again, so the first block after
    // reset matches the first block of a new engine.
    const after = render(engine, 0.25 + BLOCK / SR)
    expect(worstDiff(after.subarray(0, fresh.length), fresh)).toBe(0)
    // The button still works after reset.
    engine.setControl(CHIP, 1)
    engine.setControl(CHIP, 0)
    engine.process()
    expect(engine.lights()[0]).toBe(1)
  })

  it('stays at +/-5 V with no NaN at both ends of the pitch range', async () => {
    for (const sampleRate of [44100, 48000]) {
      for (const [octave, volts, chip] of [
        [1, 10, 1],
        [0, -5, 0],
      ]) {
        // At the low end the pitch is 1.25 Hz, so run long enough for both
        // halves of a cycle.
        const { out } = await sq({ tune: octave, octave, chip, cv: ['voltage', { volts }], sampleRate, seconds: 1 })
        expect(
          out.every((v) => v === 5 || v === -5),
          JSON.stringify({ sampleRate, octave, volts }),
        ).toBe(true)
        expect(span(out)).toBe(10)
      }
    }
  })

  // Rack never holds a NaN param, so the glue puts a knob that gets a NaN
  // back to its default.
  it('plays the default sound after a NaN on each knob', async () => {
    const run = async (index) => {
      const { engine } = await load(desc)
      if (index !== null) {
        engine.setControl(index, 0.7)
        engine.setControl(index, NaN)
      }
      return render(engine, 0.5)
    }
    const base = await run(null)
    expect(span(base)).toBe(10)
    for (const c of desc.controls.filter((x) => x.type === 'knob')) {
      expect(worstDiff(await run(c.index), base), c.name).toBe(0)
    }
  })

  it('reads a NaN on CV as 0 V, and plays on when CV is normal again', async () => {
    const zero = (await sq({ octave: 0.4, cv: ['voltage', { volts: 0 }], seconds: 0.25 })).out
    const { engine, out } = await sq({ octave: 0.4, cv: ['voltage', { volts: NaN }], seconds: 0.25 })
    expect(worstDiff(out, zero)).toBe(0)
    engine.setSource(CV, 'voltage', { volts: 1 })
    const after = render(engine, 1)
    expect(after.every((v) => v === 5 || v === -5)).toBe(true)
    expect(Math.abs(risingZeroCrossings(after) - 320)).toBeLessThanOrEqual(2)
  })

  it('reads a NaN on IN1 or IN2 as the top of the knob range, as Rack clamp() does', async () => {
    const top = (await sq({ octave: 1, vib: 1, seconds: 0.25 })).out
    const nan = (
      await sq({ octave: 0, vib: 0, in1: ['voltage', { volts: NaN }], in2: ['voltage', { volts: NaN }], seconds: 0.25 })
    ).out
    expect(worstDiff(nan, top)).toBe(0)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-booker'))('mod2-booker behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-booker')
  const [REG, VOL, TUNE, LESLIE] = [0, 1, 2, 3]
  const [LESLIE_SETTING, KEY_SETTING] = [0, 1]
  const [GATE, PEDAL, CV] = [0, 1, 2]
  const [OFF, CHORALE, TREMOLO] = [0, 1, 2]
  const [DRONE, GATED] = [0, 1]
  const FULL_ORGAN = 0
  const SINE = 14
  // TUNE_SPAN_OCT in the Rack module: the Tune knob's top, in octaves.
  const TUNE_SPAN = 4.94
  // kBookerBaseHz: the 16' drawbar at 0 V.
  const BASE_HZ = f(32.7)

  // Set the knobs, the settings and the sources, then run `seconds`. Each
  // source is [kind, params] or null (off).
  async function booker({
    reg = FULL_ORGAN,
    vol = 0.4,
    tune = 2,
    leslie = TREMOLO,
    key = DRONE,
    gate = null,
    pedal = null,
    cv = null,
    seconds = 0.5,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(REG, reg)
    engine.setControl(VOL, vol)
    engine.setControl(TUNE, tune)
    engine.setSetting(LESLIE_SETTING, leslie)
    engine.setSetting(KEY_SETTING, key)
    if (gate) engine.setSource(GATE, gate[0], gate[1])
    if (pedal) engine.setSource(PEDAL, pedal[0], pedal[1])
    if (cv) engine.setSource(CV, cv[0], cv[1])
    const run = renderBlocks(engine, seconds)
    return { engine, out: run.outs[0], ins: run.ins, lights: run.lights }
  }

  // BookerCore.h's tables: upstream's tonewheel ratios, drawbar taper and 16
  // registrations.
  const RATIOS = [1, 2, 3, 4, 6, 8, 10, 12, 16]
  const STOP_AMP = [0, 7, 18, 32, 48, 65, 85, 105, 127]
  const STOPS = [
    '888888888',
    '885324588',
    '888800000',
    '888630000',
    '878000456',
    '843000000',
    '808808008',
    '888000008',
    '868666568',
    '888600000',
    '886800300',
    '888768888',
    '888878678',
    '808000008',
    '080000000',
    '876543211',
  ].map((s) => [...s].map(Number))

  // sc::bookerSine: an odd polynomial over [-pi, pi], in the C++'s order.
  const SINE_C = [-1.66666546e-1, 8.33216076e-3, -1.98047539e-4, 2.60190306e-6].map(f)
  function bookerSine(turns) {
    const z = f(f(turns - 0.5) * TWO_PI)
    const z2 = f(z * z)
    let t = f(z2 * SINE_C[3])
    t = f(z2 * f(SINE_C[2] + t))
    t = f(z2 * f(SINE_C[1] + t))
    t = f(z2 * f(SINE_C[0] + t))
    return -f(z * f(1 + t))
  }

  // sc::softSat (sc_dsp.h).
  function softSat(x) {
    if (x > 3) return 1
    if (x < -3) return -1
    const x2 = f(x * x)
    return f(f(x * f(27 + x2)) / f(27 + f(9 * x2)))
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod2-booker.cpp) and BookerCore::process(), in 32-bit floats. `ins` are
  // the three input jacks as the sources filled them. Drone feeds the gate
  // trigger 10 V, as an empty IN1 does in Rack. It returns the audio volts
  // and the LED per sample.
  function rackReference({ reg, vol, tune, leslie, key, ins, sampleRate }) {
    const dt = f(1 / sampleRate)
    // The controls as the wasm holds them: the page's 0..1 value as a float,
    // times the Rack range.
    const amp = STOPS[reg].map((s) => f(STOP_AMP[s] * f(1 / 127)))
    const volume = f(vol)
    const tuneOct = f(f(tune / TUNE_SPAN) * f(TUNE_SPAN))
    const gateTrigger = rackSchmittState()
    const speedTrigger = rackSchmittState()
    const phase = new Array(9).fill(0)
    let lesliePhase = 0
    let leslieRate = 0
    let keyLevel = 0
    const nyquist = f(0.5 / dt)
    const fadeStart = f(f(0.8) * nyquist)
    const fadeSpan = f(f(0.15) * nyquist)
    const invFast = f(1 / f(5.66))
    const n = ins[0].length
    const out = new Float64Array(n)
    const env = new Float64Array(n)
    for (let s = 0; s < n; s++) {
      speedTrigger.process(ins[PEDAL][s])
      const mode = leslie === OFF ? OFF : speedTrigger.state === 'high' ? TREMOLO : leslie
      gateTrigger.process(key === DRONE ? 10 : ins[GATE][s])
      const gate = gateTrigger.state === 'high'
      const volts = f(tuneOct + ins[CV][s])
      const freq = rackClamp(f(BASE_HZ * f(2 ** volts)), 1, 8000)

      // Leslie rotor.
      const target = mode === CHORALE ? f(0.66) : mode === TREMOLO ? f(5.66) : 0
      const tau = target > leslieRate ? 1 : f(1.6)
      leslieRate = f(leslieRate + f(f(target - leslieRate) * scClamp(f(dt / tau), 0, 1)))
      lesliePhase = f(lesliePhase + f(leslieRate * dt))
      if (lesliePhase >= 1) lesliePhase = f(lesliePhase - Math.trunc(lesliePhase))
      const lfo = bookerSine(lesliePhase)
      const spin = f(leslieRate * invFast)
      const pitchMod = f(1 + f(f(f(0.01) * spin) * lfo))
      const amMod = f(1 - f(f(f(f(31 / 256) * spin) * 0.5) * f(1 - lfo)))

      // Key envelope.
      if (gate) keyLevel = Math.min(1, f(keyLevel + f(dt / f(0.003))))
      else keyLevel = Math.max(0, f(keyLevel - f(dt / f(0.01))))

      // Nine tonewheels.
      const f0 = f(freq * pitchMod)
      let sum = 0
      for (let i = 0; i < 9; i++) {
        const fi = f(f0 * RATIOS[i])
        phase[i] = f(phase[i] + f(fi * dt))
        if (phase[i] >= 1) phase[i] = f(phase[i] - Math.trunc(phase[i]))
        let g = amp[i]
        if (g <= 0) continue
        if (fi > fadeStart) {
          g = f(g * scClamp(f(f(f(fadeStart + fadeSpan) - fi) / fadeSpan), 0, 1))
          if (g <= 0) continue
        }
        sum = f(sum + f(g * bookerSine(phase[i])))
      }

      out[s] = f(softSat(f(f(f(f(f(0.2582) * volume) * amMod) * keyLevel) * sum)) * 5)
      env[s] = f(keyLevel * f(1 - f(f(f(f(0.85) * spin) * 0.5) * f(1 - lfo))))
    }
    return { out, env }
  }

  const hz = async (opts) => risingZeroCrossings((await booker({ leslie: OFF, seconds: 1, ...opts })).out)

  // Rising crossings of a signal through its own mean.
  function crossingsOfMean(xs) {
    const m = mean(xs)
    return risingZeroCrossings(xs.map((v) => v - m))
  }

  it('describes its jacks, its two settings and its 16 registrations', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['OUT', 'audio', [-5, 5]]])
    expect(desc.inputs.map((j) => [j.index, j.short, j.kind])).toEqual([
      [GATE, 'IN1', 'gate'],
      [PEDAL, 'IN2', 'gate'],
      [CV, 'CV', 'voct'],
    ])
    // No input starts with a source: the organ drones from the start.
    expect(desc.inputs.some((j) => 'defaultSource' in j)).toBe(false)
    expect(desc.settings.map((s) => [s.index, s.default, s.choices.length])).toEqual([
      [LESLIE_SETTING, TREMOLO, 3],
      [KEY_SETTING, DRONE, 2],
    ])
    const reg = desc.controls[REG]
    expect([reg.min, reg.max, reg.snap, reg.choices.length]).toEqual([0, 15, true, 16])
    expect(controlText(reg, FULL_ORGAN)).toBe('888888888 Full Organ')
    expect(controlText(reg, SINE)).toBe('080000000 Sine')
    expect(desc.controls[TUNE].max).toBe(TUNE_SPAN)
    expect(desc.controls[LESLIE].type).toBe('button')
    // An audio output plays directly, so the monitor starts off.
    expect(defaultMonitor(desc.outputs)).toBe(null)
  })

  it('matches a JS copy of the Rack module within 1 mV, and its LED, at 48000 and 44100 Hz', async () => {
    const cases = [
      // The defaults: Full Organ, tremolo spinning up, a drone.
      { reg: FULL_ORGAN, vol: 0.4, tune: 2, leslie: TREMOLO, key: DRONE },
      // Sine with a melody on CV and a chorale.
      { reg: SINE, vol: 1, tune: 0, leslie: CHORALE, key: DRONE, cv: ['sequence', { notes: '0 7 12 3', octave: 1 }] },
      // Notes from IN1, with the Leslie off. The square LFO opens and closes
      // the key six times a second.
      { reg: 1, vol: 0.7, tune: 1.5, leslie: OFF, key: GATED, gate: ['lfo', { rate: 6, shape: 3, level: 5 }] },
      // The pedal on IN2 switches a chorale to tremolo and back; a vibrato on
      // CV.
      {
        reg: 11,
        vol: 0.5,
        tune: 2.5,
        leslie: CHORALE,
        key: DRONE,
        pedal: ['lfo', { rate: 3, shape: 3, level: 5 }],
        cv: ['lfo', { rate: 5, level: 0.1 }],
      },
      // The pedal cannot start a stopped rotor.
      { reg: 6, vol: 0.6, tune: 2, leslie: OFF, key: DRONE, pedal: ['voltage', { volts: 5 }] },
      // High notes: the top drawbars fade out below Nyquist.
      { reg: 15, vol: 0.8, tune: TUNE_SPAN, leslie: TREMOLO, key: DRONE, cv: ['voltage', { volts: 2.5 }] },
      // Full Organ at full volume runs into the soft clip.
      { reg: FULL_ORGAN, vol: 1, tune: 3, leslie: TREMOLO, key: GATED, gate: ['clock', { width: 30 }] },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const { out, ins, lights } = await booker({ ...c, sampleRate })
        const ref = rackReference({ ...c, ins, sampleRate })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        expect(worstDiff(out, ref.out), label).toBeLessThan(1e-3)
        expect(worstLightDiff(lights, ref.env), label).toBeLessThan(1e-5)
        expect(span(out), label).toBeGreaterThan(0.5)
      }
    }
  })

  it('plays the Sine registration at 261.6 Hz at the default Tune, the same at 44100 Hz', async () => {
    // Sine pulls out only the 8' drawbar, twice the 16' fundamental: two
    // octaves above C0 that is 4 x 2 x 32.7 Hz.
    expect(Math.abs((await hz({ reg: SINE })) - 261.6)).toBeLessThanOrEqual(2)
    expect(Math.abs((await hz({ reg: SINE, sampleRate: 44100 })) - 261.6)).toBeLessThanOrEqual(2)
  })

  it('spans 4.94 octaves on Tune and doubles the pitch for +1 V on CV', async () => {
    expect(Math.abs((await hz({ reg: SINE, tune: 0 })) - 65.4)).toBeLessThanOrEqual(2)
    const top = 65.4 * 2 ** TUNE_SPAN
    expect(Math.abs((await hz({ reg: SINE, tune: TUNE_SPAN })) - top) / top).toBeLessThan(0.01)
    const f0 = await hz({ reg: SINE, cv: ['voltage', { volts: 0 }] })
    const f1 = await hz({ reg: SINE, cv: ['voltage', { volts: 1 }] })
    expect(f1 / f0).toBeCloseTo(2, 1)
  })

  it('gives each of the 16 registrations its own sound, with the drawbars it names', async () => {
    const outs = []
    for (let reg = 0; reg < 16; reg++) outs.push((await booker({ reg, leslie: OFF, seconds: 0.1 })).out)
    for (let a = 0; a < 16; a++) {
      for (let b = a + 1; b < 16; b++) {
        expect(worstDiff(outs[a], outs[b]), `registrations ${a} and ${b}`).toBeGreaterThan(0.05)
      }
    }
    // At the default Tune the 16' drawbar is 130.8 Hz and the 8' is 261.6 Hz.
    // Sine has no 16'; Full Organ has both.
    const sine = (await booker({ reg: SINE, leslie: OFF, seconds: 1 })).out
    const full = (await booker({ reg: FULL_ORGAN, leslie: OFF, seconds: 1 })).out
    const p16 = (x) => powerAt(x, 130.8, SR)
    const p8 = (x) => powerAt(x, 261.6, SR)
    expect(p16(sine)).toBeLessThan(p8(sine) / 1000)
    expect(p16(full)).toBeGreaterThan(p8(full) / 10)
  })

  it('scales the level with Volume, gives silence at 0, and overdrives Full Organ at full volume', async () => {
    const quiet = (await booker({ vol: 0 })).out
    expect(quiet.every((v) => v === 0)).toBe(true)
    // Sine peaks at a quarter of full scale, below the soft clip, so its
    // level follows Volume closely.
    const half = span((await booker({ reg: SINE, leslie: OFF, vol: 0.5 })).out)
    const full = span((await booker({ reg: SINE, leslie: OFF, vol: 1 })).out)
    expect(full / half).toBeGreaterThan(1.9)
    expect(full / half).toBeLessThan(2.1)
    expect(full).toBeLessThan(3)
    // Full Organ at full volume reaches the soft clip: its peaks come near
    // the +/-5 V ceiling and grow less than Volume does (2.5 times from 0.4
    // to 1).
    const organ = (await booker({ vol: 1, leslie: OFF })).out
    const organLow = (await booker({ vol: 0.4, leslie: OFF })).out
    expect(shareAbove(organ, 4)).toBeGreaterThan(0.05)
    expect(span(organ) / span(organLow)).toBeLessThan(2.2)
  })

  it('steps the Leslie off, chorale, tremolo with the button, the same as the setting', async () => {
    // The button trigger starts uninitialized, so one block with the button
    // up comes first.
    const { engine } = await booker({ seconds: 0.01 })
    const ref = await booker({ seconds: 0.01 })
    expect(engine.settings()[LESLIE_SETTING]).toBe(TREMOLO)
    for (const next of [OFF, CHORALE, TREMOLO]) {
      press(engine, LESLIE)
      ref.engine.setSetting(LESLIE_SETTING, next)
      const a = render(engine, 0.3)
      const b = render(ref.engine, 0.3)
      expect(engine.settings()[LESLIE_SETTING]).toBe(next)
      expect(worstDiff(a, b), `Leslie ${next}`).toBe(0)
    }
  })

  it('shows the rotor on the LED: still with the Leslie off, slow dips in chorale, fast deep dips in tremolo', async () => {
    // The rotor glides to its speed over about a second, so measure from 5 s
    // to 7 s. The LED is read once per block, 375 times a second.
    const led = async (leslie) => (await booker({ leslie, seconds: 7 })).lights.map((l) => l[0]).slice(1875)
    const off = await led(OFF)
    expect(off.every((v) => v === 1)).toBe(true)
    const chorale = await led(CHORALE)
    expect(Math.min(...chorale)).toBeGreaterThan(0.85)
    expect(crossingsOfMean(chorale)).toBeLessThanOrEqual(2)
    const tremolo = await led(TREMOLO)
    expect(Math.min(...tremolo)).toBeLessThan(0.3)
    // 5.66 rotor turns a second, over 2 s.
    expect(Math.abs(crossingsOfMean(tremolo) - 11)).toBeLessThanOrEqual(1)
  })

  it('takes the rotor to tremolo while IN2 is high, but does not start a stopped rotor', async () => {
    const pedal = ['voltage', { volts: 5 }]
    const chorale = (await booker({ leslie: CHORALE, pedal })).out
    const tremolo = (await booker({ leslie: TREMOLO })).out
    expect(worstDiff(chorale, tremolo)).toBe(0)
    const off = (await booker({ leslie: OFF, pedal })).out
    const offAlone = (await booker({ leslie: OFF })).out
    expect(worstDiff(off, offAlone)).toBe(0)
    expect(worstDiff(chorale, offAlone)).toBeGreaterThan(0.01)
  })

  it('drones and ignores IN1 in the Drone setting, and plays notes from IN1 in the Gate setting', async () => {
    const clock = ['clock', {}]
    const droneAlone = (await booker({ key: DRONE })).out
    const droneClock = (await booker({ key: DRONE, gate: clock })).out
    expect(worstDiff(droneAlone, droneClock)).toBe(0)

    // Gate with nothing on IN1: silence and a dark LED.
    const silent = await booker({ key: GATED })
    expect(silent.out.every((v) => v === 0)).toBe(true)
    expect(silent.lights.every((l) => l[0] === 0)).toBe(true)

    // The bench clock at 120 BPM: high from 0 to 0.25 s, low to 0.5 s. The
    // key releases in 10 ms.
    const { out } = await booker({ key: GATED, gate: clock })
    expect(span(out.subarray(0.05 * SR, 0.2 * SR))).toBeGreaterThan(0.5)
    expect(out.subarray(0.27 * SR, 0.5 * SR).every((v) => v === 0)).toBe(true)
  })

  it('starts the drone when the Key setting goes back to Drone with IN1 low', async () => {
    const { engine } = await booker({ key: GATED, seconds: 0.05 })
    engine.setSetting(KEY_SETTING, DRONE)
    expect(span(render(engine, 0.1))).toBeGreaterThan(0.5)
    engine.setSetting(KEY_SETTING, GATED)
    const released = render(engine, 0.1)
    expect(released.subarray(0.02 * SR).every((v) => v === 0)).toBe(true)
  })

  it('resets the voice and the Leslie on reset, and keeps the Key setting', async () => {
    const gate = ['voltage', { volts: 10 }]
    const { engine } = await booker({ key: GATED, gate, seconds: 0.2 })
    press(engine, LESLIE)
    render(engine, 0.2)
    expect(engine.settings()[LESLIE_SETTING]).toBe(OFF)
    engine.wm.wm_reset()
    expect(engine.settings()).toEqual([TREMOLO, GATED])
    expect(engine.lights()[0]).toBe(0)
    // After the reset the module plays as a new one with the same settings.
    const after = render(engine, 0.3)
    const fresh = (await booker({ key: GATED, gate, seconds: 0.3 })).out
    expect(worstDiff(after, fresh)).toBe(0)
  })

  it('plays its default sound after a NaN on each knob', async () => {
    const run = async (index) => {
      const { engine } = await load(desc)
      if (index !== null) engine.setControl(index, NaN)
      return render(engine, 0.3)
    }
    const base = await run(null)
    expect(span(base)).toBeGreaterThan(0.5)
    for (const c of desc.controls.filter((x) => x.type === 'knob')) {
      expect(worstDiff(await run(c.index), base), c.name).toBe(0)
    }
  })

  it('recovers from a NaN on CV', async () => {
    const { engine, out } = await booker({ cv: ['voltage', { volts: NaN }], seconds: 0.1 })
    expect(out.every((v) => Number.isFinite(v))).toBe(true)
    engine.setSource(CV, 'voltage', { volts: 0 })
    const after = render(engine, 0.25)
    expect(after.every((v) => Number.isFinite(v))).toBe(true)
    expect(span(after)).toBeGreaterThan(0.5)
  })

  it('stays inside +/-5 V with no NaN at both ends of the pitch range', async () => {
    for (const sampleRate of [44100, 48000]) {
      for (const [tune, volts] of [
        [TUNE_SPAN, 10],
        [0, -10],
      ]) {
        for (const reg of [FULL_ORGAN, SINE, 15]) {
          const { out, lights } = await booker({ reg, vol: 1, tune, cv: ['voltage', { volts }], sampleRate })
          const label = JSON.stringify({ sampleRate, tune, volts, reg })
          expect(
            out.every((v) => Number.isFinite(v) && v >= -5 && v <= 5),
            label,
          ).toBe(true)
          expect(
            lights.every((l) => l[0] >= 0 && l[0] <= 1),
            label,
          ).toBe(true)
        }
      }
    }
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-crackle'))('mod2-crackle behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-crackle')
  const [DENSITY, GAIN, LENGTH, TRIG] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const OUTPUT = 0
  // CrackleCore's constants (CrackleCore.h), in 32-bit floats.
  const REF_FS = 16384
  const GAIN_SPAN = f((255 * 1023) / 32768)
  const CLIP = f(127 / 128)
  const MAX_LEN = f(255 / REF_FS)
  const SEED = 0x1a2b3c4d
  // The largest analog sample: the clip, at 5 V full scale.
  const PEAK = f(CLIP * 5)

  // Set up a module and run it for `seconds`. `button` lists the blocks in
  // which the button is down, as [first, last] block pairs.
  async function crackle({
    density = 0.5,
    gain = 0.7,
    length = 0.35,
    mode = 0,
    trig = null,
    accent = null,
    cv = null,
    button = [],
    bpm = 120,
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setBpm(bpm)
    engine.setControl(DENSITY, density)
    engine.setControl(GAIN, gain)
    engine.setControl(LENGTH, length)
    engine.setSetting(0, mode)
    if (trig) engine.setSource(IN1, trig[0], trig[1])
    if (accent) engine.setSource(IN2, accent[0], accent[1])
    if (cv) engine.setSource(CV, cv[0], cv[1])
    const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
    const out = new Float32Array(blocks * BLOCK)
    const ins = engine.inputs.map(() => new Float32Array(blocks * BLOCK))
    const lights = []
    const modes = []
    for (let b = 0; b < blocks; b++) {
      const down = button.some(([first, last]) => b >= first && b <= last)
      engine.wm.wm_set_control(TRIG, down ? 1 : 0)
      out.set(engine.process()[OUTPUT].buf, b * BLOCK)
      engine.inputs.forEach(({ buf }, j) => ins[j].set(buf, b * BLOCK))
      lights.push(engine.lights())
      modes.push(engine.settings()[0])
    }
    return { engine, out, ins, lights, modes }
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod2-crackle.cpp) with CrackleCore (CrackleCore.h) and its xorshift32
  // (sc_dsp.h), in 32-bit floats. `button` is the same list of blocks as in
  // crackle(). It returns the output volts, the light and the mode per sample.
  function rackReference({ density, gain, length, mode, button = [], ins, sampleRate }) {
    const dt = f(1 / sampleRate)
    const trigger = rackSchmitt()
    let rng = SEED
    const rand32 = () => {
      rng = (rng ^ (rng << 13)) >>> 0
      rng = (rng ^ (rng >>> 17)) >>> 0
      rng = (rng ^ (rng << 5)) >>> 0
      return rng
    }
    const rand01 = () => f((rand32() >>> 8) * f(1 / 16777216))
    let [remaining, busy, noiseHold, noiseAccum] = [0, false, 0, 0]
    let lenSec = 0
    const startCrackle = () => {
      let dur = f(MAX_LEN + 1)
      for (let i = 0; i < 4; i++) {
        const c = f(f(rand01() * lenSec) + f(1 / REF_FS))
        if (c < dur) dur = c
      }
      remaining = dur
      busy = true
      noiseAccum = 0
    }
    let [btnHeld, btnPrev, longFired, light] = [0, false, false, 0]
    const out = new Float64Array(ins[0].length)
    const light01 = new Float64Array(out.length)
    const modes = new Int8Array(out.length)
    for (let s = 0; s < out.length; s++) {
      const b = Math.floor(s / BLOCK)
      const btn = button.some(([first, last]) => b >= first && b <= last)
      const digital = mode > 0.5
      const d = rackClamp(f(density + f(ins[CV][s] * f(0.2))), 0, 1)
      const rate = f(2 + f(f(1 - scClamp(d, 0, 1)) * 255))
      const lambda = f(256 / rate)
      const g0 = scClamp(f(gain), 0, 1)
      lenSec = f(scClamp(f(length), 0, 1) * MAX_LEN)
      const accent = ins[IN2][s] > 1

      let buttonTrig = false
      if (btn) {
        btnHeld = f(btnHeld + dt)
        if (!longFired && btnHeld >= f(0.4)) {
          buttonTrig = true
          longFired = true
        }
      } else {
        if (btnPrev && !longFired) mode = digital ? 0 : 1
        btnHeld = 0
        longFired = false
      }
      btnPrev = btn

      if (trigger(ins[IN1][s]) || buttonTrig) startCrackle()

      // CrackleCore::process.
      if (!busy && rand01() < f(lambda * dt)) startCrackle()
      let audio = 0
      let env = 0
      if (busy) {
        if (digital) audio = 1
        else {
          noiseAccum = f(noiseAccum - dt)
          if (noiseAccum <= 0) {
            const g = accent ? 1 : g0
            let a = f(f(f(rand01() * rand01()) * GAIN_SPAN) * g)
            if (a > CLIP) a = CLIP
            noiseHold = (rand32() & 0x80000000) !== 0 ? -a : a
            noiseAccum = f(noiseAccum + f(1 / REF_FS))
            if (noiseAccum < 0) noiseAccum = 0
          }
          audio = noiseHold
        }
        env = 1
        remaining = f(remaining - dt)
        if (remaining <= 0) {
          remaining = 0
          busy = false
        }
      }
      out[s] = digital ? f(audio * 10) : f(audio * 5)
      // Rack's setBrightnessSmooth(env, dt, 25).
      light = env < light ? f(light + f(f(f(env - light) * 25) * dt)) : env
      light01[s] = light
      modes[s] = mode
    }
    return { out, light: light01, modes }
  }

  // Sample indices where a digital pop starts.
  const pops = (out) => risingEdges(out, 5)

  // Width in samples of each digital pop.
  function popWidths(out) {
    const widths = []
    let run = 0
    for (const v of out) {
      if (v === 10) run++
      else if (run > 0) {
        widths.push(run)
        run = 0
      }
    }
    return widths
  }

  it('describes one -5..10 V audio output, a trigger input, an accent gate, a CV input and an output setting', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['OUT', 'audio', [-5, 10]]])
    expect(desc.inputs.map((j) => [j.index, j.short, j.kind])).toEqual([
      [IN1, 'IN1', 'trigger'],
      [IN2, 'IN2', 'gate'],
      [CV, 'CV', 'cv'],
    ])
    // Crackle runs on its own, so no input needs a default source.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['off', 'off', 'off'])
    expect(desc.controls.map((c) => [c.index, c.type, c.default])).toEqual([
      [DENSITY, 'knob', 0.5],
      [GAIN, 'knob', 0.7],
      [LENGTH, 'knob', 0.35],
      [TRIG, 'button', undefined],
    ])
    expect(desc.settings).toEqual([
      { index: 0, name: 'Output', default: 0, choices: ['Analog crackles', 'Digital pops'] },
    ])
    expect(desc.credit.license).toBe('Apache License 2.0')
  })

  it('matches a JS copy of the Rack module sample for sample, and its light within 1e-6, at 48000 and 44100 Hz', async () => {
    const cases = [
      {},
      { mode: 1 },
      { density: 1, gain: 1, length: 1 },
      { density: 1, gain: 0.05, length: 0 },
      { density: 0, gain: 0.3, length: 0.8, trig: ['clock'], bpm: 300 },
      { density: 0.8, mode: 1, length: 0.6, trig: ['clock'], bpm: 600 },
      // An LFO on CV sweeps the density, and a square LFO on IN2 switches
      // the accent on and off.
      {
        density: 0.4,
        gain: 0.2,
        cv: ['lfo', { rate: 0.7, level: 4 }],
        accent: ['lfo', { rate: 1.3, level: 3, shape: 1 }],
      },
      // A short press swaps to digital; a press held for 0.5 s pops and
      // leaves the mode alone; a second short press swaps back.
      {
        density: 0.2,
        button: [
          [10, 10],
          [100, 300],
          [500, 501],
        ],
      },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const knobs = { density: 0.5, gain: 0.7, length: 0.35, mode: 0, ...c }
        const r = await crackle({ ...knobs, sampleRate, seconds: 3 })
        const ref = rackReference({ ...knobs, ins: r.ins, sampleRate })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        expect(worstDiff(r.out, ref.out), label).toBe(0)
        expect(worstLightDiff(r.lights, ref.light), label).toBeLessThan(1e-6)
        expect(r.modes, label).toEqual(r.modes.map((_, b) => ref.modes[(b + 1) * BLOCK - 1]))
        expect(span(r.out), label).toBeGreaterThan(0.1)
      }
    }
  })

  it('pops about 1 time per second at Density 0, 2 at the default and 128 at Density 1', async () => {
    const rate = async (density, seconds) => pops((await crackle({ density, mode: 1, seconds })).out).length / seconds
    // Mean arrival rate 256 / (2 + (1 - density) * 255) per second. Each pop
    // blocks new arrivals while it sounds, so the top rate falls a little.
    expect(await rate(0, 30)).toBeGreaterThan(0.6)
    expect(await rate(0, 30)).toBeLessThan(1.5)
    expect(await rate(0.5, 20)).toBeGreaterThan(1.4)
    expect(await rate(0.5, 20)).toBeLessThan(2.6)
    expect(await rate(1, 4)).toBeGreaterThan(100)
    expect(await rate(1, 4)).toBeLessThan(140)
  })

  it('treats Gain as volume and variance: low Gain never clips, Gain 1 clips most samples, Gain 0 is silent', async () => {
    const sounding = async (gain) => {
      const { out } = await crackle({ density: 1, gain, seconds: 2 })
      return out.filter((v) => v !== 0)
    }
    const low = await sounding(0.1)
    expect(low.length).toBeGreaterThan(1000)
    // At Gain 0.1 the largest draw is 0.1 * GAIN_SPAN of full scale.
    expect(Math.max(...low.map(Math.abs))).toBeLessThanOrEqual(f(f(0.1 * GAIN_SPAN) * 5) + 1e-6)
    expect(low.some((v) => Math.abs(v) === PEAK)).toBe(false)
    const high = await sounding(1)
    // P(u1 * u2 * GAIN_SPAN > CLIP) is about 0.62.
    const clipped = high.filter((v) => Math.abs(v) === PEAK).length / high.length
    expect(clipped).toBeGreaterThan(0.5)
    expect(clipped).toBeLessThan(0.75)
    // Both signs: the core centres each burst on zero.
    expect(high.some((v) => v > 0) && high.some((v) => v < 0)).toBe(true)
    // Gain 0 makes no sound, but the crackles still arrive: the light shows them.
    const zero = await crackle({ density: 1, gain: 0, seconds: 1 })
    expect(zero.out.every((v) => v === 0)).toBe(true)
    expect(Math.max(...zero.lights.map((l) => l[0]))).toBeGreaterThan(0.5)
  })

  it('ignores Gain in digital mode: 0 V or 10 V only, the same pops at every Gain', async () => {
    const a = (await crackle({ mode: 1, gain: 0, density: 0.9, seconds: 2 })).out
    const b = (await crackle({ mode: 1, gain: 1, density: 0.9, seconds: 2 })).out
    expect(a.every((v) => v === 0 || v === 10)).toBe(true)
    // Density 0.9 is about 9 pops a second.
    expect(pops(a).length).toBeGreaterThan(10)
    expect(worstDiff(a, b)).toBe(0)
  })

  it('sets the longest pop with Length: 1/16384 s at Length 0, up to 15.6 ms at Length 1', async () => {
    for (const sampleRate of [48000, 44100]) {
      // Density 0.8 is about 5 pops a second. A higher density can start a
      // pop on the sample after one ends, and the two then read as one.
      const widths = async (length) =>
        popWidths((await crackle({ density: 0.8, length, mode: 1, seconds: 20, sampleRate })).out)
      const shortest = await widths(0)
      // 1/16384 s is 2.9 samples at 48000 Hz and 2.7 at 44100 Hz.
      expect(Math.max(...shortest), `${sampleRate} Hz`).toBeLessThanOrEqual(Math.ceil(sampleRate / REF_FS))
      const longest = await widths(1)
      const limit = Math.ceil((MAX_LEN + 1 / REF_FS) * sampleRate)
      expect(Math.max(...longest), `${sampleRate} Hz`).toBeLessThanOrEqual(limit)
      // The shortest of four draws: most pops are short, a few are long.
      expect(Math.max(...longest), `${sampleRate} Hz`).toBeGreaterThan(0.5 * limit)
      expect(mean(longest), `${sampleRate} Hz`).toBeLessThan(0.35 * limit)
    }
  })

  it('swaps the output mode on a short press of the button, and the setting does the same', async () => {
    const { engine, modes } = await crackle({ button: [[2, 2]], seconds: 0.05 })
    // The press is down in block 2 and the swap comes with the release.
    expect(modes.slice(0, 4)).toEqual([0, 0, 0, 1])
    expect(render(engine, 2).every((v) => v === 0 || v === 10)).toBe(true)
    pressButton(engine, TRIG)
    engine.process()
    engine.process()
    expect(engine.settings()[0]).toBe(0)
    engine.setSetting(0, 1)
    expect(engine.settings()[0]).toBe(1)
    engine.setSetting(0, 0)
    expect(engine.settings()[0]).toBe(0)
  })

  it('ignores wm_set_control on the mode index, which has no panel control', async () => {
    const { wm, engine } = await load(desc)
    engine.process()
    wm.wm_set_control(4, 1)
    engine.process()
    expect(engine.settings()[0]).toBe(0)
  })

  it('pops once on a press held 0.4 s, and does not swap the mode', async () => {
    // Digital mode at Density 0 makes the pop easy to find.
    const plain = await crackle({ density: 0, mode: 1, seconds: 3 })
    const block = BLOCK / SR
    // Held until one block short of 0.4 s: no pop while it is down, and a
    // swap to analog on release.
    const last = Math.floor(0.4 / block) - 1
    const shortHold = await crackle({ density: 0, mode: 1, seconds: 0.5, button: [[0, last]] })
    const released = (last + 1) * BLOCK
    expect(worstDiff(shortHold.out.subarray(0, released), plain.out.subarray(0, released))).toBe(0)
    expect(shortHold.modes.at(-1)).toBe(0)
    // Held 2 s: one pop at 0.4 s, and the mode stays digital.
    const held = await crackle({ density: 0, mode: 1, seconds: 3, button: [[0, Math.ceil(2 / block)]] })
    const first = held.out.findIndex((v, i) => v !== plain.out[i])
    expect(Math.abs(first - 0.4 * SR)).toBeLessThanOrEqual(2)
    expect(held.out[first]).toBe(10)
    expect(held.modes.every((m) => m === 1)).toBe(true)
  })

  it('pops at 1 V on IN1, not at 0.9 V, and needs the input to fall to 0.1 V before the next pop', async () => {
    const { engine } = await crackle({ density: 0, mode: 1, trig: ['voltage', { volts: 0 }], seconds: 0.01 })
    const popsAtStart = (volts) => {
      engine.setSource(IN1, 'voltage', { volts })
      return render(engine, 0.01)[0] === 10
    }
    expect(popsAtStart(0.9)).toBe(false)
    expect(popsAtStart(1)).toBe(true)
    expect(popsAtStart(0.5)).toBe(false)
    expect(popsAtStart(1)).toBe(false)
    expect(popsAtStart(0.1)).toBe(false)
    expect(popsAtStart(1)).toBe(true)
  })

  it('plays every crackle at full Gain while IN2 is above 1 V', async () => {
    const full = (await crackle({ density: 1, gain: 1, seconds: 1 })).out
    const accented = (await crackle({ density: 1, gain: 0.1, accent: ['voltage', { volts: 5 }], seconds: 1 })).out
    expect(worstDiff(accented, full)).toBe(0)
    // 1 V is not above 1 V.
    const low = (await crackle({ density: 1, gain: 0.1, seconds: 1 })).out
    const atOne = (await crackle({ density: 1, gain: 0.1, accent: ['voltage', { volts: 1 }], seconds: 1 })).out
    expect(worstDiff(atOne, low)).toBe(0)
    expect(worstDiff(low, full)).toBeGreaterThan(1)
  })

  it('adds the CV to Density, 5 V for the whole range, and takes a NaN on CV as the top, as Rack clamp() does', async () => {
    const top = (await crackle({ density: 1, seconds: 1 })).out
    const bottom = (await crackle({ density: 0, seconds: 1 })).out
    expect(worstDiff((await crackle({ density: 0, cv: ['voltage', { volts: 5 }], seconds: 1 })).out, top)).toBe(0)
    expect(worstDiff((await crackle({ density: 1, cv: ['voltage', { volts: -5 }], seconds: 1 })).out, bottom)).toBe(0)
    const r = await crackle({ density: 0, cv: ['voltage', { volts: NaN }], seconds: 1 })
    expect(worstDiff(r.out, top)).toBe(0)
    r.engine.setSource(CV, 'voltage', { volts: 0 })
    const after = render(r.engine, 1)
    expect(after.every((v) => Number.isFinite(v))).toBe(true)
  })

  it('lights the LED on each crackle and fades it out with lambda 25', async () => {
    const { engine } = await crackle({ density: 0, mode: 1, trig: ['trigger'], length: 0, seconds: 0.01 })
    engine.fire(IN1)
    engine.process()
    // A 3-sample pop at the start of the block, then 125 samples of fade.
    const start = engine.lights()[0]
    expect(start).toBeGreaterThan(0.9)
    engine.process()
    const next = engine.lights()[0]
    expect(next / start).toBeCloseTo(Math.pow(1 - 25 / SR, BLOCK), 4)
  })

  it('restarts the same crackles after wm_reset, and goes back to analog', async () => {
    const fresh = (await crackle({ density: 0.9, seconds: 1 })).out
    const { engine } = await crackle({ density: 0.9, mode: 1, seconds: 0.7 })
    engine.wm.wm_reset()
    expect(engine.settings()[0]).toBe(0)
    expect(engine.lights()[0]).toBe(0)
    expect(worstDiff(render(engine, 1), fresh)).toBe(0)
  })

  it('takes a NaN on each knob as that knob at its default', async () => {
    // Start each knob away from its default, so the NaN visibly moves it.
    const away = { density: 0.9, gain: 0.2, length: 0.9 }
    const defaults = { density: 0.5, gain: 0.7, length: 0.35 }
    const moved = (await crackle({ ...away, seconds: 1 })).out
    for (const [knob, index] of [
      ['density', DENSITY],
      ['gain', GAIN],
      ['length', LENGTH],
    ]) {
      const { engine } = await load(desc)
      engine.setControl(DENSITY, away.density)
      engine.setControl(GAIN, away.gain)
      engine.setControl(LENGTH, away.length)
      engine.wm.wm_set_control(index, NaN)
      const out = render(engine, 1)
      const expected = (await crackle({ ...away, [knob]: defaults[knob], seconds: 1 })).out
      expect(worstDiff(out, expected), knob).toBe(0)
      expect(worstDiff(out, moved), knob).toBeGreaterThan(0.1)
    }
  })

  it('stays inside -5..10 V with no NaN at every knob extreme, mode and CV extreme', async () => {
    for (const density of [0, 1]) {
      for (const gain of [0, 1]) {
        for (const length of [0, 1]) {
          for (const mode of [0, 1]) {
            for (const volts of [-10, 10]) {
              const knobs = { density, gain, length, mode, volts }
              const { out } = await crackle({
                ...knobs,
                cv: ['voltage', { volts }],
                trig: ['clock'],
                bpm: 600,
                seconds: 0.5,
              })
              expect(
                out.every((v) => Number.isFinite(v) && v >= -5 && v <= 10),
                JSON.stringify(knobs),
              ).toBe(true)
            }
          }
        }
      }
    }
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-droplets'))('mod2-droplets behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-droplets')
  const [CHORD, RANGE, ROOT, OCT_BUTTON] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const TRANSPOSE = 0

  // sc::DropletsCore's constants (DropletsCore.h), in 32-bit floats.
  const REF_FS = 16384
  const ATTACK_RATE = f(1 / f(31 / REF_FS))
  const RELEASE_SEC = [16, 32, 64, 128, 255].map((n) => f((127 * n) / REF_FS))
  const C0_HZ = f(32.7)
  const MAX_OCT = f(f(1535 * 5) / 1023)
  const CORE_SEED = 0x5eed1e77
  const LONG_PRESS = f(0.5)

  // kDropletChords: rows 0-11 full range, rows 12-23 the same chords
  // shortened, copied from DropletsCore.h.
  const CHORDS = [
    [0, 0, 0, 4, 7, 12, 16, 19, 24, 28, 31, 36, 40, 43, 48],
    [0, 0, 0, 3, 7, 12, 15, 19, 24, 27, 31, 36, 39, 43, 48],
    [0, 0, 0, 4, 7, 11, 12, 16, 19, 23, 24, 28, 31, 35, 36],
    [0, 0, 0, 3, 7, 10, 12, 15, 19, 22, 24, 27, 31, 34, 36],
    [0, 0, 0, 4, 7, 10, 12, 3, 19, 22, 24, 3, 31, 34, 36],
    [0, 0, 0, 3, 6, 9, 12, 3, 18, 21, 24, 3, 30, 9, 36],
    [0, 0, 0, 4, 8, 12, 4, 20, 24, 4, 32, 36, 4, 32, 48],
    [0, 2, 4, 7, 9, 12, 14, 16, 19, 21, 24, 26, 28, 31, 33],
    [0, 0, 0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24],
    [0, 0, 0, 3, 5, 6, 7, 10, 12, 15, 17, 18, 19, 22, 24],
    [0, 0, 7, 12, 19, 24, 31, 36, 43, 48, 12, 19, 24, 31, 36],
    [0, 0, 0, 12, 24, 36, 48, 12, 24, 36, 48, 12, 24, 36, 48],
    [0, 0, 0, 4, 7, 12, 16, 19, 24, 4, 7, 12, 16, 19, 24],
    [0, 0, 0, 3, 7, 12, 15, 19, 24, 3, 7, 12, 15, 19, 24],
    [0, 0, 0, 4, 7, 11, 12, 4, 7, 11, 12, 16, 19, 23, 24],
    [0, 0, 0, 3, 7, 10, 12, 3, 7, 10, 12, 15, 19, 22, 24],
    [0, 0, 0, 4, 7, 10, 12, 4, 7, 10, 12, 3, 19, 22, 24],
    [0, 0, 0, 3, 6, 9, 12, 3, 6, 9, 12, 3, 18, 21, 24],
    [0, 0, 0, 4, 8, 12, 4, 20, 24, 4, 8, 12, 4, 20, 24],
    [0, 2, 4, 7, 9, 0, 2, 4, 7, 9, 12, 14, 16, 19, 21],
    [0, 0, 0, 2, 4, 6, 8, 10, 12, 2, 4, 6, 8, 10, 12],
    [0, 0, 0, 3, 5, 6, 7, 10, 12, 3, 5, 6, 7, 10, 12],
    [0, 0, 0, 7, 12, 19, 24, 31, 36, 7, 12, 19, 24, 31, 36],
    [0, 0, 0, 12, 24, 12, 24, 12, 24, 12, 24, 12, 24, 12, 24],
  ]

  // Set the knobs (Chord and Range as steps, Root 0..1) and the transpose,
  // then run. `hold` is [start, end) in seconds while the button is down.
  // Returns the audio, the jacks as the sources filled them, the lights after
  // each block, and the button state per sample as the wasm saw it.
  async function droplets({
    chord = 0,
    range = 0,
    root = 0,
    transpose = 0,
    trig = ['clock'],
    accent = null,
    cv = null,
    hold = null,
    bpm = 120,
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setBpm(bpm)
    engine.setControl(CHORD, chord)
    engine.setControl(RANGE, range)
    engine.setControl(ROOT, root)
    engine.setSetting(TRANSPOSE, transpose)
    if (trig) engine.setSource(IN1, trig[0], trig[1])
    if (accent) engine.setSource(IN2, accent[0], accent[1])
    if (cv) engine.setSource(CV, cv[0], cv[1])
    const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
    const out = new Float32Array(blocks * BLOCK)
    const ins = engine.inputs.map(() => new Float32Array(blocks * BLOCK))
    const btn = new Uint8Array(blocks * BLOCK)
    const lights = []
    let down = false
    for (let b = 0; b < blocks; b++) {
      const t = (b * BLOCK) / sampleRate
      const want = hold !== null && t >= hold[0] && t < hold[1]
      if (want !== down) engine.setControl(OCT_BUTTON, want ? 1 : 0)
      down = want
      btn.fill(down ? 1 : 0, b * BLOCK, (b + 1) * BLOCK)
      out.set(engine.process()[0].buf, b * BLOCK)
      engine.inputs.forEach(({ buf }, j) => ins[j].set(buf, b * BLOCK))
      lights.push(engine.lights())
    }
    return { engine, out, ins, btn, lights }
  }

  // A plain JS copy of the Rack module's process(), strike() and onReset()
  // state (rack-plugins/src/mod2-droplets.cpp) with DropletsCore's
  // setParams, strike and process, in 32-bit floats. Chord and Range come in
  // as steps; the glue sends the core the middle of each step. It returns
  // the audio volts, the LED per sample and the transpose at the end.
  function rackReference({ chord = 0, range = 0, root = 0, transpose = 0, ins, btn = null, sampleRate }) {
    const dt = f(1 / sampleRate)
    const maxHz = f(sampleRate * 0.5)
    const chordPot = f(f(chord + 0.5) / 12)
    const rangePot = f(f(range + 0.5) / 10)
    const rootKnob = f(root)
    const trigger = rackSchmitt()
    const rng = xorshift32(CORE_SEED)
    const drops = Array.from({ length: 4 }, () => ({
      active: false,
      phase: 0,
      freq: 0,
      attack: 0,
      rel: 0,
      rate: 1,
      level: 1,
    }))
    let [next, lastPitch, oct, held, fired, light] = [0, 255, transpose, 0, false, 0]
    let [rootHz, chordIdx, releaseIdx] = [C0_HZ, 0, 0]

    const strike = (accent) => {
      const level = accent > 1 ? 0.5 : 1
      const table = CHORDS[chordIdx]
      let ratio = 1
      let pitch = lastPitch
      for (let attempt = 0; attempt < 16; attempt++) {
        for (let guard = 0; guard < 32; guard++) {
          pitch = table[rng() % 15]
          if (pitch !== lastPitch) break
        }
        const r = f(2 ** f(pitch * f(1 / 12)))
        if (f(rootHz * r) < maxHz) {
          ratio = r
          break
        }
      }
      lastPitch = pitch
      Object.assign(drops[next], {
        active: true,
        phase: 0,
        freq: f(rootHz * ratio),
        attack: 0,
        rel: 0,
        rate: f(1 / RELEASE_SEC[releaseIdx]),
        level,
      })
      next = (next + 1) % 4
    }

    const out = new Float64Array(ins[0].length)
    const led = new Float64Array(out.length)
    for (let s = 0; s < out.length; s++) {
      if (btn && btn[s]) {
        held = f(held + dt)
        if (!fired && held >= LONG_PRESS) {
          strike(ins[IN2][s])
          fired = true
        }
      } else {
        if (held > 0 && !fired) oct = (oct + 1) & 3
        held = 0
        fired = false
      }

      const octaves = f(f(f(rootKnob * 5) + ins[CV][s]) + oct)
      rootHz = f(C0_HZ * f(2 ** scClamp(rackClamp(octaves, 0, MAX_OCT), 0, MAX_OCT)))
      let sel = Math.min(9, Math.trunc(f(rangePot * 10)))
      let c = Math.min(11, Math.trunc(f(chordPot * 12)))
      if (sel > 4) {
        sel -= 5
        c += 12
      }
      releaseIdx = sel
      chordIdx = c

      if (trigger(ins[IN1][s])) strike(ins[IN2][s])

      let sum = 0
      let peak = 0
      for (const d of drops) {
        if (!d.active) continue
        let env = d.attack < 1 ? d.attack : f(1 - d.rel)
        if (env < 0) env = 0
        env = f(env * d.level)
        sum = f(sum + f(f(Math.sin(d.phase)) * env))
        if (env > peak) peak = env
        d.phase = f(d.phase + f(f(TWO_PI * d.freq) * dt))
        if (d.phase >= TWO_PI) d.phase = f(d.phase - f(TWO_PI * Math.floor(f(d.phase * f(1 / TWO_PI)))))
        if (d.attack < 1) {
          d.attack = f(d.attack + f(dt * ATTACK_RATE))
          if (d.attack > 1) d.attack = 1
        } else {
          d.rel = f(d.rel + f(dt * d.rate))
          if (d.rel >= 1) d.active = false
        }
      }
      out[s] = f(f(sum * 0.25) * 5)
      const glow = f(f(0.1) * oct)
      light = smoothLight(light, peak < glow ? glow : peak, dt)
      led[s] = light
    }
    return { out, light: led, oct }
  }

  const peak = (xs) => xs.reduce((m, v) => Math.max(m, Math.abs(v)), 0)

  // One droplet from the manual trigger, after one low block (the trigger
  // starts uninitialized, as in Rack).
  async function oneDroplet(opts = {}, seconds = 1) {
    const { engine } = await droplets({ ...opts, trig: ['trigger'], seconds: 0.01 })
    engine.fire(IN1)
    return render(engine, seconds)
  }

  it('describes 12 chords, 10 ranges, a transpose setting, a clocked trigger, an accent gate and a 1 V/oct CV', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['OUT', 'audio', [-5, 5]]])
    expect(desc.inputs.map((j) => [j.index, j.short, j.kind])).toEqual([
      [IN1, 'IN1', 'trigger'],
      [IN2, 'IN2', 'gate'],
      [CV, 'CV', 'voct'],
    ])
    expect(desc.inputs.map(initialSourceKind)).toEqual(['clock', 'off', 'off'])
    expect(desc.settings.map((s) => [s.index, s.default, s.choices.length])).toEqual([[TRANSPOSE, 0, 4]])
    expect(desc.controls[OCT_BUTTON].type).toBe('button')
    // The step names are the Rack tooltips: sc::dropletsChordName, and the
    // width and release that DropletsRangeQuantity prints.
    const chord = desc.controls[CHORD]
    expect([chord.min, chord.max, chord.default, chord.snap]).toEqual([0, 11, 0, true])
    expect(chord.choices[0]).toBe('Maj')
    expect(chord.choices[11]).toBe('Oct')
    const range = desc.controls[RANGE]
    expect([range.min, range.max, range.default, range.snap]).toEqual([0, 9, 0, true])
    const names = ['wide', 'narrow'].flatMap((w) => RELEASE_SEC.map((s) => `${w}, ${s.toFixed(2)} s`))
    expect(range.choices).toEqual(names)
    expect(controlText(range, 7)).toBe('narrow, 0.50 s')
    expect(controlText(desc.controls[ROOT], 0.4)).toBe('2.00 oct above C0')
  })

  it('stays silent and dark with every source off', async () => {
    const { out, lights } = await droplets({ trig: null })
    expect(out.every((v) => v === 0)).toBe(true)
    expect(lights.every((l) => l[0] === 0)).toBe(true)
  })

  it('matches a JS copy of the Rack module within 1 mV, and its LED within 0.001, at 48000 and 44100 Hz', async () => {
    const cases = [
      {},
      // 300 BPM with a two-second ring: more than four droplets overlap, so
      // the fifth steals the oldest. A square LFO on IN2 accents some.
      { chord: 7, range: 4, root: 0.5, bpm: 300, accent: ['lfo', { rate: 0.7, level: 5, shape: 3 }] },
      // Narrow voicings, with a sine LFO on CV.
      { chord: 4, range: 7, root: 0.3, cv: ['lfo', { rate: 0.4, level: 1 }] },
      // The top of the root range: the draw rejects notes above Nyquist.
      { chord: 11, range: 2, root: 1, transpose: 3, bpm: 240 },
      // CV past the ceiling, and below 0 V.
      { chord: 10, range: 9, root: 1, cv: ['voltage', { volts: 4 }] },
      { chord: 9, range: 5, cv: ['voltage', { volts: -2 }] },
      // A click that steps the transpose under the clock, then a hold that
      // drops one droplet with no clock.
      { chord: 2, range: 3, root: 0.4, hold: [0.6, 0.62] },
      { chord: 2, range: 3, root: 0.4, trig: null, hold: [0.2, 1.1], transpose: 1 },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const r = await droplets({ ...c, sampleRate, seconds: 2 })
        const ref = rackReference({ ...c, ins: r.ins, btn: r.btn, sampleRate })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        expect(worstDiff(r.out, ref.out), label).toBeLessThan(1e-3)
        expect(worstLightDiff(r.lights, ref.light), label).toBeLessThan(1e-3)
        expect(r.engine.settings()[TRANSPOSE], label).toBe(ref.oct)
        expect(span(r.out), label).toBeGreaterThan(0.5)
      }
    }
  })

  it('changes the sound with Chord and with Range, and rings for the release that Range names', async () => {
    const base = await droplets({ seconds: 2 })
    for (const c of [{ chord: 5 }, { range: 6 }]) {
      const { out } = await droplets({ ...c, seconds: 2 })
      expect(worstDiff(out, base.out), JSON.stringify(c)).toBeGreaterThan(0.5)
    }
    // A droplet lasts the fade-in plus the release, in either half of Range.
    for (const range of [0, 3, 4, 5, 9]) {
      const out = await oneDroplet({ range, root: 0.5 }, 2.5)
      const seconds = (lastSound(out) + 1) / SR
      const expected = 31 / REF_FS + RELEASE_SEC[range % 5]
      expect(Math.abs(seconds - expected), `range ${range}`).toBeLessThan(0.005)
    }
  })

  it('doubles the pitch for each octave of ROOT, of CV and of the transpose', async () => {
    // Each run draws the same first note from the same seed, so the pitch
    // ratio is the root's ratio.
    const pitch = async (opts) => risingZeroCrossings((await oneDroplet({ range: 4, ...opts })).subarray(0, SR))
    const base = await pitch({ root: 0.2 })
    expect(base).toBeGreaterThan(30)
    expect((await pitch({ root: 0.4 })) / base).toBeCloseTo(2, 1)
    expect((await pitch({ root: 0.2, cv: ['voltage', { volts: 1 }] })) / base).toBeCloseTo(2, 1)
    expect((await pitch({ root: 0.2, transpose: 1 })) / base).toBeCloseTo(2, 1)
  })

  it('steps the transpose on each click, wrapping after +3, and glows 0.1 per octave', async () => {
    const { engine } = await load(desc)
    engine.process()
    expect([engine.settings()[TRANSPOSE], engine.lights()[0]]).toEqual([0, 0])
    for (const want of [1, 2, 3, 0]) {
      pressButton(engine, OCT_BUTTON)
      engine.process()
      engine.process()
      // Let the LED settle on the glow after the fall of the last step.
      render(engine, 0.5)
      expect(engine.settings()[TRANSPOSE]).toBe(want)
      expect(engine.lights()[0]).toBeCloseTo(0.1 * want, 3)
    }
    // A setting sent before the first block holds too, and clamps to 0..3.
    const fresh = (await load(desc)).engine
    fresh.setSetting(TRANSPOSE, 9)
    fresh.process()
    expect(fresh.settings()[TRANSPOSE]).toBe(3)
  })

  it('drops one droplet 0.5 s into a hold, and does not transpose on its release', async () => {
    const r = await droplets({ trig: null, root: 0.4, range: 1, hold: [0.1, 1.5], seconds: 2 })
    const starts = strikeStarts(r.out)
    expect(starts.length).toBe(1)
    const pressedAt = r.btn.indexOf(1)
    // The droplet starts at phase 0 and level 0, so its first sample that is
    // not 0 comes a sample or two after the strike.
    expect(Math.abs((starts[0] - pressedAt) / SR - 0.5)).toBeLessThan(3 / SR)
    expect(r.engine.settings()[TRANSPOSE]).toBe(0)
    // A hold shorter than 0.5 s is a click.
    const click = await droplets({ trig: null, hold: [0.1, 0.4], seconds: 0.6 })
    expect(click.out.every((v) => v === 0)).toBe(true)
    expect(click.engine.settings()[TRANSPOSE]).toBe(1)
  })

  it('fires at 1 V on IN1, not at 0.9 V, and needs the input to fall to 0.1 V before the next droplet', async () => {
    const { engine } = await droplets({ trig: ['voltage', { volts: 0 }], root: 0.5, seconds: 0.01 })
    const dropsAt = (volts) => {
      engine.setSource(IN1, 'voltage', { volts })
      return strikeStarts(render(engine, 0.4)).length
    }
    expect(dropsAt(0.9)).toBe(0)
    expect(dropsAt(1)).toBe(1)
    expect(dropsAt(0.5)).toBe(0)
    expect(dropsAt(1)).toBe(0)
    expect(dropsAt(0.1)).toBe(0)
    expect(dropsAt(1)).toBe(1)
  })

  it('halves a droplet when IN2 is above 1 V at its strike, and reads a NaN there as no accent', async () => {
    const plain = (await droplets({ root: 0.5, seconds: 1.5 })).out
    const accented = (await droplets({ root: 0.5, accent: ['voltage', { volts: 5 }], seconds: 1.5 })).out
    expect(
      worstDiff(
        accented,
        plain.map((v) => f(v * 0.5)),
      ),
    ).toBeLessThan(1e-6)
    expect(peak(plain)).toBeGreaterThan(1)
    const nan = (await droplets({ root: 0.5, accent: ['voltage', { volts: NaN }], seconds: 1.5 })).out
    expect(worstDiff(nan, plain)).toBe(0)
  })

  it('does not fire on a NaN at IN1, and plays on when IN1 is normal again', async () => {
    const r = await droplets({ trig: ['voltage', { volts: NaN }], seconds: 0.5 })
    expect(r.out.every((v) => v === 0)).toBe(true)
    r.engine.setSource(IN1, 'clock')
    const after = render(r.engine, 1.2)
    expect(after.every((v) => Number.isFinite(v))).toBe(true)
    expect(span(after)).toBeGreaterThan(1)
  })

  it('plays the top root for a NaN on CV, with no NaN, and recovers', async () => {
    const r = await droplets({ root: 0.5, cv: ['voltage', { volts: NaN }], seconds: 1.2 })
    expect(r.out.every((v) => Number.isFinite(v))).toBe(true)
    expect(span(r.out)).toBeGreaterThan(1)
    const top = await droplets({ root: 0.5, cv: ['voltage', { volts: 10 }], seconds: 1.2 })
    expect(worstDiff(r.out, top.out)).toBe(0)
    r.engine.setSource(CV, 'voltage', { volts: 0 })
    const after = render(r.engine, 1.2)
    expect(after.every((v) => Number.isFinite(v))).toBe(true)
    expect(span(after)).toBeGreaterThan(1)
  })

  it('resets the droplets, the transpose and the LED, and goes on with the same draw', async () => {
    const r = await droplets({ range: 4, root: 0.5, transpose: 2, seconds: 1 })
    expect(peak(r.out)).toBeGreaterThan(1)
    r.engine.wm.wm_reset()
    r.engine.setSource(IN1, 'off')
    expect(r.engine.settings()[TRANSPOSE]).toBe(0)
    expect(r.engine.lights()[0]).toBe(0)
    expect(render(r.engine, 0.1).every((v) => v === 0)).toBe(true)
    // Rack's onReset() does not reseed the core, so the next droplet is not
    // the first droplet of a new module.
    r.engine.setSource(IN1, 'trigger')
    r.engine.fire(IN1)
    const after = render(r.engine, 1)
    const fresh = await oneDroplet({ range: 4, root: 0.5 })
    expect(peak(after)).toBeGreaterThan(1)
    expect(worstDiff(after, fresh)).toBeGreaterThan(0.1)
  })

  it('plays its default sound after a NaN on each knob', async () => {
    const run = async (index) => {
      const { engine } = await load(desc)
      if (index !== null) engine.wm.wm_set_control(index, NaN)
      engine.setSource(IN1, 'clock')
      return render(engine, 1.2)
    }
    const base = await run(null)
    expect(span(base)).toBeGreaterThan(0.5)
    for (const c of desc.controls.filter((x) => x.type === 'knob')) {
      expect(worstDiff(await run(c.index), base), c.name).toBe(0)
    }
  })

  it('stays inside +/-5 V with no NaN at every knob and transpose extreme', async () => {
    for (const chord of [0, 11]) {
      for (const range of [0, 4, 5, 9]) {
        for (const root of [0, 1]) {
          for (const transpose of [0, 3]) {
            const opts = { chord, range, root, transpose }
            const { out, lights } = await droplets({ ...opts, bpm: 600, seconds: 0.6 })
            const label = JSON.stringify(opts)
            expect(
              out.every((v) => Number.isFinite(v) && v >= -5 && v <= 5),
              label,
            ).toBe(true)
            expect(
              lights.every((l) => l[0] >= 0 && l[0] <= 1),
              label,
            ).toBe(true)
            expect(span(out), label).toBeGreaterThan(0.1)
          }
        }
      }
    }
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-byte'))('mod2-byte behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-byte')
  const [PITCH, LEVEL, BYTE, BUTTON] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const RATE = 0
  const RATE_HZ = [8000, 11025, 16384, 22050]
  const KNOBS = [PITCH, LEVEL, BYTE]

  // The knob value that selects formula k: the middle of its sixteenth.
  const formula = (k) => (k + 0.5) / 16

  // Set the knobs, the base rate and the sources, then run. `button` is a
  // [first, last) range of blocks during which the button is held down.
  async function byte({ knobs = {}, rate = 2, sources = {}, seconds = 1, sampleRate = SR, button = null } = {}) {
    const { engine } = await load(desc, sampleRate)
    for (const [i, v] of Object.entries(knobs)) engine.setControl(Number(i), v)
    engine.setSetting(RATE, rate)
    for (const [i, s] of Object.entries(sources)) engine.setSource(Number(i), s[0], s[1])
    const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
    const out = new Float32Array(blocks * BLOCK)
    const ins = engine.inputs.map(() => new Float32Array(blocks * BLOCK))
    const btn = new Uint8Array(blocks * BLOCK)
    const lights = []
    const settings = []
    for (let b = 0; b < blocks; b++) {
      const held = button !== null && b >= button[0] && b < button[1]
      engine.setControl(BUTTON, held ? 1 : 0)
      if (held) btn.fill(1, b * BLOCK, (b + 1) * BLOCK)
      out.set(engine.process()[0].buf, b * BLOCK)
      engine.inputs.forEach(({ buf }, j) => ins[j].set(buf, b * BLOCK))
      lights.push(engine.lights())
      settings.push(engine.settings()[RATE])
    }
    return { engine, out, ins, btn, lights, settings }
  }

  // ---- A JS copy of sc::byteEval (ByteCore.h) in exact 32-bit integers ----
  //
  // C's uint32_t arithmetic wraps at 2^32. JS bit operators give signed
  // 32-bit results, so each value that feeds +, -, *, /, % or a compare goes
  // through >>> 0 first; Math.imul gives the low 32 bits of a product.
  const mul = (a, b) => Math.imul(a, b) >>> 0
  const add = (a, b) => (a + b) >>> 0
  const shr = (v, n) => (n >= 32 ? 0 : v >>> n) // sc::bbShr
  const div = (a, b) => (b === 0 ? 0 : Math.floor(a / b)) // sc::bbDiv
  // sc::bbWrap32: fmodf is exact, so a double % gives the same float.
  const wrap32 = (v) => {
    if (!Number.isFinite(v)) return 0
    const m = f(v % 4294967296)
    return ((m < 0 ? f(m + 4294967296) : m) >>> 0) | 0
  }

  function byteEval(expr, t) {
    let v = 0
    switch (expr) {
      case 0:
        v = mul(t, 42 & (t >>> 10))
        break
      case 1:
        v = t | (t % 255) | (t % 257)
        break
      case 2:
        v = mul(t, (t >>> 11) & (t >>> 8) & (123 & (t >>> 3)))
        break
      case 3:
        v = mul(t, shr(t, (t >>> 9) | (t >>> 8)) & (63 & (t >>> 4)))
        break
      case 4:
        v = add(mul(((t >>> 6) | t | shr(t, t >>> 16)) >>> 0, 10), (t >>> 11) & 7)
        break
      case 5:
        v = mul((t | (t >>> 9) | (t >>> 7)) >>> 0, t) & ((t >>> 11) | (t >>> 9))
        break
      case 6:
        v = (mul(t, 5) & (t >>> 7)) | (mul(t, 3) & (mul(t, 4) >>> 10))
        break
      case 7:
        v = add(mul(((t >>> 7) | t | (t >>> 6)) >>> 0, 10), mul(4, ((t & (t >>> 13)) | (t >>> 6)) >>> 0))
        break
      case 8:
        v = t & 4096 ? (mul(t, (t ^ (t % 255)) >>> 0) | (t >>> 4)) >>> 1 : (t >>> 3) | (t & 8192 ? (t << 2) >>> 0 : t)
        break
      case 9:
        v = (mul(t, (t >>> 8) | (t >>> 9)) & 46 & (t >>> 8)) ^ ((t & (t >>> 13)) | (t >>> 6))
        break
      case 10:
        v = (mul(t, 5) & (t >>> 7)) | (mul(t, 3) & (t >>> 10))
        break
      case 11: {
        const ft = f(t)
        const x = f(f(f(f(ft / f(1e7)) * ft) * ft) + ft)
        const m = (wrap32(x) % 127) >>> 0
        v = m | (t >>> 4) | (t >>> 5) | add(t % 127, t >>> 16) | t
        break
      }
      case 12:
        v = add(
          (mul(t >>> 1, 15 & (0x234568a0 >>> ((t >>> 8) & 28))) | (shr(t >>> 1, t >>> 11) ^ (t >>> 12))) >>> 0,
          (t >>> 4) & t & 24,
        )
        break
      case 13:
        v = ((t & (t % 255)) - (mul(t, 3) & (t >>> 13) & (t >>> 6))) >>> 0
        break
      case 14: {
        const sh = (7 - (t >>> 15)) >>> 0
        v = (t >>> 4) | (t & div(t >>> 5, (shr(t, sh) & shr((0 - t) >>> 0, sh)) >>> 0))
        break
      }
      case 15:
        v = mul(t, ((t >>> 9) & 10) | (((t >>> 11) & 24) ^ ((t >>> 10) & 15 & (t >>> 15))))
        break
    }
    return v & 255
  }

  // sc::byteStepFromPot.
  const step = (v01, n) => Math.min(n - 1, Math.max(0, Math.trunc(f(scClamp(v01, 0, 1) * n))))

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod2-byte.cpp) with sc::ByteCore (ByteCore.h). `btn` holds the button per
  // sample. It returns the audio volts and the LED per sample.
  function rackReference({ knobs = {}, rate = 2, ins, btn = null, sampleRate }) {
    const k = { [PITCH]: 0.5, [LEVEL]: 0.5, [BYTE]: 0, ...knobs }
    // The page sends a knob as 0..1; the wasm holds it as a float.
    const [pitch, level, sel] = KNOBS.map((i) => f(k[i]))
    const dt = f(1 / sampleRate)
    const trigger = rackSchmitt()
    let [btnHeld, btnPrev, longFired, rateParam] = [0, false, false, rate]
    let [t, count, phase, held, lastExpr] = [0, 1, 0, 0, 0]
    const n = ins[0].length
    const out = new Float32Array(n)
    const light = new Float64Array(n)
    let lightValue = 0
    for (let s = 0; s < n; s++) {
      const pressed = btn !== null && btn[s] === 1
      if (pressed) {
        btnHeld = f(btnHeld + dt)
        if (!longFired && btnHeld >= 0.5) {
          t = 0
          longFired = true
        }
      } else {
        if (btnPrev && !longFired) rateParam = (rateParam + 1) % 4
        btnHeld = 0
        longFired = false
      }
      btnPrev = pressed
      const rateHz = RATE_HZ[rateParam]

      if (trigger(ins[IN1][s])) t = 0

      // setPitch, setLevel, setExpression and setAux.
      const pitchStep = step(pitch, 16) + 1
      const maxCount = pitchStep >= 8 ? 1 : 9 - pitchStep
      const increment = pitchStep >= 8 ? pitchStep - 7 : 1
      const gain = step(level, 32)
      const selector = f(sel + f(ins[CV][s] / 10))
      const expr = Number.isNaN(selector) ? 0 : step(selector, 16)
      if (expr !== lastExpr) {
        t = 0
        lastExpr = expr
      }

      // ByteCore::process and tick.
      phase = f(phase + f(dt * rateHz))
      let steps = Math.trunc(phase)
      phase = f(phase - steps)
      if (steps > 64) steps = 64
      while (steps-- > 0) {
        count = (count - 1) & 255
        if (count !== 0) continue
        count = maxCount
        t = add(t, increment)
        const r = byteEval(expr, t)
        held = scClamp(f(((r - 128) * gain) >> 4) / 128, -1, 1)
        held = f(held)
      }

      out[s] = f(held * 5)
      lightValue = smoothLight(lightValue, Math.abs(held), dt)
      light[s] = lightValue
    }
    return { out, light }
  }

  it('describes three knobs, a button, the base rate setting, a reset trigger, two CV inputs and one audio output', () => {
    expect(desc.controls.map((c) => [c.index, c.type, c.default ?? null])).toEqual([
      [PITCH, 'knob', 0.5],
      [LEVEL, 'knob', 0.5],
      [BYTE, 'knob', 0],
      [BUTTON, 'button', null],
    ])
    expect(desc.settings.map((s) => [s.index, s.default, s.choices.length])).toEqual([[RATE, 2, 4]])
    expect(desc.inputs.map((j) => [j.index, j.short, j.kind])).toEqual([
      [IN1, 'IN1', 'trigger'],
      [IN2, 'IN2', 'cv'],
      [CV, 'CV', 'cv'],
    ])
    expect(desc.inputs.map(initialSourceKind)).toEqual(['off', 'off', 'off'])
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['OUT', 'audio', [-5, 5]]])
    expect(desc.credit.license).toBe('Apache License 2.0')
  })

  it('matches a JS copy of the Rack module sample for sample, and its LED within 1e-6, at 48000 and 44100 Hz', async () => {
    const cases = [
      {},
      { knobs: { [PITCH]: 0 } },
      { knobs: { [PITCH]: 1, [LEVEL]: 1 } },
      { knobs: { [PITCH]: 0.3, [LEVEL]: 0.2, [BYTE]: formula(6) }, rate: 0 },
      { knobs: { [PITCH]: 0.7, [BYTE]: formula(11) }, rate: 1 },
      { knobs: { [PITCH]: 0.9, [BYTE]: formula(14) }, rate: 3 },
      // A clock on IN1 restarts the formula; an LFO on CV scans the table, and
      // each new formula restarts it too. An LFO on IN2 sets x.
      {
        knobs: { [BYTE]: 0.4 },
        sources: {
          [IN1]: ['clock'],
          [IN2]: ['lfo', { rate: 3, level: 5 }],
          [CV]: ['lfo', { rate: 0.7, level: 5, shape: 2 }],
        },
      },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const r = await byte({ ...c, sampleRate, seconds: 1.5 })
        const ref = rackReference({ knobs: c.knobs, rate: c.rate, ins: r.ins, sampleRate })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        expect(worstDiff(r.out, ref.out), label).toBe(0)
        expect(worstLightDiff(r.lights, ref.light), label).toBeLessThan(1e-6)
        expect(span(r.out), label).toBeGreaterThan(1)
      }
    }
  })

  it('matches the JS copy on each of the sixteen formulas, long enough for t to pass 2^18', async () => {
    // Pitch at the top advances t by 9 per tick: about 200000 a second at
    // 22050 Hz. Formula 14 changes its shape once t passes 8 * 32768.
    for (let k = 0; k < 16; k++) {
      const c = { knobs: { [PITCH]: 1, [BYTE]: formula(k) }, rate: 3, seconds: 1.6 }
      const r = await byte(c)
      const ref = rackReference({ ...c, ins: r.ins, sampleRate: SR })
      expect(worstDiff(r.out, ref.out), `formula ${k}`).toBe(0)
      expect(span(r.out), `formula ${k}`).toBeGreaterThan(1)
    }
  })

  it('plays a different signal for each of the sixteen formulas', async () => {
    const outs = []
    for (let k = 0; k < 16; k++) outs.push((await byte({ knobs: { [BYTE]: formula(k) }, seconds: 0.5 })).out)
    for (let a = 0; a < 16; a++) {
      for (let b = a + 1; b < 16; b++) expect(worstDiff(outs[a], outs[b]), `${a} vs ${b}`).toBeGreaterThan(0.5)
    }
  })

  it('evaluates the formula less often below the middle of Pitch, and changes the waveform above it', async () => {
    // Formula 1 (t|t%255|t%257) gives a new value on nearly every tick, so
    // the count of changes follows the evaluation rate.
    const changes = (xs) => xs.reduce((n, v, i) => (i > 0 && v !== xs[i - 1] ? n + 1 : n), 0)
    const run = async (pitch) => (await byte({ knobs: { [PITCH]: pitch, [BYTE]: formula(1) }, seconds: 1 })).out
    // Step 1 (Pitch 0) evaluates every 8th tick of 16384 Hz.
    expect(changes(await run(0))).toBeLessThanOrEqual(16384 / 8 + 1)
    expect(changes(await run(0.5))).toBeGreaterThan(16384 / 2)
    // Above the middle every tick is evaluated, but t takes bigger strides.
    expect(worstDiff(await run(0.5), await run(0.99))).toBeGreaterThan(1)
  })

  it('silences the output with Level at 0, plays at unity in the middle, and drives into the clamp at the top', async () => {
    const run = async (level) => (await byte({ knobs: { [LEVEL]: level, [BYTE]: formula(1) }, seconds: 1 })).out
    expect((await run(0)).every((v) => v === 0)).toBe(true)
    // Unity: (r - 128) / 128 * 5 V for a byte r, so each value is a whole
    // step of 5/128 V, and the top is 127 steps.
    const unity = await run(0.5)
    expect(unity.every((v) => Number.isInteger((v * 128) / 5))).toBe(true)
    expect(Math.max(...unity)).toBeLessThanOrEqual((5 * 127) / 128)
    expect(Math.min(...unity)).toBeGreaterThanOrEqual(-5)
    const drive = await run(1)
    expect(Math.max(...drive)).toBe(5)
    expect(shareAbove(drive, 4.99)).toBeGreaterThan(2 * shareAbove(unity, 4.99))
  })

  it('adds CV to the Byte knob, 10 V for the whole table, and clamps past either end', async () => {
    const knobOnly = (await byte({ knobs: { [BYTE]: formula(8) }, seconds: 0.5 })).out
    const cv = (await byte({ sources: { [CV]: ['voltage', { volts: 5.3125 }] }, seconds: 0.5 })).out
    expect(worstDiff(cv, knobOnly)).toBe(0)
    const top = (await byte({ knobs: { [BYTE]: formula(15) }, seconds: 0.5 })).out
    const over = (await byte({ knobs: { [BYTE]: 0.5 }, sources: { [CV]: ['voltage', { volts: 10 }] }, seconds: 0.5 }))
      .out
    expect(worstDiff(over, top)).toBe(0)
    const bottom = (await byte({ seconds: 0.5 })).out
    const under = (await byte({ knobs: { [BYTE]: 1 }, sources: { [CV]: ['voltage', { volts: -5 }] }, seconds: 0.5 }))
      .out
    // Knob 1 is formula 15, the top of the dial: 1 - 0.5 is formula 8.
    expect(worstDiff(under, knobOnly)).toBe(0)
    const below = (await byte({ knobs: { [BYTE]: 0.2 }, sources: { [CV]: ['voltage', { volts: -5 }] }, seconds: 0.5 }))
      .out
    expect(worstDiff(below, bottom)).toBe(0)
  })

  it('restarts the formula on a rise to 1 V at IN1, not at 0.9 V, and needs a fall to 0.1 V before the next', async () => {
    // Two engines run side by side, and each step sends each its own IN1
    // voltage for 0.3 s. While neither restarts, or both restart at the same
    // sample, the two outputs stay equal.
    const engine = async () => (await byte({ sources: { [IN1]: ['voltage', { volts: 0 }] }, seconds: 0.01 })).engine
    const a = await engine()
    const b = await engine()
    const step = (va, vb) => {
      a.setSource(IN1, 'voltage', { volts: va })
      b.setSource(IN1, 'voltage', { volts: vb })
      return worstDiff(render(a, 0.3), render(b, 0.3))
    }
    expect(step(0.9, 0)).toBe(0)
    expect(step(1, 1)).toBe(0)
    // b stays high; a falls to 0.5 V and rises again, so neither restarts.
    expect(step(0.5, 1)).toBe(0)
    expect(step(1, 1)).toBe(0)
    // a falls to 0.1 V, so its next rise restarts it and b does not.
    expect(step(0.1, 1)).toBe(0)
    expect(step(1, 1)).toBeGreaterThan(1)
  })

  it('sets x from IN2, which none of the sixteen stock formulas read', async () => {
    for (const k of [0, 7, 15]) {
      const plain = (await byte({ knobs: { [BYTE]: formula(k) }, seconds: 0.5 })).out
      const aux = (
        await byte({ knobs: { [BYTE]: formula(k) }, sources: { [IN2]: ['lfo', { rate: 5, level: 5 }] }, seconds: 0.5 })
      ).out
      expect(worstDiff(aux, plain), `formula ${k}`).toBe(0)
    }
  })

  it('cycles the base rate with a tap on the button, and plays each rate', async () => {
    const { engine } = await load(desc)
    engine.process()
    const seen = [engine.settings()[RATE]]
    for (let i = 0; i < 4; i++) {
      pressButton(engine, BUTTON)
      engine.process()
      engine.process()
      seen.push(engine.settings()[RATE])
    }
    expect(seen).toEqual([2, 3, 0, 1, 2])
    // A faster base rate gives more changes in formula 1.
    const changes = (xs) => xs.reduce((n, v, i) => (i > 0 && v !== xs[i - 1] ? n + 1 : n), 0)
    const counts = []
    for (let rate = 0; rate < 4; rate++) {
      const { out } = await byte({ knobs: { [PITCH]: 0.5, [BYTE]: formula(1) }, rate, seconds: 1 })
      counts.push(changes(out))
      expect(changes(out), RATE_HZ[rate]).toBeLessThanOrEqual(RATE_HZ[rate] + 1)
    }
    expect(counts).toEqual([...counts].sort((a, b) => a - b))
  })

  it('restarts the formula when the button is held for 0.5 s, and then keeps the base rate', async () => {
    for (const sampleRate of [48000, 44100]) {
      const blocks = (s) => Math.round((s * sampleRate) / BLOCK)
      // Hold from about 0.5 s to 1.2 s: the restart falls at about 1 s.
      const c = { knobs: { [BYTE]: formula(1) }, button: [blocks(0.5), blocks(1.2)], seconds: 1.6, sampleRate }
      const r = await byte(c)
      const ref = rackReference({ ...c, ins: r.ins, btn: r.btn })
      expect(worstDiff(r.out, ref.out), `${sampleRate} Hz`).toBe(0)
      expect(r.settings.at(-1)).toBe(2)
      // The restart changes the signal from the moment it falls.
      const plain = await byte({ ...c, button: null })
      // It falls 0.5 s after the hold starts, and shows at the next tick of
      // the 16384 Hz base rate. Formula 1 plays t itself for small t, so the
      // signal after a restart is unlike the plain one.
      const first = r.out.findIndex((v, i) => v !== plain.out[i])
      const due = (c.button[0] * BLOCK) / sampleRate + 0.5
      expect(first / sampleRate - due, `${sampleRate} Hz`).toBeGreaterThan(-2 / sampleRate)
      expect(first / sampleRate - due, `${sampleRate} Hz`).toBeLessThan(1 / 16384 + 3 / sampleRate)
      // A short hold changes the base rate, and the JS copy follows it too.
      const tap = { ...c, button: [blocks(0.5), blocks(0.5) + 3] }
      const rt = await byte(tap)
      const reft = rackReference({ ...tap, ins: rt.ins, btn: rt.btn })
      expect(worstDiff(rt.out, reft.out), `${sampleRate} Hz tap`).toBe(0)
      expect(rt.settings.at(-1)).toBe(3)
    }
  })

  it('reads the base rate setting back, and clamps a value out of range', async () => {
    const { engine } = await load(desc)
    for (const [v, want] of [
      [0, 0],
      [3, 3],
      [9, 3],
      [-1, 0],
    ]) {
      engine.setSetting(RATE, v)
      expect(engine.settings()[RATE]).toBe(want)
    }
  })

  it('lights the LED with the size of the output, dark at Level 0 and near full at the top', async () => {
    const quiet = await byte({ knobs: { [LEVEL]: 0 }, seconds: 0.5 })
    expect(quiet.lights.every((l) => l[0] === 0)).toBe(true)
    const loud = await byte({ knobs: { [LEVEL]: 1, [BYTE]: formula(5) }, seconds: 0.5 })
    expect(Math.max(...loud.lights.map((l) => l[0]))).toBeGreaterThan(0.99)
    expect(loud.lights.every((l) => l[0] >= 0 && l[0] <= 1)).toBe(true)
  })

  it('restarts the voice and puts the base rate back to 16384 Hz on reset, and keeps the knobs', async () => {
    const knobs = { [PITCH]: 0.8, [LEVEL]: 0.7, [BYTE]: formula(9) }
    const r = await byte({ knobs, rate: 0, seconds: 0.7 })
    r.engine.wm.wm_reset()
    expect(r.engine.settings()[RATE]).toBe(2)
    expect(r.engine.lights()[0]).toBe(0)
    const fresh = await byte({ knobs, seconds: 0.01 })
    // The fresh engine has run one block; run the reset one the same way.
    render(r.engine, 0.01)
    expect(worstDiff(render(r.engine, 0.5), render(fresh.engine, 0.5))).toBe(0)
  })

  it('puts a NaN knob back to its default', async () => {
    const base = (await byte({ seconds: 0.5 })).out
    for (const i of KNOBS) {
      const { engine } = await load(desc)
      engine.wm.wm_set_control(i, NaN)
      expect(worstDiff(render(engine, 0.5), base), desc.controls[i].name).toBe(0)
    }
  })

  it('selects formula 0 on a NaN at CV and ignores a NaN at IN2 and IN1, as the Rack module does', async () => {
    const formula0 = (await byte({ seconds: 0.5 })).out
    const nan = ['voltage', { volts: NaN }]
    const cv = (await byte({ knobs: { [BYTE]: formula(7) }, sources: { [CV]: nan }, seconds: 0.5 })).out
    expect(worstDiff(cv, formula0)).toBe(0)
    const others = (await byte({ sources: { [IN1]: nan, [IN2]: nan }, seconds: 0.5 })).out
    expect(worstDiff(others, formula0)).toBe(0)
  })

  it('stays inside +/-5 V with no NaN at every knob extreme and rate', async () => {
    for (const pitch of [0, 1]) {
      for (const level of [0, 1]) {
        for (const sel of [0, 1]) {
          for (let rate = 0; rate < 4; rate++) {
            const knobs = { [PITCH]: pitch, [LEVEL]: level, [BYTE]: sel }
            const { out } = await byte({ knobs, rate, seconds: 0.3 })
            const label = `${JSON.stringify(knobs)} rate ${rate}`
            expect(
              out.every((v) => Number.isFinite(v) && v >= -5 && v <= 5),
              label,
            ).toBe(true)
          }
        }
      }
    }
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-acid303'))('mod2-acid303 behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-acid303')
  const [TURING, DECAY, TRANSPOSE, BUTTON] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const [SCALE, WAVE] = [0, 1]
  const KNOBS = [TURING, DECAY, TRANSPOSE]

  // C's roundf: halves round away from zero (Math.round rounds them up).
  const roundf = (x) => Math.sign(x) * Math.round(Math.abs(x))

  // A knob value as the wasm holds it: the page scales it to 0..1
  // (normalizeControl in bench.js), and the wasm stores that as a float.
  function param(i, value) {
    const { min, max } = desc.controls[i]
    return f((Math.min(max, Math.max(min, value)) - min) / (max - min))
  }

  // A plain JS copy of sc::Acid303Core (Acid303Core.h), in 32-bit floats.
  function acidCore() {
    const c = {
      pattern: Array.from({ length: 16 }, () => ({ note: 0, oct: 0, gate: false, accent: false, slide: false })),
      stepIndex: 0,
      stepLen: 16,
      scaleMode: 0,
      waveMode: 4,
      turingProb: 1,
      decay01: f(0.5),
      rootSemis: 0,
      accentHold: false,
      freeRun: false,
      internalInterval: f(0.125),
      phase: 0,
      phaseInc: 0,
      currentFreq: 110,
      targetFreq: 110,
      ampVal: 0,
      biteVal: 0,
      gateVal: 0,
      gateOpen: false,
      lpZ: 0,
      prevSlide: false,
      ampDecayRef: f(0.999),
      biteDecayRef: f(0.99),
      rateExp: 1,
      ampDecayEff: f(0.999),
      biteDecayEff: f(0.99),
      gateRelEff: f(0.86),
      slideEff: f(0.035),
      lpEff: f(0.22),
      lastDt: 0,
      stepDur: f(0.125),
      gateLen: f(0.0625),
      gateTimer: 0,
      sinceClock: f(1e9),
      hadClock: false,
      internalTimer: 0,
      rng: 0x1234567,
    }
    const SCALES = [
      [0, 2, 3, 5, 7, 8, 10],
      [0, 1, 3, 5, 7, 8, 10],
      [0, 2, 3, 5, 7, 9, 10],
      [0, 2, 4, 5, 7, 9, 11],
    ]
    const rnd = () => {
      let s = c.rng
      s = (s ^ (s << 13)) >>> 0
      s = (s ^ (s >>> 17)) >>> 0
      s = (s ^ (s << 5)) >>> 0
      c.rng = s
      return s
    }
    const rndN = (n) => rnd() % n
    const pickScaleDegree = () => SCALES[c.scaleMode][rndN(7)]
    const midiToFreq = (midi) => f(440 * f(Math.pow(2, f(f(midi - 69) / 12))))
    const saw = (p) => f((p >>> 8) / 8388608 - 1)

    c.setTuring = (x) => {
      x = scClamp(x, 0, 1)
      const dist = f(f(Math.abs(f(x - 0.5))) / 0.5)
      const p = scClamp(f(1 - dist), 0, 1)
      let len = x < 0.5 ? 8 : 16
      if (p > f(0.92)) len = 16
      c.turingProb = p
      c.stepLen = len
    }
    c.cycleScale = () => (c.scaleMode = (c.scaleMode + 1) & 3)
    c.cycleWave = () => (c.waveMode = (c.waveMode + 1) % 6)

    function enforceRhythmConstraints() {
      const pat = c.pattern
      pat[0].gate = true
      let restRun = 0
      for (let i = 0; i < c.stepLen; i++) {
        if (!pat[i].gate) restRun++
        else restRun = 0
        if (restRun > 3) {
          pat[i].gate = true
          restRun = 0
        }
        if (pat[i].slide) pat[i].gate = true
      }
      for (let i = 0; i < c.stepLen; i += 4) pat[i].gate = true
    }

    c.regen = () => {
      for (let i = 0; i < 16; i++) {
        let gate = rnd() % 100 < 78
        const accent = rnd() % 100 < 28
        const slide = rnd() % 100 < 22
        if (i % 4 === 0) gate = rnd() % 100 < 92
        const s = c.pattern[i]
        s.gate = gate
        s.accent = accent
        s.slide = slide
        s.note = pickScaleDegree()
        const octPick = rnd() % 100
        s.oct = octPick < 18 ? 1 : octPick < 35 ? -1 : 0
      }
      const start = rndN(12)
      for (let k = 0; k < 4; k++) {
        c.pattern[start + k].gate = true
        c.pattern[start + k].slide = k !== 0
        if (k === 2) c.pattern[start + k].accent = true
      }
      c.stepLen = 16
      enforceRhythmConstraints()
    }

    function mutateStepAt(idx, prob) {
      const s = c.pattern[idx]
      const gateP = f(prob * f(0.6))
      const accP = f(prob * f(0.4))
      const slideP = f(prob * f(0.35))
      const octP = f(f(0.08) + f(f(0.22) * prob))
      const chance = (p) => rnd() % 1000 < Math.trunc(f(p * 1000))
      if (chance(prob)) s.note = pickScaleDegree()
      if (chance(gateP)) {
        const r = rnd() % 100
        s.gate = idx % 4 === 0 ? r < 92 : r < 78
      }
      if (chance(accP)) s.accent = rnd() % 100 < 32
      if (chance(slideP)) s.slide = rnd() % 100 < 26
      if (chance(octP)) {
        const r = rnd() % 100
        s.oct = r < 50 ? 0 : r < 85 ? 1 : -1
      }
      if (s.slide) s.gate = true
    }

    function updateRate(dt) {
      c.lastDt = dt
      c.rateExp = f(31250 * dt)
      c.ampDecayEff = f(Math.pow(c.ampDecayRef, c.rateExp))
      c.biteDecayEff = f(Math.pow(c.biteDecayRef, c.rateExp))
      c.gateRelEff = f(Math.pow(f(0.86), c.rateExp))
      c.slideEff = f(1 - f(Math.pow(f(1 - f(0.035)), c.rateExp)))
      c.lpEff = f(1 - f(Math.pow(f(1 - f(0.22)), c.rateExp)))
    }

    function oscSample(p) {
      switch (c.waveMode) {
        case 0:
          return saw(p)
        case 1:
          return p >>> 31 ? 1 : -1
        case 2:
          return f(f(2 * Math.abs(saw(p))) - 1)
        case 3:
          return p >>> 30 === 0 ? 1 : -1
        case 4: {
          const p2 = (p + ((c.phaseInc * 3) >>> 0)) >>> 0
          const p3 = (p - ((c.phaseInc * 2) >>> 0)) >>> 0
          const sum = f(f(saw(p) + f(f(0.6) * saw(p2))) + f(f(0.6) * saw(p3)))
          return f(sum * f(0.55))
        }
        case 5: {
          const t = f(f(2 * Math.abs(saw(p))) - 1)
          return f(t - f(f(f(t * t) * t) * 0.25))
        }
      }
      return 0
    }

    // oscOversample is 2.
    function oscSampleAvg() {
      const sub = Math.floor(c.phaseInc / 2)
      c.phase = (c.phase + sub) >>> 0
      let acc = oscSample(c.phase)
      c.phase = (c.phase + (c.phaseInc - sub)) >>> 0
      acc = f(acc + oscSample(c.phase))
      return f(acc * 0.5)
    }

    function triggerStep(idx) {
      const s = c.pattern[idx]
      if (s.slide) s.gate = true
      const midi = 45 + c.rootSemis + s.note + 12 * s.oct
      const isAcc = s.accent || c.accentHold
      c.targetFreq = midiToFreq(midi)
      const d = c.decay01
      const baseDecay = f(f(0.9955) + f(d * f(0.00435)))
      c.ampDecayRef = f(baseDecay + (isAcc ? f(0.0022) : 0))
      if (c.ampDecayRef > f(0.99995)) c.ampDecayRef = f(0.99995)
      c.biteDecayRef = f(f(0.99) + f(d * f(0.0088)))
      c.ampDecayEff = f(Math.pow(c.ampDecayRef, c.rateExp))
      c.biteDecayEff = f(Math.pow(c.biteDecayRef, c.rateExp))
      const tieFromPrev = c.prevSlide
      c.prevSlide = s.slide
      let gateFrac = isAcc ? f(0.78) : 0.5
      if (s.slide) gateFrac = f(1.05)
      c.gateLen = f(c.stepDur * gateFrac)
      if (s.gate && !tieFromPrev) {
        c.ampVal = isAcc ? f(1 + f(0.35)) : 1
        c.biteVal = isAcc ? f(1 + f(0.65)) : 1
      }
      if (!s.slide) c.currentFreq = c.targetFreq
    }

    function advance(external) {
      if (external) {
        if (c.hadClock && c.sinceClock >= f(0.02) && c.sinceClock <= 0.5) c.stepDur = c.sinceClock
        c.hadClock = true
        c.sinceClock = 0
      } else {
        c.stepDur = c.internalInterval
      }
      c.stepIndex++
      if (c.stepIndex >= c.stepLen) c.stepIndex = 0
      mutateStepAt(c.stepIndex, c.turingProb)
      enforceRhythmConstraints()
      c.gateTimer = 0
      triggerStep(c.stepIndex)
      c.gateOpen = c.pattern[c.stepIndex].gate
    }
    c.clock = () => advance(true)

    c.reset = () => {
      Object.assign(c, {
        rng: 0x1234567,
        scaleMode: 0,
        waveMode: 4,
        phase: 0,
        phaseInc: 0,
        currentFreq: 110,
        targetFreq: 110,
        ampVal: 0,
        biteVal: 0,
        gateVal: 0,
        gateOpen: false,
        lpZ: 0,
        prevSlide: false,
        hadClock: false,
        sinceClock: f(1e9),
        internalTimer: 0,
        stepDur: f(0.125),
        gateLen: f(0.0625),
        gateTimer: 0,
        lastDt: 0,
        rateExp: 1,
      })
      c.regen()
      c.stepIndex = 0
      triggerStep(0)
      c.gateOpen = c.pattern[0].gate
      c.gateVal = 1
    }

    c.lightLevel = () => scClamp(c.ampVal, 0, 1)

    c.process = (dt) => {
      if (dt !== c.lastDt) updateRate(dt)
      c.sinceClock = f(c.sinceClock + dt)
      c.gateTimer = f(c.gateTimer + dt)
      if (c.gateOpen && c.gateTimer >= c.gateLen) c.gateOpen = false
      if (c.freeRun && c.sinceClock > 1.5) {
        c.internalTimer = f(c.internalTimer + dt)
        if (c.internalTimer >= c.internalInterval) {
          c.internalTimer = 0
          advance(false)
        }
      }
      c.currentFreq = f(c.currentFreq + f(f(c.targetFreq - c.currentFreq) * c.slideEff))
      let inc = f(f(c.currentFreq * 4294967296) * dt)
      if (inc < 1) inc = 1
      c.phaseInc = Math.trunc(inc)
      const osc = oscSampleAvg()
      c.ampVal = f(c.ampVal * c.ampDecayEff)
      if (c.ampVal < f(0.00001)) c.ampVal = 0
      c.biteVal = f(c.biteVal * c.biteDecayEff)
      if (c.biteVal < f(0.00001)) c.biteVal = 0
      const bite = f(f(0.25) + f(c.biteVal * f(0.55)))
      let y = scClamp(f(osc * bite), -1, 1)
      c.lpZ = f(c.lpZ + f(c.lpEff * f(y - c.lpZ)))
      y = c.lpZ
      if (c.gateOpen) c.gateVal = 1
      else c.gateVal = f(c.gateVal * c.gateRelEff)
      if (c.gateVal < f(0.00001)) c.gateVal = 0
      const amp = f(f(c.ampVal * f(0.65)) * c.gateVal)
      return scClamp(f(y * amp), -1, 1)
    }
    return c
  }

  // A plain JS copy of sc::Acid303Button (Acid303Core.h).
  function acidButton() {
    const b = { wasDown: false, clickCount: 0, heldSec: 0, sinceClickSec: 1 }
    b.update = (dt, down, voice) => {
      b.heldSec = Math.min(f(b.heldSec + dt), 1)
      b.sinceClickSec = Math.min(f(b.sinceClickSec + dt), 1)
      if (down && !b.wasDown) {
        b.heldSec = 0
        b.wasDown = true
      } else if (!down && b.wasDown) {
        b.wasDown = false
        if (b.heldSec > f(0.5205)) {
          voice.regen()
          b.clickCount = 0
          return
        }
        if (b.sinceClickSec < f(0.3495)) b.clickCount++
        else b.clickCount = 1
        b.sinceClickSec = 0
        if (b.clickCount === 2) {
          voice.cycleWave()
          b.clickCount = 0
          return
        }
      }
      if (b.clickCount === 1 && b.sinceClickSec > f(0.3805)) {
        voice.cycleScale()
        b.clickCount = 0
      }
    }
    return b
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod2-acid303.cpp) as the glue runs it: the core always may free-run, and
  // the CV is clamped to +/-10 V first (see the glue's header comment).
  // `down` gives the button state for each block. It returns the audio volts
  // and the LED per sample.
  function rackReference({ knobs, scale, wave, down, ins, sampleRate }) {
    const k = Object.fromEntries(KNOBS.map((i) => [i, param(i, knobs[i] ?? desc.controls[i].default)]))
    const dt = f(1 / sampleRate)
    const core = acidCore()
    const button = acidButton()
    const clock = rackSchmitt()
    core.reset()
    core.scaleMode = scale
    core.waveMode = wave
    let light = 0
    const out = new Float64Array(ins[0].length)
    const light01 = new Float64Array(out.length)
    for (let s = 0; s < out.length; s++) {
      button.update(dt, down(Math.floor(s / BLOCK)), core)
      core.setTuring(k[TURING])
      core.decay01 = k[DECAY]
      const potSemis = roundf(f(-12 + f(k[TRANSPOSE] * 24)))
      const cvSemis = roundf(f(rackClamp(f(ins[CV][s]), -10, 10) * 12))
      core.rootSemis = Math.min(48, Math.max(-48, potSemis + cvSemis))
      core.accentHold = ins[IN2][s] > 1
      core.freeRun = true
      core.internalInterval = f(f(0.06) + f(k[TRANSPOSE] * f(f(0.22) - f(0.06))))
      if (clock(ins[IN1][s])) core.clock()
      out[s] = f(core.process(dt) * 5)
      light = smoothLight(light, core.lightLevel(), dt)
      light01[s] = light
    }
    return { out, light: light01 }
  }

  // Set the knobs (in their JSON ranges), the settings and the sources, then
  // run block by block. `down(b)` holds the button in block b; the glue sees
  // it straight through wm_set_control, so a hold can last many blocks. A
  // clock on IN1 starts after one low block: the trigger starts
  // uninitialized, as in Rack, so it then counts the first edge, and the
  // free run makes no step before it.
  async function acid({
    knobs = {},
    scale = 0,
    wave = 4,
    clock = null,
    accent = null,
    cv = null,
    bpm = 120,
    down = () => false,
    seconds = 2,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setBpm(bpm)
    for (const [i, v] of Object.entries(knobs)) engine.setControl(Number(i), v)
    engine.setSetting(SCALE, scale)
    engine.setSetting(WAVE, wave)
    if (accent) engine.setSource(IN2, accent[0], accent[1])
    if (cv) engine.setSource(CV, cv[0], cv[1])
    const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
    const out = new Float32Array(blocks * BLOCK)
    const ins = engine.inputs.map(() => new Float32Array(blocks * BLOCK))
    const lights = []
    for (let b = 0; b < blocks; b++) {
      if (clock && b === 1) engine.setSource(IN1, clock[0], clock[1])
      engine.wm.wm_set_control(BUTTON, down(b) ? 1 : 0)
      out.set(engine.process()[0].buf, b * BLOCK)
      engine.inputs.forEach(({ buf }, j) => ins[j].set(buf, b * BLOCK))
      lights.push(engine.lights())
    }
    return { engine, out, ins, lights }
  }

  // Blocks in which the light rises: a new note starts there.
  function noteStarts(lights) {
    const starts = []
    for (let b = 1; b < lights.length; b++) if (lights[b][0] > lights[b - 1][0] + 0.05) starts.push(b)
    return starts
  }

  // The button held from block `from` for `blocks` blocks.
  const hold = (from, blocks) => (b) => b >= from && b < from + blocks
  const blocksOf = (seconds) => Math.round((seconds * SR) / BLOCK)

  it('describes three knobs, a button, the scale and waveform settings, a clock, an accent gate and a 1 V/oct CV', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['OUT', 'audio', [-5, 5]]])
    expect(desc.inputs.map((j) => [j.index, j.short, j.kind])).toEqual([
      [IN1, 'IN1', 'trigger'],
      [IN2, 'IN2', 'gate'],
      [CV, 'CV', 'voct'],
    ])
    // IN1 starts off, so the voice free-runs as in the Rack module with no
    // cable.
    expect(desc.inputs.map(initialSourceKind)).toEqual(['off', 'off', 'off'])
    expect(desc.settings.map((s) => [s.index, s.default, s.choices.length])).toEqual([
      [SCALE, 0, 4],
      [WAVE, 4, 6],
    ])
    expect(desc.controls[BUTTON].type).toBe('button')
    // Transpose shows the Rack param's display range.
    expect(KNOBS.map((i) => [desc.controls[i].min, desc.controls[i].max, desc.controls[i].default])).toEqual([
      [0, 1, 0.5],
      [0, 1, 0.5],
      [-12, 12, 0],
    ])
    expect(controlText(desc.controls[TRANSPOSE], -7)).toBe('-7.00 semitones')
  })

  it('matches a JS copy of the Rack module within 1 mV, and its LED within 0.001, at 48000 and 44100 Hz', async () => {
    const cases = [
      {},
      { knobs: { [TURING]: 0, [DECAY]: 1, [TRANSPOSE]: -12 }, wave: 0 },
      { knobs: { [TURING]: 1, [DECAY]: 0, [TRANSPOSE]: 12 }, scale: 3, wave: 1 },
      { knobs: { [TURING]: 0.3, [DECAY]: 0.8, [TRANSPOSE]: -5.4 }, scale: 1, wave: 2 },
      { knobs: { [TURING]: 0.7, [TRANSPOSE]: 3.5 }, scale: 2, wave: 3 },
      { knobs: { [DECAY]: 0.2 }, wave: 5, accent: ['lfo', { rate: 0.7, level: 5, shape: 3 }] },
      // A clock on IN1 at 300 BPM (0.2 s a step), then a CV note sequence.
      { clock: ['clock'], bpm: 300, cv: ['sequence', { notes: '0 7 -5 12', octave: 0 }] },
      // A clock slower than 0.5 s keeps the last step length.
      { clock: ['clock', { width: 10 }], bpm: 100, knobs: { [TURING]: 0.9 } },
      // An LFO on CV sweeps the transpose through its semitone clamp.
      { cv: ['lfo', { rate: 1.3, level: 5, shape: 1 }], wave: 0 },
      // A hold of 0.6 s regenerates the pattern; then a short press steps the
      // scale and a double click steps the waveform.
      {
        down: (b) =>
          hold(20, blocksOf(0.6))(b) ||
          hold(blocksOf(1), 4)(b) ||
          hold(blocksOf(1.6), 4)(b) ||
          hold(blocksOf(1.7), 4)(b),
      },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const r = await acid({ ...c, sampleRate, seconds: 2.5 })
        const ref = rackReference({
          knobs: c.knobs ?? {},
          scale: c.scale ?? 0,
          wave: c.wave ?? 4,
          down: c.down ?? (() => false),
          ins: r.ins,
          sampleRate,
        })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        expect(worstDiff(r.out, ref.out), label).toBeLessThan(1e-3)
        expect(worstLightDiff(r.lights, ref.light), label).toBeLessThan(1e-3)
        expect(span(r.out), label).toBeGreaterThan(1)
      }
    }
  })

  it('free-runs with IN1 off, at 60 ms a step with Transpose at -12 and 220 ms at +12', async () => {
    // Turing at 0 locks an 8-step pattern, so the rate of notes follows the
    // step rate.
    const rate = async (transpose) => {
      const { lights } = await acid({ knobs: { [TURING]: 0, [TRANSPOSE]: transpose }, seconds: 7.04 })
      return noteStarts(lights).length
    }
    const fast = await rate(-12)
    const slow = await rate(12)
    expect(slow).toBeGreaterThan(5)
    // 7.04 s is 117 steps of 60 ms and 32 of 220 ms, a ratio of 3.66. The
    // note counts come lower at the fast tempo: an accent decays slowly, so
    // the LED is still full when the next note starts, and that start does
    // not count.
    expect(fast / slow).toBeGreaterThan(2.5)
    expect(fast / slow).toBeLessThan(4.5)
  })

  it('steps on each clock edge at IN1 and starts no note between edges', async () => {
    const { lights, ins } = await acid({ knobs: { [TURING]: 0 }, clock: ['clock'], bpm: 240, seconds: 3 })
    const edgeBlocks = new Set(risingEdges(ins[IN1]).map((i) => Math.floor(i / BLOCK)))
    const starts = noteStarts(lights)
    // Rests, ties and slow accents hide some steps, so count fewer notes than
    // edges.
    expect(starts.length).toBeGreaterThan(4)
    // Each note starts in the block of a clock edge (noteStarts skips block
    // 0, where step 0 starts).
    for (const b of starts) expect(edgeBlocks.has(b), `block ${b}`).toBe(true)
  })

  it('fires at 1 V on IN1, not at 0.9 V', async () => {
    // Pulses of `top` volts, 0.25 s high every 0.5 s, after one low block (the
    // trigger starts uninitialized, as in Rack). `top` 0 is no pulse at all.
    const pulses = async (top) => {
      const { engine } = await load(desc)
      engine.setSource(IN1, 'voltage', { volts: 0 })
      engine.process()
      const out = new Float32Array(blocksOf(2.5) * BLOCK)
      for (let b = 0; b < blocksOf(2.5); b++) {
        const t = (b * BLOCK) / SR
        engine.setSource(IN1, 'voltage', { volts: t % 0.5 < 0.25 ? top : 0 })
        out.set(engine.process()[0].buf, b * BLOCK)
      }
      return out
    }
    const free = await pulses(0)
    // 0.9 V is no clock, so the voice free-runs as with no pulse.
    expect(worstDiff(await pulses(0.9), free)).toBe(0)
    expect(worstDiff(await pulses(1), free)).toBeGreaterThan(0.5)
  })

  it('forces accents while IN2 is above 1 V, and reads a NaN there as no accent', async () => {
    const plain = (await acid({ knobs: { [TURING]: 0 } })).out
    const accented = (await acid({ knobs: { [TURING]: 0 }, accent: ['voltage', { volts: 5 }] })).out
    const just = (await acid({ knobs: { [TURING]: 0 }, accent: ['voltage', { volts: 1 }] })).out
    const nan = (await acid({ knobs: { [TURING]: 0 }, accent: ['voltage', { volts: NaN }] })).out
    // An accent starts the amp envelope 35% higher and holds the gate longer.
    expect(energy(accented)).toBeGreaterThan(1.3 * energy(plain))
    // The test is "above 1 V", so 1 V is no accent.
    expect(worstDiff(just, plain)).toBe(0)
    expect(worstDiff(nan, plain)).toBe(0)
  })

  it('transposes by whole semitones from CV, summed with the knob, and clamps at 48 semitones', async () => {
    // A clock on IN1 sets the tempo, so the Transpose knob changes only the
    // pitch here.
    const run = async (transpose, volts) =>
      (await acid({ knobs: { [TRANSPOSE]: transpose }, clock: ['clock'], bpm: 300, cv: ['voltage', { volts }] })).out
    const zero = await run(0, 0)
    expect(worstDiff(await run(12, 0), await run(0, 1))).toBe(0)
    expect(worstDiff(await run(-5, 0), await run(7, -1))).toBe(0)
    // 0.04 V is 0.48 semitones and rounds to 0.
    expect(worstDiff(await run(0, 0.04), zero)).toBe(0)
    expect(worstDiff(await run(0, 1), zero)).toBeGreaterThan(0.5)
    // From 5 V up the sum holds at +48; a NaN reads as +10 V.
    const top = await run(0, 5)
    expect(worstDiff(await run(-12, 5), top)).toBe(0)
    expect(worstDiff(await run(0, 10), top)).toBe(0)
    expect(worstDiff(await run(0, NaN), top)).toBe(0)
    expect(worstDiff(await run(12, -5), await run(0, -10))).toBe(0)
  })

  it('steps the scale on a short press, the waveform on a double click, and regenerates on a hold', async () => {
    const settingsAfter = async (down, seconds = 1.5, start = {}) => {
      const r = await acid({ down, seconds, ...start })
      return r.engine.settings()
    }
    // A short press: the scale steps 0.38 s after the release.
    expect(await settingsAfter(hold(10, 4))).toEqual([1, 4])
    // Two clicks 0.2 s apart: the waveform steps, the scale stays.
    expect(await settingsAfter((b) => hold(10, 4)(b) || hold(10 + blocksOf(0.2), 4)(b))).toEqual([0, 5])
    // Two clicks 0.45 s apart are two short presses.
    expect(await settingsAfter((b) => hold(10, 4)(b) || hold(10 + blocksOf(0.45), 4)(b), 2)).toEqual([2, 4])
    // Both wrap.
    expect(await settingsAfter(hold(10, 4), 1.5, { scale: 3 })).toEqual([0, 4])
    expect(await settingsAfter((b) => hold(10, 4)(b) || hold(10 + blocksOf(0.2), 4)(b), 1.5, { wave: 5 })).toEqual([
      0, 0,
    ])
    // A hold longer than 520 ms writes a new pattern and keeps both settings.
    const plain = (await acid({ seconds: 3 })).out
    const held = await acid({ down: hold(10, blocksOf(0.6)), seconds: 3 })
    expect(held.engine.settings()).toEqual([0, 4])
    const after = blocksOf(1) * BLOCK
    expect(worstDiff(held.out.subarray(after), plain.subarray(after))).toBeGreaterThan(0.5)
    // A hold of 0.5 s is a short press.
    expect(await settingsAfter(hold(10, blocksOf(0.5)))).toEqual([1, 4])
  })

  it('sets the scale and the waveform from the settings, clamped to their choices', async () => {
    const { engine } = await load(desc)
    engine.setSetting(SCALE, 9)
    engine.setSetting(WAVE, -3)
    expect(engine.settings()).toEqual([3, 0])
    // Each waveform sounds different.
    const outs = []
    for (let wave = 0; wave < 6; wave++) outs.push((await acid({ wave, seconds: 1 })).out)
    for (let a = 0; a < 6; a++)
      for (let b = a + 1; b < 6; b++) expect(worstDiff(outs[a], outs[b]), `${a} vs ${b}`).toBeGreaterThan(0.1)
    // A new scale changes the notes that the mutations pick.
    const minor = (await acid({ seconds: 3 })).out
    const major = (await acid({ scale: 3, seconds: 3 })).out
    expect(worstDiff(minor, major)).toBeGreaterThan(0.5)
  })

  it('changes the sound with each knob', async () => {
    const base = (await acid()).out
    for (const [i, value] of [
      [TURING, 0.1],
      [DECAY, 0.9],
      [TRANSPOSE, 5],
    ]) {
      const out = (await acid({ knobs: { [i]: value } })).out
      expect(worstDiff(out, base), desc.controls[i].name).toBeGreaterThan(0.5)
    }
    // More decay holds each note longer.
    const short = (await acid({ knobs: { [DECAY]: 0 } })).out
    const long = (await acid({ knobs: { [DECAY]: 1 } })).out
    expect(energy(long)).toBeGreaterThan(2 * energy(short))
  })

  it('pulses the LED with the amp envelope on each note', async () => {
    const { lights } = await acid({ knobs: { [DECAY]: 0 }, seconds: 3 })
    const l = lights.map((x) => x[0])
    expect(Math.max(...l)).toBeGreaterThan(0.9)
    expect(Math.max(...l)).toBeLessThanOrEqual(1)
    expect(Math.min(...l.slice(10))).toBeLessThan(0.1)
    expect(noteStarts(lights).length).toBeGreaterThan(8)
  })

  it('starts over on reset: default scale and waveform, step 0 and the first pattern', async () => {
    const fresh = (await acid({ seconds: 2 })).out
    const r = await acid({ scale: 2, wave: 1, clock: ['clock'], down: hold(5, blocksOf(0.6)), seconds: 2 })
    r.engine.wm.wm_reset()
    expect(r.engine.settings()).toEqual([0, 4])
    r.engine.setSource(IN1, 'off')
    const after = render(r.engine, (blocksOf(2) * BLOCK) / SR)
    expect(worstDiff(after, fresh)).toBe(0)
  })

  it('plays its default sound after a NaN on each knob', async () => {
    const base = (await acid()).out
    for (const i of KNOBS) {
      const { engine } = await load(desc)
      engine.wm.wm_set_control(i, NaN)
      expect(worstDiff(render(engine, (blocksOf(2) * BLOCK) / SR), base), desc.controls[i].name).toBe(0)
    }
  })

  it('stays inside +/-5 V with no NaN at every knob extreme and every waveform', async () => {
    for (const wave of [0, 1, 2, 3, 4, 5]) {
      for (const turing of [0, 0.5, 1]) {
        for (const decay of [0, 1]) {
          for (const transpose of [-12, 12]) {
            const knobs = { [TURING]: turing, [DECAY]: decay, [TRANSPOSE]: transpose }
            const { out } = await acid({
              knobs,
              wave,
              accent: ['voltage', { volts: 5 }],
              cv: ['voltage', { volts: 3 }],
              seconds: 0.5,
            })
            const label = JSON.stringify({ wave, ...knobs })
            expect(
              out.every((v) => Number.isFinite(v) && v >= -5 && v <= 5),
              label,
            ).toBe(true)
            expect(span(out), label).toBeGreaterThan(0.1)
          }
        }
      }
    }
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-spiral'))('mod2-spiral behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-spiral')
  const [FREQ, SPEED, WIDTH, BTN] = [0, 1, 2, 3]
  const [MODE, DIR] = [0, 1]
  const CV = 2
  const MODES = [0, 1, 2, 3, 4, 5, 6, 7, 8]
  // The Rack module's kLongPress, in seconds.
  const LONG_PRESS = f(0.4)
  // Constants of SpiralCore.h.
  const NUM_PARTIALS = 12
  const RISSET_LAYERS = 8
  const AMP_SMOOTH_RATE = f(110.04)

  // Run the web module and return its output, its CV input as the source
  // filled it, the button state per block, and the light and the settings
  // after each block. `button` lists presses as [first block, blocks held].
  // The bench holds a press for at least one block, and a release after
  // that goes straight in, so the wasm sees the button down for exactly
  // those blocks. Pass `engine` to go on with a web module that already runs.
  async function spiral({
    engine = null,
    mode = 0,
    dir = 1,
    freq = 0.5,
    speed = 0.4,
    width = 0.4,
    cv = null,
    button = [],
    seconds = 0.5,
    sampleRate = SR,
  } = {}) {
    if (!engine) {
      ;({ engine } = await load(desc, sampleRate))
      engine.setSetting(MODE, mode)
      engine.setSetting(DIR, dir)
    }
    engine.setControl(FREQ, freq)
    engine.setControl(SPEED, speed)
    engine.setControl(WIDTH, width)
    if (cv) engine.setSource(CV, cv[0], cv[1])
    const blocks = Math.ceil((seconds * engine.transport.sampleRate) / BLOCK)
    const btn = new Array(blocks).fill(0)
    for (const [start, held] of button) for (let b = start; b < start + held && b < blocks; b++) btn[b] = 1
    const out = new Float32Array(blocks * BLOCK)
    const cvIn = new Float32Array(blocks * BLOCK)
    const lights = []
    const settings = []
    for (let b = 0; b < blocks; b++) {
      engine.setControl(BTN, btn[b])
      out.set(engine.process()[0].buf, b * BLOCK)
      cvIn.set(engine.inputs[0].buf, b * BLOCK)
      lights.push(engine.lights()[0])
      settings.push(engine.settings())
    }
    return { engine, out, cvIn, btn, lights, settings }
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod2-spiral.cpp) with all of SpiralCore (SpiralCore.h) and the output
  // chain from sc_dsp.h (DcBlocker, two OutputLpBiquad, softSat), in 32-bit
  // floats. It takes the button state per block, as spiral() returns it, and
  // returns the audio volts and the light per sample.
  function rackReference({ mode, dir, freq, speed, width, cvIn, btn, sampleRate }) {
    const dt = f(1 / sampleRate)
    const ampAlpha = f(1 - f(Math.exp(f(f(-dt) * AMP_SMOOTH_RATE))))
    const smoothAmp = (current, target) => f(current + f(f(target - current) * ampAlpha))
    const wrap01 = (p) => {
      p = f(p - Math.floor(p))
      return p < 0 ? f(p + 1) : p
    }
    const sine = (phase01) => f(Math.sin(f(phase01 * TWO_PI)))
    const cosSqWindow = (distance, w) => {
      const x = f(Math.abs(distance) / w)
      if (x >= 1) return 0
      const c = f(Math.cos(f(f(x * PI_F) * 0.5)))
      return f(c * c)
    }
    const shepardAmp = (hz, center, w) => {
      if (hz < 18 || hz > 20000) return 0
      return cosSqWindow(f(Math.log2(f(hz / center))), w)
    }
    // fmodf by 12 is exact, as is JS % on the same floats.
    const wrapOct = (octavePos) => {
      octavePos = f(octavePos % NUM_PARTIALS)
      return octavePos < 0 ? f(octavePos + NUM_PARTIALS) : octavePos
    }
    const octaveHz = (octavePos) => f(20 * f(2 ** octavePos))
    const partialFreq = (i, sweep, rising) => octaveHz(wrapOct(rising ? f(i + sweep) : f(i + f(1 - sweep))))
    const partials = (n) => Array.from({ length: n }, () => ({ phase: 0, amplitude: 0 }))

    // One partial: smooth its amplitude toward `target`, then advance its
    // phase and return its amplitude, or 0 if it is too quiet to play.
    const advance = (p, hz, target, floor = f(0.0005)) => {
      p.amplitude = smoothAmp(p.amplitude, target)
      if (p.amplitude < floor) return 0
      p.phase = wrap01(f(p.phase + f(hz * dt)))
      return p.amplitude
    }

    const shepard = partials(NUM_PARTIALS)
    const tritone = partials(2 * NUM_PARTIALS)
    const cluster = partials(3 * NUM_PARTIALS)
    const euler = partials(NUM_PARTIALS)
    const rissetPhase = new Array(RISSET_LAYERS).fill(0)
    const rissetAmp = new Array(RISSET_LAYERS).fill(0)
    let [sweep, barberAM, eulerRotation] = [0, 0, 0]
    let [dcX1, dcY1] = [0, 0]
    const lp = [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ]
    let [modeParam, dirParam] = [mode, dir]
    let [btnHeld, btnPrev, longFired] = [0, false, false]
    let [centerFreq, envW, aux, noteClass, eulerSpread] = [0, 0, 0, 0, 0]

    const synthShepard = (rising, gain, widthScale, am) => {
      let [mix, total] = [0, 0]
      const amNorm = f(barberAM / TWO_PI)
      for (let i = 0; i < NUM_PARTIALS; i++) {
        const hz = partialFreq(i, sweep, rising)
        const amp = advance(shepard[i], hz, shepardAmp(hz, centerFreq, widthScale ? f(envW * widthScale) : envW))
        if (!amp) continue
        let x = f(sine(shepard[i].phase) * amp)
        if (am) {
          const offset = f(i / NUM_PARTIALS)
          x = f(x * f(0.75 + f(0.25 * f(Math.sin(f(TWO_PI * f(amNorm + offset)))))))
        }
        mix = f(mix + x)
        total = f(total + amp)
      }
      if (total > f(0.01)) mix = f(mix / total)
      return f(mix * gain)
    }

    const synthRisset = (accelerating) => {
      let [mix, total] = [0, 0]
      const baseBPM = f(72 * f(0.3 + f(aux * 2)))
      for (let i = 0; i < RISSET_LAYERS; i++) {
        const layerRatio = 2 ** i
        const sweepMod = accelerating ? f(2 ** sweep) : f(2 ** f(1 - sweep))
        const pulseFreq = f(f(f(baseBPM / 60) * layerRatio) * sweepMod)
        const octaveFromCenter = f(f(Math.log2(f(layerRatio * sweepMod))) - RISSET_LAYERS / 2)
        rissetAmp[i] = smoothAmp(rissetAmp[i], cosSqWindow(octaveFromCenter, envW))
        const amp = rissetAmp[i]
        if (amp < f(0.001)) continue
        rissetPhase[i] = wrap01(f(rissetPhase[i] + f(pulseFreq * dt)))
        const phase = rissetPhase[i]
        const pulse = phase < f(0.12) ? f(0.5 + f(0.5 * f(Math.cos(f(PI_F * f(phase / f(0.12))))))) : 0
        mix = f(mix + f(pulse * amp))
        total = f(total + amp)
      }
      if (total > f(0.01)) mix = f(mix / total)
      return f(f(mix * 2) - 1)
    }

    // Tritone paradox (explorer false) and Tritone explorer (explorer true).
    const synthTritone = (explorer) => {
      let [mix, total] = [0, 0]
      const pitchOffset = f(noteClass / 12)
      for (let set = 0; set < 2; set++) {
        for (let i = 0; i < NUM_PARTIALS; i++) {
          let hz
          if (explorer) {
            const offset = set === 0 ? pitchOffset : f(f(pitchOffset + 0.5) % 1)
            hz = octaveHz(f(f(i + offset) % NUM_PARTIALS))
          } else {
            hz = partialFreq(i, f(f(sweep + (set === 0 ? 0 : 0.5)) % 1), true)
          }
          const p = tritone[set * NUM_PARTIALS + i]
          const amp = advance(p, hz, shepardAmp(hz, centerFreq, envW))
          if (!amp) continue
          mix = f(mix + f(sine(p.phase) * amp))
          total = f(total + amp)
        }
      }
      if (total > f(0.01)) mix = f(mix / total)
      return f(mix * f(0.88))
    }

    const synthCluster = (rising, minor) => {
      let [mix, total] = [0, 0]
      const intervals = [0, minor ? f(3 / 12) : f(4 / 12), f(7 / 12)]
      const gains = [1, f(0.72), f(0.6)]
      for (let voice = 0; voice < 3; voice++) {
        for (let i = 0; i < NUM_PARTIALS; i++) {
          const pos = rising ? f(f(i + sweep) + intervals[voice]) : f(f(i + f(1 - sweep)) + intervals[voice])
          const hz = octaveHz(wrapOct(pos))
          const p = cluster[voice * NUM_PARTIALS + i]
          const amp = advance(p, hz, f(shepardAmp(hz, centerFreq, f(envW * f(0.8))) * gains[voice]))
          if (!amp) continue
          mix = f(mix + f(sine(p.phase) * amp))
          total = f(total + amp)
        }
      }
      if (total > f(0.01)) mix = f(mix / total)
      return f(mix * f(0.88))
    }

    const synthEuler = () => {
      let [mix, total] = [0, 0]
      for (let i = 0; i < NUM_PARTIALS; i++) {
        const angle = f(eulerRotation + f(f(i * PI_F) * 0.25))
        const radius = f(0.5 + f(f(i * f(0.15)) * eulerSpread))
        const octaveOffset = f(radius * f(Math.cos(angle)))
        const harmonicMix = f(0.5 + f(0.5 * f(Math.sin(angle))))
        const hz = octaveHz(wrapOct(f(f(i + sweep) + f(octaveOffset * 0.5))))
        const p = euler[i]
        const amp = advance(p, hz, shepardAmp(hz, centerFreq, envW))
        if (!amp) continue
        const s = sine(p.phase)
        const tri = f(f(2 / PI_F) * f(Math.asin(scClamp(s, -1, 1))))
        const wave = f(f(s * f(1 - f(harmonicMix * f(0.4)))) + f(f(tri * harmonicMix) * f(0.4)))
        mix = f(mix + f(wave * amp))
        total = f(total + amp)
      }
      if (total > f(0.01)) mix = f(mix / total)
      return f(mix * f(0.9))
    }

    const lpProcess = (st, x) => {
      const y = f(
        f(f(f(f(f(0.1518) * x) + f(f(0.3036) * st[0])) + f(f(0.1518) * st[1])) - f(f(-0.5765) * st[2])) -
          f(f(0.1838) * st[3]),
      )
      st[1] = st[0]
      st[0] = x
      st[3] = st[2]
      st[2] = y
      return y
    }

    const out = new Float64Array(cvIn.length)
    const light = new Float64Array(cvIn.length)
    for (let s = 0; s < out.length; s++) {
      // The button: a short press steps the mode, a long press flips the
      // direction.
      const down = btn[Math.floor(s / BLOCK)] > 0.5
      if (down) {
        btnHeld = f(btnHeld + dt)
        if (!longFired && btnHeld >= LONG_PRESS) {
          dirParam = dirParam > 0.5 ? 0 : 1
          longFired = true
        }
      } else {
        if (btnPrev && !longFired) modeParam = (Math.round(modeParam) + 1) % 9
        btnHeld = 0
        longFired = false
      }
      btnPrev = down
      const m = modeParam
      const up = dirParam > 0.5

      // SpiralCore::setParams.
      const centerOct = f(f(f(freq) * 5) + cvIn[s])
      centerFreq = scClamp(f(32 * f(2 ** centerOct)), 32, 2000)
      const speedParam = scClamp(f(speed), 0, 1)
      aux = scClamp(f(width), 0, 1)
      if (m === 5) {
        noteClass = Math.trunc(f(aux * f(11.99)))
        envW = f(1.8)
      } else if (m === 8) {
        eulerSpread = f(0.5 + f(aux * f(1.5)))
        envW = f(1.5 + f(aux * f(0.8)))
      } else if (m === 3) envW = f(1.8)
      else envW = f(1 + f(aux * 2))

      // SpiralCore::process.
      let x
      if (m === 0) x = synthShepard(true, f(0.92))
      else if (m === 1) x = synthShepard(false, f(0.92))
      else if (m === 2) x = synthShepard(up, f(0.92), f(0.65), true)
      else if (m === 3) x = synthRisset(up)
      else if (m === 4) x = synthTritone(false)
      else if (m === 5) x = synthTritone(true)
      else if (m === 6) x = synthCluster(up, false)
      else if (m === 7) x = synthCluster(up, true)
      else x = synthEuler()

      const cyclesPerSec = f(0.008 * f(120 ** speedParam))
      sweep = wrap01(f(sweep + f(cyclesPerSec * dt)))
      if (m === 2) {
        barberAM = f(barberAM + f(f(f(cyclesPerSec * TWO_PI) * f(0.35)) * dt))
        if (barberAM >= TWO_PI) barberAM = f(barberAM - TWO_PI)
      }
      if (m === 8) {
        eulerRotation = f(eulerRotation + f(f(f(cyclesPerSec * TWO_PI) * f(0.2)) * dt))
        if (eulerRotation >= TWO_PI) eulerRotation = f(eulerRotation - TWO_PI)
      }

      const dcOut = f(f(x - dcX1) + f(f(0.998) * dcY1))
      dcX1 = x
      dcY1 = dcOut
      x = lpProcess(lp[1], lpProcess(lp[0], dcOut))
      if (x > 3) x = 1
      else if (x < -3) x = -1
      else {
        const x2 = f(x * x)
        x = f(f(x * f(27 + x2)) / f(27 + f(9 * x2)))
      }
      out[s] = f(x * 5)
      light[s] = up ? 1 : 0
    }
    return { out, light }
  }

  // Power summed over partials 2..5 of a Shepard grid 20 * 2^(k + offset) Hz,
  // in a 0.1 s window that starts at `start` seconds.
  function gridPower(out, start, offset) {
    const win = out.subarray(Math.round(start * SR), Math.round((start + 0.1) * SR))
    let p = 0
    for (let k = 2; k <= 5; k++) p += powerAt(win, 20 * 2 ** (k + offset), SR)
    return p
  }

  it('describes one +/-5 V audio output, a 1 V/oct input, a button and the two Rack menu settings', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['OUT', 'audio', [-5, 5]]])
    // IN1 and IN2 do nothing in the Rack module, so the JSON leaves them out.
    expect(desc.inputs.map((j) => [j.index, j.short, j.kind])).toEqual([[CV, 'CV', 'voct']])
    expect(desc.controls.map((c) => c.type)).toEqual(['knob', 'knob', 'knob', 'button'])
    expect(desc.settings.map((s) => [s.name, s.default, s.choices.length])).toEqual([
      ['Mode', 0, 9],
      ['Direction', 1, 2],
    ])
    expect(desc.credit.license).toBe('CC0 1.0 Universal')
    expect(defaultMonitor(desc.outputs)).toBe(null)
  })

  it('matches a JS copy of the Rack module in every mode, at 48000 and 44100 Hz', async () => {
    const cases = [
      ...MODES.map((mode) => ({ mode, dir: 1, freq: 0.5, speed: 0.6, width: 0.4 })),
      // Down in each mode that reads the direction, at other knob settings.
      ...[2, 3, 6, 7].map((mode) => ({ mode, dir: 0, freq: 0.3, speed: 0.9, width: 0.8 })),
      // Both ends of the width (pitch class 0 and 11 in Tritone explorer).
      { mode: 5, freq: 0.7, speed: 0.2, width: 0 },
      { mode: 5, freq: 0.7, speed: 0.2, width: 1 },
      { mode: 8, freq: 0.2, speed: 1, width: 1 },
      { mode: 3, freq: 0.5, speed: 1, width: 1 },
      // A note sequence and an LFO on CV.
      { mode: 0, freq: 0.4, speed: 0.5, width: 0.5, cv: ['sequence', { notes: '0 7 12 3', octave: 0 }] },
      { mode: 6, freq: 0.5, speed: 0.5, width: 0.3, cv: ['lfo', { rate: 3, level: 1 }] },
      // Two taps step the mode 0 -> 1 -> 2, and a long press flips the
      // direction in Barber pole.
      {
        mode: 0,
        freq: 0.5,
        speed: 0.8,
        width: 0.5,
        button: [
          [20, 1],
          [60, 3],
        ],
        seconds: 1,
      },
      { mode: 2, freq: 0.5, speed: 0.8, width: 0.5, button: [[10, 170]], seconds: 1 },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const run = await spiral({ seconds: 0.5, ...c, sampleRate })
        const ref = rackReference({ dir: 1, ...c, cvIn: run.cvIn, btn: run.btn, sampleRate })
        // Math.sin, Math.exp, Math.log2 and 2 ** x round in double, then to
        // float. The wasm's sinf, expf, log2f and powf can differ from that
        // in the last bit, and a phase or a smoothed amplitude keeps such a
        // difference. The worst case seen is 2 uV, a few float steps at 5 V;
        // 10 uV allows for that and finds any real change.
        expect(worstDiff(run.out, ref.out), `${sampleRate} Hz, ${JSON.stringify(c)}`).toBeLessThan(1e-5)
        expect(span(run.out), JSON.stringify(c)).toBeGreaterThan(1)
        expect(
          worstLightDiff(
            run.lights.map((l) => [l]),
            ref.light,
          ),
        ).toBe(0)
      }
    }
  })

  it('gives nine different sounds across the modes', async () => {
    const outs = []
    for (const mode of MODES) outs.push((await spiral({ mode, seconds: 0.3 })).out)
    for (let a = 0; a < outs.length; a++) {
      for (let b = a + 1; b < outs.length; b++) {
        expect(worstDiff(outs[a], outs[b]), `modes ${a} and ${b}`).toBeGreaterThan(0.5)
      }
    }
  })

  it('steps the mode on each tap of the button, from Euler spiral back to Shepard rising', async () => {
    const { engine } = await load(desc)
    const tap = () => {
      pressButton(engine, BTN)
      engine.process()
      engine.process()
    }
    for (let i = 1; i <= 9; i++) {
      tap()
      expect(engine.settings()[MODE]).toBe(i % 9)
      // A tap does not flip the direction.
      expect(engine.settings()[DIR]).toBe(1)
    }
  })

  it('flips the direction and the light after 0.4 s on the button, and leaves the mode', async () => {
    // At 48 kHz, 0.4 s is 150 blocks.
    const { engine, settings, lights } = await spiral({ mode: 3, button: [[5, 152]], seconds: 0.5 })
    expect(settings[5 + 148]).toEqual([3, 1])
    expect(lights[5 + 148]).toBe(1)
    expect(settings[5 + 151]).toEqual([3, 0])
    expect(lights[5 + 151]).toBe(0)
    // The release after a long press is not a tap.
    expect(settings.at(-1)).toEqual([3, 0])
    // A second long press flips it back.
    const again = await spiral({ engine, button: [[2, 160]], seconds: 0.5 })
    expect(again.settings.at(-1)).toEqual([3, 1])
    expect(again.lights.at(-1)).toBe(1)
    // A press just under 0.4 s is a tap.
    const short = await spiral({ engine, button: [[2, 148]], seconds: 0.5 })
    expect(short.settings.at(-1)).toEqual([4, 1])
  })

  it('lights the LED while the Direction setting is Up', async () => {
    const { engine } = await load(desc)
    engine.process()
    expect(engine.lights()[0]).toBe(1)
    engine.setSetting(DIR, 0)
    engine.process()
    expect(engine.lights()[0]).toBe(0)
    expect(engine.settings()[DIR]).toBe(0)
    engine.setSetting(DIR, 1)
    engine.process()
    expect(engine.lights()[0]).toBe(1)
  })

  it('clamps the settings into their ranges', async () => {
    const { engine } = await load(desc)
    engine.setSetting(MODE, 12)
    engine.setSetting(DIR, 5)
    expect(engine.settings()).toEqual([8, 1])
    engine.setSetting(MODE, -3)
    engine.setSetting(DIR, -1)
    expect(engine.settings()).toEqual([0, 0])
  })

  it('glides the partials up in Shepard rising and down in Shepard falling, at the speed that SPEED sets', async () => {
    // At SPEED 1 the sweep moves 0.96 octave per second, so near 0.26 s the
    // partials sit a quarter octave above the 20 Hz grid when rising, and
    // three quarters above it (a quarter below) when falling.
    const rising = (await spiral({ mode: 0, speed: 1, seconds: 0.4 })).out
    const falling = (await spiral({ mode: 1, speed: 1, seconds: 0.4 })).out
    expect(gridPower(rising, 0.21, 0.25)).toBeGreaterThan(20 * gridPower(rising, 0.21, 0.75))
    expect(gridPower(falling, 0.21, 0.75)).toBeGreaterThan(20 * gridPower(falling, 0.21, 0.25))
    // At SPEED 0 the sweep moves 0.008 octave per second: the partials stay
    // on the grid.
    const slow = (await spiral({ mode: 0, speed: 0, seconds: 0.4 })).out
    expect(gridPower(slow, 0.21, 0)).toBeGreaterThan(20 * gridPower(slow, 0.21, 0.5))
  })

  it('glides by the Direction setting in Barber pole and in both clusters', async () => {
    for (const mode of [2, 6, 7]) {
      const up = (await spiral({ mode, dir: 1, speed: 1, seconds: 0.4 })).out
      const down = (await spiral({ mode, dir: 0, speed: 1, seconds: 0.4 })).out
      // The root voice of each cluster sits on the same grid as Shepard.
      expect(gridPower(up, 0.21, 0.25), `mode ${mode}`).toBeGreaterThan(5 * gridPower(up, 0.21, 0.75))
      expect(gridPower(down, 0.21, 0.75), `mode ${mode}`).toBeGreaterThan(5 * gridPower(down, 0.21, 0.25))
    }
  })

  it('moves the window center with FREQ, and +1 V on CV moves it as FREQ + 0.2 does', async () => {
    // Shepard rising at SPEED 0: partials at 20 * 2^k Hz. The window center
    // is 32 * 2^(5 * FREQ) Hz, so FREQ 0.2 puts it on 64 Hz and FREQ 0.8 on
    // 512 Hz.
    const low = (await spiral({ freq: 0.2, speed: 0, width: 0, seconds: 0.3 })).out.subarray(SR / 10)
    const high = (await spiral({ freq: 0.8, speed: 0, width: 0, seconds: 0.3 })).out.subarray(SR / 10)
    expect(powerAt(low, 80, SR)).toBeGreaterThan(10 * powerAt(low, 640, SR))
    expect(powerAt(high, 640, SR)).toBeGreaterThan(10 * powerAt(high, 80, SR))
    for (const mode of MODES) {
      const a = (await spiral({ mode, freq: 0.4, cv: ['voltage', { volts: 1 }], seconds: 0.3 })).out
      const b = (await spiral({ mode, freq: 0.6, cv: ['voltage', { volts: 0 }], seconds: 0.3 })).out
      expect(worstDiff(a, b), `mode ${mode}`).toBeLessThan(1e-3)
    }
  })

  it('keeps the window center between 32 Hz and 2 kHz', async () => {
    // Past either end the center stops, so more CV gives the same sound.
    const a = (await spiral({ freq: 1, cv: ['voltage', { volts: 2 }], seconds: 0.2 })).out
    const b = (await spiral({ freq: 1, cv: ['voltage', { volts: 5 }], seconds: 0.2 })).out
    expect(worstDiff(a, b)).toBe(0)
    const c = (await spiral({ freq: 0, cv: ['voltage', { volts: -1 }], seconds: 0.2 })).out
    const d = (await spiral({ freq: 0, cv: ['voltage', { volts: -5 }], seconds: 0.2 })).out
    expect(worstDiff(c, d)).toBe(0)
  })

  it('widens the window with WIDTH in Shepard rising', async () => {
    // FREQ 0.5 puts the center on 181 Hz. The partials at 40 and 640 Hz are
    // about 2 octaves away: outside a 1-octave window (WIDTH 0), inside a
    // 3-octave window (WIDTH 1).
    const far = (out) => powerAt(out, 40, SR) + powerAt(out, 640, SR)
    const narrow = (await spiral({ speed: 0, width: 0, seconds: 0.3 })).out.subarray(SR / 10)
    const wide = (await spiral({ speed: 0, width: 1, seconds: 0.3 })).out.subarray(SR / 10)
    expect(far(wide)).toBeGreaterThan(100 * far(narrow))
  })

  it('picks the pitch class with WIDTH in Tritone explorer', async () => {
    // Pitch class c puts the partials on 20 * 2^(k + c/12) Hz and a tritone
    // above. Class 6 is class 0 with the two sets swapped.
    const at = async (width) => (await spiral({ mode: 5, width, seconds: 0.3 })).out
    const class0 = await at(0)
    // The core truncates WIDTH * 11.99, so aim at the middle of each class.
    const class3 = await at(3.5 / 11.99)
    const class6 = await at(6.5 / 11.99)
    expect(gridPower(class0, 0.15, 0)).toBeGreaterThan(20 * gridPower(class0, 0.15, 0.25))
    expect(gridPower(class3, 0.15, 0.25)).toBeGreaterThan(20 * gridPower(class3, 0.15, 0))
    expect(worstDiff(class0, class6)).toBeLessThan(1e-3)
  })

  it('sets the tempo of the Risset rhythm with WIDTH', async () => {
    // The pulses repeat faster as WIDTH goes up: count the rising edges
    // through 0 V.
    const pulses = async (width) => risingZeroCrossings((await spiral({ mode: 3, width, speed: 0, seconds: 2 })).out)
    const slow = await pulses(0)
    const fast = await pulses(1)
    expect(slow).toBeGreaterThan(0)
    expect(fast).toBeGreaterThan(3 * slow)
  })

  it('spreads the partials with WIDTH in Euler spiral', async () => {
    const a = (await spiral({ mode: 8, width: 0, seconds: 0.3 })).out
    const b = (await spiral({ mode: 8, width: 1, seconds: 0.3 })).out
    expect(worstDiff(a, b)).toBeGreaterThan(0.5)
  })

  it('starts again from mode 0, direction Up and a silent core on reset', async () => {
    const { engine } = await spiral({ mode: 6, dir: 0, button: [[3, 1]], seconds: 0.3 })
    expect(engine.settings()).toEqual([7, 0])
    engine.wm.wm_reset()
    expect(engine.settings()).toEqual([0, 1])
    const after = await spiral({ engine, seconds: 0.3 })
    const fresh = await spiral({ seconds: 0.3 })
    expect(worstDiff(after.out, fresh.out)).toBe(0)
    expect(after.lights.at(-1)).toBe(1)
  })

  it('puts a knob back to its default on a NaN, in every mode', async () => {
    for (const mode of MODES) {
      for (const knob of [FREQ, SPEED, WIDTH]) {
        const { engine } = await load(desc)
        engine.setSetting(MODE, mode)
        const values = { freq: 0.5, speed: 0.4, width: 0.4 }
        const name = ['freq', 'speed', 'width'][knob]
        const run = await spiral({ engine, ...values, seconds: 0.01 })
        engine.setControl(knob, NaN)
        const during = render(engine, 0.2)
        engine.setControl(knob, values[name])
        const after = render(engine, 0.2)
        const ref = await spiral({ mode, ...values, seconds: run.out.length / SR + 0.4 })
        const both = Float32Array.from([...run.out, ...during, ...after])
        expect(worstDiff(both, ref.out), `mode ${mode} knob ${knob}`).toBe(0)
      }
    }
  })

  it('reads a NaN on CV as 0 V, in every mode', async () => {
    for (const mode of MODES) {
      const a = (await spiral({ mode, cv: ['voltage', { volts: NaN }], seconds: 0.2 })).out
      const b = (await spiral({ mode, cv: ['voltage', { volts: 0 }], seconds: 0.2 })).out
      expect(
        a.every((v) => Number.isFinite(v)),
        `mode ${mode}`,
      ).toBe(true)
      expect(worstDiff(a, b), `mode ${mode}`).toBe(0)
    }
  })

  it('stays inside +/-5 V with no NaN in every mode, at every knob and CV extreme', async () => {
    for (const sampleRate of [44100, 48000]) {
      for (const mode of MODES) {
        for (const [freq, volts] of [
          [1, 10],
          [0, -10],
        ]) {
          for (const knob of [0, 1]) {
            const { out } = await spiral({
              mode,
              dir: knob,
              freq,
              speed: knob,
              width: knob,
              cv: ['voltage', { volts }],
              sampleRate,
              seconds: 0.25,
            })
            expect(
              out.every((v) => Number.isFinite(v) && v >= -5 && v <= 5),
              JSON.stringify({ sampleRate, mode, freq, volts, knob }),
            ).toBe(true)
          }
        }
      }
    }
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-flux'))('mod2-flux behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-flux')
  const [FREQ, RATE, CHAR, BUTTON] = [0, 1, 2, 3]
  // Jack indices in the wasm, and the same jacks' places in desc.inputs (the
  // order of renderBlocks' `ins`).
  const [IN1, CV] = [0, 2]
  const [J_IN1, J_CV] = [0, 1]
  const MODE = 0
  const [MODAL, KARPLUS, WHITE, PINK, SH, QUANTUM, DRONE] = [0, 1, 2, 3, 4, 5, 6]
  const MODES = [MODAL, KARPLUS, WHITE, PINK, SH, QUANTUM, DRONE]
  const DEFAULT_KNOBS = [0.5, 0.5, 0.5]

  // Run a fresh module for `seconds`. The knobs, the mode and the sources are
  // set before the first block. `hold` lists [first, end) block ranges with
  // the button down. Returns the audio, both input jacks, the light after
  // each block and the mode after each block.
  async function flux({
    knobs = DEFAULT_KNOBS,
    mode = MODAL,
    trig = null,
    cv = null,
    hold = [],
    bpm = 120,
    seconds = 1,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setBpm(bpm)
    knobs.forEach((v, i) => engine.setControl(i, v))
    engine.setSetting(MODE, mode)
    if (trig) engine.setSource(IN1, trig[0], trig[1])
    if (cv) engine.setSource(CV, cv[0], cv[1])
    const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
    const buttons = Array.from({ length: blocks }, (_, b) => hold.some(([a, e]) => b >= a && b < e))
    const out = new Float32Array(blocks * BLOCK)
    const ins = engine.inputs.map(() => new Float32Array(blocks * BLOCK))
    const lights = []
    const modes = []
    for (let b = 0; b < blocks; b++) {
      engine.setControl(BUTTON, buttons[b] ? 1 : 0)
      out.set(engine.process()[0].buf, b * BLOCK)
      engine.inputs.forEach(({ buf }, j) => ins[j].set(buf, b * BLOCK))
      lights.push(engine.lights()[0])
      modes.push(engine.settings()[MODE])
    }
    return { engine, out, ins, lights, modes, buttons }
  }

  // Blocks in `seconds`, rounded up: the length of a button hold.
  const blocksFor = (seconds, sampleRate = SR) => Math.ceil((seconds * sampleRate) / BLOCK)

  // Number of blinks: rises of the per-block light through 0.5.
  const blinks = (lights) => risingEdges(lights, 0.5).length + (lights[0] >= 0.5 ? 1 : 0)

  // ---- JS copy of sc::FluxCore (FluxCore.h), in 32-bit floats ----

  const AUDIO_FS = f(150000000 / 4096) // kFluxAudioFs
  const MARIMBA = [1, 2.76, 5.4, 8.93, 13.34, 18.64, 24.82, 31.87, 39.81, 48.62, 58.31, 68.88].map(f)
  const BELL = [1, 1.88, 2.83, 3.76, 4.67, 5.52, 6.35, 7.15, 7.93, 8.69, 9.43, 10.15].map(f)
  const [B0, B1, B2, A1, A2] = [0.1518, 0.3036, 0.1518, -0.5765, 0.1838].map(f)

  // sc::OutputLpBiquad (sc_dsp.h).
  function outputLp() {
    let [x1, x2, y1, y2] = [0, 0, 0, 0]
    return (x) => {
      const y = f(f(f(f(f(B0 * x) + f(B1 * x1)) + f(B2 * x2)) - f(A1 * y1)) - f(A2 * y2))
      x2 = x1
      x1 = x
      y2 = y1
      y1 = y
      return y
    }
  }

  // sc::softSat (sc_dsp.h).
  function softSat(x) {
    if (x > 3) return 1
    if (x < -3) return -1
    const x2 = f(x * x)
    return f(f(x * f(27 + x2)) / f(27 + f(9 * x2)))
  }

  function fluxCore() {
    const rng = { state: 0 }
    // FluxCore::rnd01: the next xorshift state's top 24 bits over 2^24.
    // noise1f() steps the same state and maps it to -1..1 instead.
    const next01 = () => {
      let s = rng.state
      s = (s ^ (s << 13)) >>> 0
      s = (s ^ (s >>> 17)) >>> 0
      s = (s ^ (s << 5)) >>> 0
      rng.state = s
      return f((s >>> 8) * f(1 / 16777216))
    }
    const noise = () => noise1f(rng)
    const c = { mode: 0, fired: false }
    let centerFreq, speed, aux
    const resPhase = new Float32Array(12)
    const resVel = new Float32Array(12)
    let resExcitation
    const ks = new Float32Array(4096)
    let ksWrite, ksLast, ksLast2, ksNeedsPluck
    const pinkRows = new Float32Array(6)
    let pinkIndex, pinkSum
    let shValue, shTarget, shPhase
    let lx, ly, lz, quantumOut
    const dronePhase = new Float32Array(16)
    const droneAmps = new Float32Array(16)
    const droneTarget = new Float32Array(16)
    let exciteTimer, pluckTimer, droneTimer
    let dcX1, dcY1, lp1, lp2

    c.reset = () => {
      centerFreq = 440
      speed = 0.5
      aux = 0.5
      rng.state = 0x12345678
      resPhase.fill(0)
      resVel.fill(0)
      resExcitation = 1
      ks.fill(0)
      ksWrite = 0
      ksLast = 0
      ksLast2 = 0
      ksNeedsPluck = true
      pinkRows.fill(0)
      pinkIndex = 0
      pinkSum = 0
      shValue = 0
      shTarget = 0
      shPhase = 0
      lx = f(0.1)
      ly = 0
      lz = 0
      quantumOut = 0
      for (let i = 0; i < 16; i++) {
        dronePhase[i] = 0
        droneAmps[i] = f(f(0.3) + f(f(0.7) * next01()))
        droneTarget[i] = droneAmps[i]
      }
      exciteTimer = 0
      pluckTimer = 0
      droneTimer = 0
      dcX1 = 0
      dcY1 = 0
      lp1 = outputLp()
      lp2 = outputLp()
      c.fired = false
    }

    c.setMode = (m) => {
      if (m >= 7) m = 6
      if (m === c.mode) return
      c.mode = m
      if (m === 0) resExcitation = 1
      if (m === 1) ksNeedsPluck = true
    }

    c.setParams = (hz, s, a) => {
      centerFreq = hz
      speed = s
      aux = a
    }

    c.trigger = () => {
      if (c.mode === 0) resExcitation = f(1.2)
      else if (c.mode === 1) ksNeedsPluck = true
      c.fired = true
    }

    const interval = (base, slope) => f(f(base - f(speed * slope)) * f(0.001))

    function advanceTimers(dt) {
      if (c.mode === 0) {
        exciteTimer = f(exciteTimer + dt)
        if (exciteTimer >= interval(3000, 2700)) {
          resExcitation = f(f(0.7) + f(aux * 0.5))
          exciteTimer = 0
          c.fired = true
        }
      } else if (c.mode === 1) {
        pluckTimer = f(pluckTimer + dt)
        if (pluckTimer >= interval(3500, 3200)) {
          ksNeedsPluck = true
          pluckTimer = 0
          c.fired = true
        }
      } else if (c.mode === 6) {
        droneTimer = f(droneTimer + dt)
        if (droneTimer >= interval(4000, 3500)) {
          droneTimer = 0
          for (let i = 0; i < 16; i++) droneTarget[i] = f(f(0.1) + f(f(0.9) * next01()))
        }
      }
    }

    function modal(dt, fs) {
      let mix = 0
      let excite = 0
      if (resExcitation > f(0.001)) {
        excite = f(noise() * resExcitation)
        resExcitation = f(resExcitation * f(0.994))
      }
      const baseDecay = f(f(0.9985) + f(speed * f(0.0014)))
      for (let i = 0; i < 12; i++) {
        const n = i + 1
        let ratio
        if (aux < 0.25) ratio = n
        else if (aux < 0.5) {
          const inharmonicity = f(f(f(aux - 0.25) * 4) * f(0.001))
          ratio = f(n * f(1 + f(f(inharmonicity * n) * n)))
        } else if (aux < 0.75) {
          const blend = f(f(aux - 0.5) * 4)
          ratio = f(f(n * f(1 - blend)) + f(MARIMBA[i] * blend))
        } else ratio = BELL[i]
        const modeFreq = f(centerFreq * ratio)
        if (modeFreq > f(fs * f(0.45))) continue
        let decay = f(baseDecay - f(i * f(0.0003)))
        if (decay < f(0.99)) decay = f(0.99)
        const phaseInc = f(f(modeFreq * TWO_PI) * dt)
        const exciteGain = f(1 / f(1 + f(i * f(0.4))))
        resVel[i] = f(resVel[i] + f(excite * exciteGain))
        resPhase[i] = f(resPhase[i] + phaseInc)
        if (resPhase[i] > TWO_PI) resPhase[i] = f(resPhase[i] - TWO_PI)
        resVel[i] = f(resVel[i] * decay)
        const modeGain = f(1 / f(1 + f(i * 0.25)))
        mix = f(mix + f(f(resVel[i] * f(Math.sin(resPhase[i]))) * modeGain))
      }
      return f(mix * f(0.35))
    }

    function karplus(dt, fs) {
      if (ksNeedsPluck) {
        let period = Math.trunc(f(fs / centerFreq))
        if (period > 4095) period = 4095
        if (period < 2) period = 2
        const front = Math.trunc(period / 8)
        for (let i = 0; i < period; i++) {
          const env = f(0.5 - f(0.5 * f(Math.cos(f(f(TWO_PI * i) / period)))))
          const impulse = i < front ? f(1 - f(i / f(period / 8))) : 0
          const nz = noise()
          ks[i] = f(f(f(nz * f(0.7)) + f(impulse * f(0.3))) * env)
        }
        ks.fill(0, period)
        ksWrite = period
        ksNeedsPluck = false
        ksLast = 0
        ksLast2 = 0
      }
      let delay = f(fs / centerFreq)
      if (delay > 4094) delay = 4094
      if (delay < 2) delay = 2
      let readPos = f(ksWrite - delay)
      while (readPos < 0) readPos = f(readPos + 4096)
      const i0 = Math.trunc(readPos) & 4095
      const frac = f(readPos - Math.floor(readPos))
      const ym1 = ks[(i0 - 1 + 4096) & 4095]
      const y0 = ks[i0]
      const y1 = ks[(i0 + 1) & 4095]
      const y2 = ks[(i0 + 2) & 4095]
      const c1 = f(0.5 * f(y1 - ym1))
      const c2 = f(f(f(ym1 - f(2.5 * y0)) + f(2 * y1)) - f(0.5 * y2))
      const c3 = f(f(0.5 * f(y2 - ym1)) + f(1.5 * f(y0 - y1)))
      const sample = f(f(f(f(f(f(c3 * frac) + c2) * frac) + c1) * frac) + y0)
      const filterCoef = f(f(0.2) + f(aux * 0.5))
      let filtered = f(f(ksLast * filterCoef) + f(sample * f(1 - filterCoef)))
      const brightness = f(f(0.3) + f(aux * f(0.6)))
      filtered = f(ksLast2 + f(f(filtered - ksLast2) * brightness))
      ksLast2 = filtered
      ksLast = sample
      const feedback = f(f(0.998) - f(f(1 - aux) * f(0.015)))
      ks[ksWrite] = f(filtered * feedback)
      ksWrite = (ksWrite + 1) & 4095
      return f(filtered * f(0.95))
    }

    const white = () => {
      const level = f(f(0.4) + f(aux * f(0.55)))
      return f(noise() * level)
    }

    function pink() {
      const x = pinkIndex + 1
      let zeros = 31 - Math.clz32(x & -x) // __builtin_ctz
      if (zeros >= 6) zeros = 5
      pinkSum = f(pinkSum - pinkRows[zeros])
      pinkRows[zeros] = f(noise() * 0.5)
      pinkSum = f(pinkSum + pinkRows[zeros])
      pinkIndex = (pinkIndex + 1) & 63
      const level = f(0.5 + f(aux * 0.5))
      return f(f(f(pinkSum + f(noise() * 0.5)) * f(0.22)) * level)
    }

    function sampleHold(dt) {
      let rate = f(centerFreq * f(0.05))
      if (rate < 0.5) rate = 0.5
      if (rate > 500) rate = 500
      shPhase = f(shPhase + f(rate * dt))
      if (shPhase >= 1) {
        shPhase = f(shPhase - 1)
        shTarget = noise()
      }
      const slew = f(f(0.01) + f(f(1 - aux) * f(0.99)))
      shValue = f(shValue + f(f(shTarget - shValue) * slew))
      return f(shValue * f(0.95))
    }

    // Lorenz chaos. LorenzCore::step() and the clamps use no libm call, so
    // this copy follows the wasm bit for bit, chaos or not.
    function quantum(dt) {
      const beta = f(8 / 3)
      const stepDt = f(f(f(0.00005) + f(speed * f(0.0006))) * f(AUDIO_FS * dt))
      for (let k = 0; k < 2; k++) {
        const dx = f(10 * f(ly - lx))
        const dy = f(f(lx * f(28 - lz)) - ly)
        const dz = f(f(lx * ly) - f(beta * lz))
        lx = f(lx + f(dx * stepDt))
        ly = f(ly + f(dy * stepDt))
        lz = f(lz + f(dz * stepDt))
        if (![lx, ly, lz].every(Number.isFinite)) [lx, ly, lz] = [f(0.1), 0, 0]
      }
      lx = Math.min(Math.max(lx, -50), 50)
      ly = Math.min(Math.max(ly, -50), 50)
      if (lz > 80) lz = 80
      if (lz < 0) lz = f(0.1)
      const chaos = f(f(f(lx * f(0.7)) + f(ly * f(0.3))) / 25)
      const uncertainty = f(f(noise() * f(0.2)) * aux)
      quantumOut = f(quantumOut + f(f(f(chaos + uncertainty) - quantumOut) * f(0.08)))
      return quantumOut
    }

    function drone(dt, fs) {
      let mix = 0
      for (let i = 0; i < 16; i++) {
        const h = i + 1
        const hz = f(centerFreq * h)
        if (hz > f(fs * f(0.45))) continue
        droneAmps[i] = f(droneAmps[i] + f(f(droneTarget[i] - droneAmps[i]) * f(0.00002)))
        dronePhase[i] = f(dronePhase[i] + f(hz * dt))
        dronePhase[i] = f(dronePhase[i] - Math.floor(dronePhase[i]))
        const baseAmp = f(1 / f(1 + f(f(0.3) * h)))
        mix = f(mix + f(f(f(Math.sin(f(dronePhase[i] * TWO_PI))) * baseAmp) * droneAmps[i]))
      }
      return f(mix * f(0.16))
    }

    c.process = (dt) => {
      const fs = f(1 / dt)
      advanceTimers(dt)
      const m = c.mode
      let x
      if (m === 0) x = modal(dt, fs)
      else if (m === 1) x = karplus(dt, fs)
      else if (m === 2) x = white()
      else if (m === 3) x = pink()
      else if (m === 4) x = sampleHold(dt)
      else if (m === 5) x = quantum(dt)
      else x = drone(dt, fs)
      // DcBlocker, then one low-pass for noise and two for tonal modes.
      const y = f(f(x - dcX1) + f(f(0.998) * dcY1))
      dcX1 = x
      dcY1 = y
      let z = lp1(y)
      if (m < 2 || m > 5) z = lp2(z)
      return softSat(z)
    }

    c.reset()
    return c
  }

  // A plain JS copy of the Rack module's process() (rack-plugins/src/
  // mod2-flux.cpp) around the core copy above. `ins` are the IN1 and CV
  // samples the wasm read, and `buttons` the button per block. Returns the
  // audio volts and the light per sample, and the mode after each block.
  function rackReference({ knobs = DEFAULT_KNOBS, mode = MODAL, ins, buttons, sampleRate }) {
    const dt = f(1 / sampleRate)
    const [freqKnob, rate, char] = knobs.map(f)
    const core = fluxCore()
    const trigger = rackSchmitt()
    let modeParam = mode
    let [btnHeld, btnPrev, longFired] = [0, false, false]
    let ledRemaining = 0
    let light = 0
    const out = new Float64Array(ins[J_IN1].length)
    const lights = new Float64Array(out.length)
    const modes = []
    for (let s = 0; s < out.length; s++) {
      core.setMode(modeParam)
      const level = f(f(freqKnob * 5) + ins[J_CV][s])
      core.setParams(rackClamp(f(32 * f(2 ** level)), 32, 2000), rate, char)
      const btn = buttons[Math.floor(s / BLOCK)]
      let buttonTrig = false
      if (btn) {
        btnHeld = f(btnHeld + dt)
        if (!longFired && btnHeld >= f(0.4)) {
          buttonTrig = true
          longFired = true
        }
      } else {
        if (btnPrev && !longFired) modeParam = (modeParam + 1) % 7
        btnHeld = 0
        longFired = false
      }
      btnPrev = btn
      if (trigger(ins[J_IN1][s]) || buttonTrig) core.trigger()
      const audio = core.process(dt)
      if (core.fired) {
        core.fired = false
        if (f(0.05) > ledRemaining) ledRemaining = f(0.05)
      }
      out[s] = f(audio * 5)
      let led = 0
      if (ledRemaining > 0) {
        ledRemaining = f(ledRemaining - dt)
        led = 1
      }
      light = smoothLight(light, led, dt)
      lights[s] = light
      if (s % BLOCK === BLOCK - 1) modes.push(modeParam)
    }
    return { out, lights, modes }
  }

  it('describes one +/-5 V audio output, a trigger input that starts on the clock, a 1 V/oct input and a mode setting', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['OUT', 'audio', [-5, 5]]])
    // IN2 is unused, so the JSON leaves it out.
    expect(desc.inputs.map((j) => [j.index, j.short, j.kind])).toEqual([
      [IN1, 'IN1', 'trigger'],
      [CV, 'CV', 'voct'],
    ])
    expect(desc.inputs.map(initialSourceKind)).toEqual(['off', 'off'])
    expect(desc.controls.map((c) => c.type)).toEqual(['knob', 'knob', 'knob', 'button'])
    expect(desc.settings.map((s) => [s.index, s.default, s.choices])).toEqual([
      [MODE, 0, ['Modal', 'Karplus', 'White', 'Pink', 'S&H', 'Quantum', 'Drone']],
    ])
    expect(desc.lights.map((l) => l.index)).toEqual([0])
    expect(defaultMonitor(desc.outputs)).toBe(null)
  })

  // The wasm's sinf (Modal, Drone), cosf (the Karplus pluck) and powf (the
  // pitch) can differ from JS Math.sin, Math.cos and 2 ** x in the last bit.
  // Those differences stay small, near 10 uV at worst, so the test allows
  // 1 mV, as the other references do. White, Pink and Quantum do not read
  // the pitch and call no libm function.
  it('matches a JS copy of the Rack module in every mode within 1 mV, at 48000 and 44100 Hz', async () => {
    const H = blocksFor(0.45)
    const cases = [
      // Every mode at the defaults, with the clock on IN1.
      ...MODES.map((mode) => ({ mode, trig: ['clock'] })),
      // Every mode with no trigger, the auto-trigger fast and other knobs.
      ...MODES.map((mode) => ({ mode, knobs: [0.9, 1, 0.1] })),
      ...MODES.map((mode) => ({ mode, knobs: [0.1, 0, 1] })),
      // The four modal tunings: harmonic, piano, marimba and bell.
      ...[0.1, 0.3, 0.6, 0.9].map((c) => ({ mode: MODAL, knobs: [0.4, 1, c], trig: ['clock'] })),
      // Karplus at both ends of the pitch range and of Character.
      { mode: KARPLUS, knobs: [0, 1, 0], trig: ['clock'], bpm: 240 },
      { mode: KARPLUS, knobs: [1, 1, 1], trig: ['clock'], bpm: 240 },
      // CV moves the pitch while the voice plays.
      { mode: KARPLUS, trig: ['clock'], bpm: 300, cv: ['sequence', { notes: '0 7 12 3', octave: -1 }] },
      { mode: MODAL, trig: ['clock'], cv: ['lfo', { rate: 3, level: 1 }] },
      { mode: SH, knobs: [0.8, 0.5, 0.3], cv: ['lfo', { rate: 2, level: 2 }] },
      { mode: DRONE, knobs: [0.3, 1, 0.5], cv: ['lfo', { rate: 0.5, level: 0.5 }] },
      // Two short presses step Modal to Karplus to White; a hold excites.
      {
        mode: MODAL,
        hold: [
          [20, 21],
          [60, 62],
          [100, 100 + H],
        ],
      },
      // A short press, then a hold that plucks Karplus and keeps the mode.
      {
        mode: MODAL,
        knobs: [0.5, 0, 0.5],
        hold: [
          [30, 31],
          [80, 80 + H],
        ],
      },
      // Drone wraps round to Modal.
      { mode: DRONE, hold: [[50, 51]], trig: ['clock'] },
    ]
    for (const sampleRate of [48000, 44100]) {
      for (const c of cases) {
        const r = await flux({ ...c, sampleRate, seconds: c.hold ? 2 : 1 })
        const ref = rackReference({ ...c, ins: r.ins, buttons: r.buttons, sampleRate })
        const label = `${sampleRate} Hz, ${JSON.stringify(c)}`
        expect(worstDiff(r.out, ref.out), label).toBeLessThan(1e-3)
        expect(span(r.out), label).toBeGreaterThan(0.1)
        expect(r.modes, label).toEqual(ref.modes)
        const lightDiff = Math.max(...r.lights.map((l, b) => Math.abs(l - ref.lights[(b + 1) * BLOCK - 1])))
        expect(lightDiff, label).toBeLessThan(1e-6)
      }
    }
  })

  it('follows the Lorenz copy bit for bit for 5 s in Quantum mode, since that mode calls no libm function', async () => {
    // The chaos would turn any last-bit difference into a large one, so an
    // exact match over a long run shows the copy is exact.
    for (const sampleRate of [48000, 44100]) {
      for (const knobs of [DEFAULT_KNOBS, [0.5, 1, 1], [0.5, 0, 0]]) {
        const r = await flux({ mode: QUANTUM, knobs, seconds: 5, sampleRate })
        const ref = rackReference({ mode: QUANTUM, knobs, ins: r.ins, buttons: r.buttons, sampleRate })
        expect(worstDiff(r.out, ref.out), `${sampleRate} Hz, ${knobs}`).toBe(0)
      }
    }
  })

  it('gives seven different sounds across the modes', async () => {
    const outs = []
    for (const mode of MODES) outs.push((await flux({ mode, knobs: [0.5, 1, 0.5], trig: ['clock'] })).out)
    for (let a = 0; a < outs.length; a++) {
      expect(span(outs[a]), `mode ${a}`).toBeGreaterThan(0.5)
      for (let b = a + 1; b < outs.length; b++) {
        expect(worstDiff(outs[a], outs[b]), `modes ${a} and ${b}`).toBeGreaterThan(0.5)
      }
    }
  })

  it('sets the pitch with FREQ, 32 Hz at 0 and one octave for each 0.2, in Drone and harmonic Modal', async () => {
    // Knob 0.4 is 128 Hz and 0.6 is 256 Hz. 256 Hz is the second harmonic of
    // 128 Hz, but 128 Hz is not in a 256 Hz voice. Both modes have partials
    // at whole multiples of the pitch (Modal with CHARACTER below 0.25). The
    // Karplus loop filters shift its pitch a little below the nominal one, so
    // the reference test covers Karplus pitch instead.
    for (const [mode, char] of [
      [DRONE, 0.5],
      [MODAL, 0.1],
    ]) {
      const low = (await flux({ mode, knobs: [0.4, 1, char], seconds: 1 })).out.subarray(SR / 2)
      const high = (await flux({ mode, knobs: [0.6, 1, char], seconds: 1 })).out.subarray(SR / 2)
      expect(powerAt(low, 128, SR), `mode ${mode}`).toBeGreaterThan(100 * powerAt(high, 128, SR))
      expect(powerAt(high, 256, SR), `mode ${mode}`).toBeGreaterThan(100 * powerAt(high, 128, SR))
    }
  })

  it('adds the CV to FREQ at 1 V/oct, sample for sample', async () => {
    for (const mode of [MODAL, KARPLUS, SH, DRONE]) {
      // Knob 0.2 plus 1 V is the same level as knob 0.4: 2 "volts", 128 Hz.
      const byCv = (await flux({ mode, knobs: [0.2, 1, 0.5], cv: ['voltage', { volts: 1 }], trig: ['clock'] })).out
      const byKnob = (await flux({ mode, knobs: [0.4, 1, 0.5], trig: ['clock'] })).out
      expect(worstDiff(byCv, byKnob), `mode ${mode}`).toBe(0)
    }
  })

  it('limits the pitch to 32..2000 Hz, so CV beyond either end changes nothing', async () => {
    for (const mode of [KARPLUS, DRONE]) {
      const top = (await flux({ mode, knobs: [1, 1, 0.5], cv: ['voltage', { volts: 1 }] })).out
      const over = (await flux({ mode, knobs: [1, 1, 0.5], cv: ['voltage', { volts: 10 }] })).out
      expect(worstDiff(top, over), `mode ${mode}`).toBe(0)
      const bottom = (await flux({ mode, knobs: [0, 1, 0.5] })).out
      const under = (await flux({ mode, knobs: [0, 1, 0.5], cv: ['voltage', { volts: -5 }] })).out
      expect(worstDiff(bottom, under), `mode ${mode}`).toBe(0)
    }
  })

  it('fires Modal and Karplus on their own, faster as RATE goes up, and blinks the LED each time', async () => {
    // Intervals: Modal 3 s at RATE 0 and 0.3 s at RATE 1; Karplus 3.5 s and
    // 0.3 s. No trigger on IN1.
    for (const mode of [MODAL, KARPLUS]) {
      const fast = await flux({ mode, knobs: [0.5, 1, 0.5], seconds: 3.1 })
      const slow = await flux({ mode, knobs: [0.5, 0, 0.5], seconds: 3.1 })
      expect(blinks(fast.lights), `mode ${mode}`).toBe(10)
      expect(blinks(slow.lights), `mode ${mode}`).toBe(mode === MODAL ? 1 : 0)
    }
    // Drone's timer changes the harmonic balance but does not blink.
    expect(blinks((await flux({ mode: DRONE, knobs: [0.5, 1, 0.5], seconds: 3 })).lights)).toBe(0)
  })

  it('runs the Lorenz chaos faster as RATE goes up in Quantum mode', async () => {
    const fast = (await flux({ mode: QUANTUM, knobs: [0.5, 1, 0], seconds: 2 })).out
    const slow = (await flux({ mode: QUANTUM, knobs: [0.5, 0, 0], seconds: 2 })).out
    expect(travel(fast)).toBeGreaterThan(5 * travel(slow))
  })

  it('changes the sound with CHARACTER in each mode but Drone, which ignores it', async () => {
    for (const mode of MODES) {
      const a = (await flux({ mode, knobs: [0.5, 1, 0], trig: ['clock'] })).out
      const b = (await flux({ mode, knobs: [0.5, 1, 1], trig: ['clock'] })).out
      if (mode === DRONE) expect(worstDiff(a, b)).toBe(0)
      else expect(worstDiff(a, b), `mode ${mode}`).toBeGreaterThan(0.1)
    }
    // White gets louder: its level goes from 0.4 to 0.95, the same noise
    // each time. The soft saturator squeezes the loud end a little, so the
    // RMS ratio lands a little under 0.95 / 0.4. S&H gets smoother.
    const rms = (xs) => Math.sqrt(energy(xs) / xs.length)
    const white = async (c) => rms((await flux({ mode: WHITE, knobs: [0.5, 0.5, c] })).out)
    const louder = (await white(1)) / (await white(0))
    expect(louder).toBeGreaterThan(2)
    expect(louder).toBeLessThan(0.95 / 0.4)
    // S&H at CHARACTER 0 jumps to each new value at once; at 1 it slews
    // there. Measure the largest change from one sample to the next.
    const steepest = async (c) => {
      const out = (await flux({ mode: SH, knobs: [1, 0.5, c] })).out
      return Math.max(...out.subarray(1).map((v, i) => Math.abs(v - out[i])))
    }
    expect(await steepest(0)).toBeGreaterThan(10 * (await steepest(1)))
  })

  it('makes Pink darker than White', async () => {
    // The share of the energy that passes a one-pole low-pass near 200 Hz.
    const lowShare = async (mode) => {
      const out = (await flux({ mode, seconds: 2 })).out
      let y = 0
      const low = out.map((v) => (y += (v - y) * 0.026))
      return energy(low) / energy(out)
    }
    expect(await lowShare(PINK)).toBeGreaterThan(3 * (await lowShare(WHITE)))
  })

  it('steps the mode on each short press, wrapping after Drone, and reads it back as the setting', async () => {
    const hold = Array.from({ length: 7 }, (_, i) => [10 + 10 * i, 11 + 10 * i])
    const { modes } = await flux({ hold, seconds: 0.5 })
    // The press is down for block 10; its release steps the mode in block 11.
    expect(modes[10]).toBe(MODAL)
    for (let i = 0; i < 7; i++) expect(modes[11 + 10 * i], `press ${i}`).toBe((i + 1) % 7)
  })

  it('excites or plucks on a 0.4 s hold and keeps the mode', async () => {
    const H = blocksFor(0.45)
    for (const mode of [MODAL, KARPLUS, WHITE]) {
      // RATE 0: no auto-trigger inside 2 s, only the start-up excite.
      const held = await flux({ mode, knobs: [0.5, 0, 0.5], hold: [[50, 50 + H]], seconds: 2 })
      expect(
        held.modes.every((m) => m === mode),
        `mode ${mode}`,
      ).toBe(true)
      // The LED blinks once, 0.4 s into the hold.
      const at = Math.ceil((0.4 * SR) / BLOCK)
      expect(blinks(held.lights.slice(40)), `mode ${mode}`).toBe(1)
      expect(held.lights[50 + at], `mode ${mode}`).toBeGreaterThan(0.5)
      expect(held.lights[50 + at - 2], `mode ${mode}`).toBeLessThan(0.5)
      if (mode !== WHITE) {
        // The excite or pluck sounds: louder after the hold than before it.
        const plain = (await flux({ mode, knobs: [0.5, 0, 0.5], seconds: 2 })).out
        const after = (o) => energy(o.subarray((50 + at) * BLOCK, (50 + at) * BLOCK + SR / 4))
        expect(after(held.out), `mode ${mode}`).toBeGreaterThan(10 * after(plain) + 1)
      }
    }
  })

  it('sets the mode from the setting, and clamps it to 0..6', async () => {
    const { engine } = await load(desc)
    for (const [v, want] of [
      [3, 3],
      [6, 6],
      [9, 6],
      [-1, 0],
    ]) {
      engine.setSetting(MODE, v)
      engine.process()
      expect(engine.settings()[MODE], `setting ${v}`).toBe(want)
    }
    // A setting sent mid-run plays the same as a module that started there.
    engine.wm.wm_reset()
    engine.setSetting(MODE, PINK)
    const set = render(engine, 0.5)
    const fresh = (await flux({ mode: PINK, seconds: 0.5 })).out
    expect(worstDiff(set, fresh)).toBe(0)
  })

  it('excites on 1 V at IN1, not 0.9 V, and needs the input to fall to 0.1 V first, in every mode', async () => {
    for (const mode of [WHITE, MODAL]) {
      // RATE 0 keeps the timers quiet for the 2.4 s of this test.
      const { engine } = await flux({ mode, knobs: [0.5, 0, 0.5], trig: ['voltage', { volts: 0 }], seconds: 0.1 })
      const blinksAt = (volts) => {
        engine.setSource(IN1, 'voltage', { volts })
        const lights = []
        for (let b = 0; b < blocksFor(0.4); b++) {
          engine.process()
          lights.push(engine.lights()[0])
        }
        return blinks(lights)
      }
      expect(blinksAt(0.9), `mode ${mode}`).toBe(0)
      expect(blinksAt(1), `mode ${mode}`).toBe(1)
      expect(blinksAt(0.5), `mode ${mode}`).toBe(0)
      expect(blinksAt(1), `mode ${mode}`).toBe(0)
      expect(blinksAt(0.1), `mode ${mode}`).toBe(0)
      expect(blinksAt(1), `mode ${mode}`).toBe(1)
    }
  })

  it('blinks the LED for 50 ms on each clock trigger, and stays dark in the noise modes with IN1 off', async () => {
    const { lights } = await flux({ mode: WHITE, trig: ['clock'], seconds: 2.1 })
    // 120 BPM: a clock pulse every 0.5 s, from 0. The pulse at 0 does not
    // fire: like Rack's, the trigger starts uninitialized, and its first
    // input only sets its state. So the LED blinks at 0.5, 1, 1.5 and 2 s.
    expect(blinks(lights)).toBe(4)
    // A 50 ms pulse (18.75 blocks) holds the light at 1 for 18 or 19 blocks.
    const first = lights.indexOf(1)
    expect(first).toBe(Math.floor((0.5 * SR) / BLOCK))
    const on = lights.slice(first).findIndex((l) => l !== 1)
    expect(on).toBeGreaterThanOrEqual(18)
    expect(on).toBeLessThanOrEqual(19)
    for (const mode of [WHITE, PINK, SH, QUANTUM, DRONE]) {
      expect(
        (await flux({ mode, seconds: 1 })).lights.every((l) => l === 0),
        `mode ${mode}`,
      ).toBe(true)
    }
  })

  it('goes back to Modal and plays as a fresh module after wm_reset', async () => {
    const { engine } = await flux({ mode: KARPLUS, knobs: [0.3, 0.7, 0.2], trig: ['clock'], seconds: 0.7 })
    engine.setControl(BUTTON, 1)
    engine.process()
    engine.setControl(BUTTON, 0)
    engine.setSource(IN1, 'off')
    engine.wm.wm_reset()
    expect(engine.settings()[MODE]).toBe(MODAL)
    expect(engine.lights()[0]).toBe(0)
    const after = render(engine, 1)
    const fresh = (await flux({ knobs: [0.3, 0.7, 0.2], seconds: 1 })).out
    expect(worstDiff(after, fresh)).toBe(0)
  })

  it('plays the default sound after a NaN on each knob, in every mode', async () => {
    // Rack never holds a NaN param, so the glue puts the knob back to its
    // default. Without that, a NaN pitch would stay in the Karplus delay and
    // the resonator phases for good.
    for (const mode of MODES) {
      const base = (await flux({ mode, trig: ['clock'], seconds: 0.6 })).out
      for (const k of [FREQ, RATE, CHAR]) {
        const knobs = [...DEFAULT_KNOBS]
        knobs[k] = NaN
        const out = (await flux({ mode, knobs, trig: ['clock'], seconds: 0.6 })).out
        expect(worstDiff(out, base), `mode ${mode}, knob ${k}`).toBe(0)
      }
    }
  })

  it('reads a NaN on CV as 2000 Hz, as Rack clamp() does, and recovers', async () => {
    for (const mode of [MODAL, KARPLUS, DRONE]) {
      const top = (await flux({ mode, knobs: [1, 1, 0.5], cv: ['voltage', { volts: 10 }], seconds: 0.5 })).out
      const r = await flux({ mode, knobs: [1, 1, 0.5], cv: ['voltage', { volts: NaN }], seconds: 0.5 })
      expect(worstDiff(r.out, top), `mode ${mode}`).toBe(0)
      r.engine.setSource(CV, 'voltage', { volts: -2 })
      const after = render(r.engine, 1)
      expect(after.every(Number.isFinite), `mode ${mode}`).toBe(true)
      expect(span(after), `mode ${mode}`).toBeGreaterThan(0.1)
    }
  })

  // The core's soft saturator can round to 1 plus one float step, so the
  // output can reach 5 V plus about 0.5 uV, in Rack too. The test allows
  // 1 uV over the range for that.
  it('stays inside +/-5 V with no NaN in every mode at every knob and CV extreme', async () => {
    for (const sampleRate of [44100, 48000]) {
      for (const mode of MODES) {
        for (const freq of [0, 1]) {
          for (const rate of [0, 1]) {
            for (const char of [0, 1]) {
              for (const volts of [-5, 10]) {
                const c = { mode, knobs: [freq, rate, char], cv: ['voltage', { volts }] }
                const { out } = await flux({ ...c, trig: ['clock'], bpm: 480, seconds: 0.5, sampleRate })
                expect(
                  out.every((v) => Number.isFinite(v) && Math.abs(v) <= 5 + 1e-6),
                  JSON.stringify({ sampleRate, ...c }),
                ).toBe(true)
              }
            }
          }
        }
      }
    }
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-tides'))('mod2-tides behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-tides')
  const [SHAPE, SLOPE, FREQ, MODE] = [0, 1, 2, 3]
  const [OUTPUT_MODE, RAMP_MODE, RANGE, SMOOTH_FROM] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const [GATES, AMPLITUDES, PHASES, FREQUENCIES] = [0, 1, 2, 3]
  const [AD, LOOPING] = [0, 1]

  // One loaded web module with settings, knobs and sources applied.
  async function tides({ settings = {}, knobs = {}, sources = {}, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    for (const [i, v] of Object.entries(settings)) engine.setSetting(Number(i), v)
    for (const [i, v] of Object.entries(knobs)) engine.setControl(Number(i), v)
    for (const [i, [kind, params]] of Object.entries(sources)) engine.setSource(Number(i), kind, params)
    return engine
  }

  it('starts as the firmware boots: Amplitudes, Looping, Audio', async () => {
    const engine = await tides()
    expect(engine.settings().slice(0, 3)).toEqual([AMPLITUDES, LOOPING, 1])
  })

  it('steps the output mode with the button and wraps after Frequencies', async () => {
    const engine = await tides()
    engine.process()
    const seen = []
    for (let i = 0; i < 4; i++) {
      pressButton(engine, MODE)
      engine.process()
      seen.push(engine.settings()[OUTPUT_MODE])
      // One block with the button up, so the next press is a new edge.
      engine.process()
    }
    expect(seen).toEqual([PHASES, FREQUENCIES, GATES, AMPLITUDES])
  })

  // The knob spans 20 to 2000 Hz, so its middle is 1010 Hz.
  it('loops at the knob frequency, and at twice that for +1 V on CV', async () => {
    for (const sampleRate of [44100, 48000]) {
      const f0 = risingZeroCrossings(render(await tides({ sampleRate }), 1))
      const f1 = risingZeroCrossings(
        render(await tides({ sampleRate, sources: { [CV]: ['voltage', { volts: 1 }] } }), 1),
      )
      expect(Math.abs(f0 - 1010), `${sampleRate} Hz`).toBeLessThan(15)
      expect(f1 / f0, `${sampleRate} Hz`).toBeCloseTo(2, 1)
    }
  })

  it('reads the knob in Hz at both ends', async () => {
    const low = risingZeroCrossings(render(await tides({ knobs: { [FREQ]: 20 } }), 2)) / 2
    const high = risingZeroCrossings(render(await tides({ knobs: { [FREQ]: 2000 } }), 1))
    expect(Math.abs(low - 20)).toBeLessThan(1.5)
    expect(Math.abs(high - 2000)).toBeLessThan(30)
  })

  it('divides the frequency by 128 in the Control range', async () => {
    // 1010 Hz / 128 = 7.89 Hz: about 32 cycles in 4 s.
    const cycles = risingZeroCrossings(render(await tides({ settings: { [RANGE]: 0 } }), 4))
    expect(cycles).toBeGreaterThanOrEqual(30)
    expect(cycles).toBeLessThanOrEqual(33)
  })

  it('gives a different wave in each output mode, inside +/-5 V', async () => {
    const outs = []
    for (const mode of [GATES, AMPLITUDES, PHASES, FREQUENCIES]) {
      const out = render(await tides({ settings: { [OUTPUT_MODE]: mode } }), 0.5)
      expect(
        out.every((v) => Number.isFinite(v) && Math.abs(v) <= 5),
        `mode ${mode}`,
      ).toBe(true)
      expect(span(out), `mode ${mode}`).toBeGreaterThan(1)
      outs.push(out)
    }
    for (let a = 0; a < 4; a++) {
      for (let b = a + 1; b < 4; b++) expect(worstDiff(outs[a], outs[b]), `modes ${a} and ${b}`).toBeGreaterThan(0.5)
    }
  })

  // TidesCore.h: the Frequencies shift picks row 14 of the library's ratio
  // table (tides2/poly_slope_generator), the C-E-G-C chord: 1, 81/64, 3/2
  // and 2 times the knob frequency. Amplitudes taps the one shaped slope,
  // which has odd harmonics only.
  it('plays a C-E-G-C chord in the Frequencies output mode, and one pitch in Amplitudes', async () => {
    const hz = 200
    const run = async (mode) => render(await tides({ settings: { [OUTPUT_MODE]: mode }, knobs: { [FREQ]: hz } }), 2)
    const chord = await run(FREQUENCIES)
    const single = await run(AMPLITUDES)
    const share = (out, ratio) => powerAt(out, hz * ratio, SR) / powerAt(out, hz, SR)
    expect(share(chord, 3 / 2)).toBeGreaterThan(0.2)
    expect(share(chord, 2)).toBeGreaterThan(0.2)
    // The third is the weakest voice of the mix, but it is there.
    expect(share(chord, 81 / 64)).toBeGreaterThan(0.005)
    for (const ratio of [81 / 64, 3 / 2, 2]) expect(share(single, ratio), `single, ratio ${ratio}`).toBeLessThan(0.0005)
  })

  it('holds the slope up while the gate is high in the AR ramp mode', async () => {
    const AR = 2
    const engine = await tides({
      settings: { [RAMP_MODE]: AR },
      knobs: { [FREQ]: 20 },
      sources: { [IN1]: ['voltage', { volts: 0 }] },
    })
    render(engine, 0.25)
    const low = mean(render(engine, 0.1))
    engine.setSource(IN1, 'voltage', { volts: 5 })
    render(engine, 0.25)
    const held = render(engine, 0.1)
    expect(span(held)).toBeLessThan(0.01)
    expect(mean(held) - low).toBeGreaterThan(2)
    engine.setSource(IN1, 'voltage', { volts: 0 })
    render(engine, 0.25)
    expect(Math.abs(mean(render(engine, 0.1)) - low)).toBeLessThan(0.01)
  })

  it('makes one slope for each trigger in the AD ramp mode', async () => {
    // 20 Hz: one slope lasts 50 ms.
    const engine = await tides({
      settings: { [RAMP_MODE]: AD },
      knobs: { [FREQ]: 20 },
      sources: { [IN1]: ['trigger'] },
    })
    // The generator runs one slope when it starts. Let it end first.
    render(engine, 0.25)
    const idle = render(engine, 0.25)
    expect(span(idle)).toBeLessThan(0.01)
    engine.fire(IN1)
    const slope = render(engine, 0.1)
    expect(span(slope)).toBeGreaterThan(2)
    const after = render(engine, 0.25)
    expect(span(after.subarray(after.length / 2))).toBeLessThan(0.01)
  })

  it('holds smoothness at 0.5 unless the Smoothness setting reads IN2', async () => {
    const run = async (from, volts) =>
      render(await tides({ settings: { [SMOOTH_FROM]: from }, sources: { [IN2]: ['voltage', { volts }] } }), 0.25)
    // Fixed: the voltage on IN2 changes nothing.
    expect(worstDiff(await run(0, 0), await run(0, 10))).toBe(0)
    // From IN2: 5 V is smoothness 0.5, the same as the fixed value.
    expect(worstDiff(await run(1, 5), await run(0, 0))).toBeLessThan(1e-3)
    // 0 V smooths the wave (a low-pass), 10 V folds it: both differ from 5 V.
    expect(worstDiff(await run(1, 0), await run(1, 5))).toBeGreaterThan(0.2)
    expect(worstDiff(await run(1, 10), await run(1, 5))).toBeGreaterThan(0.2)
  })

  it('shows the output level on the LED', async () => {
    const engine = await tides()
    render(engine, 0.1)
    expect(engine.lights()[0]).toBeGreaterThan(0.2)
    expect(engine.lights()[0]).toBeLessThanOrEqual(1)
  })

  it('stays inside +/-5 V with no NaN at every knob, mode and CV extreme', async () => {
    for (const mode of [GATES, AMPLITUDES, PHASES, FREQUENCIES]) {
      for (const ramp of [0, 1, 2]) {
        for (const range of [0, 1]) {
          for (const k of [0, 1]) {
            for (const volts of [-5, 10]) {
              const c = { mode, ramp, range, k, volts }
              const engine = await tides({
                settings: { [OUTPUT_MODE]: mode, [RAMP_MODE]: ramp, [RANGE]: range, [SMOOTH_FROM]: 1 },
                knobs: { [SHAPE]: k, [SLOPE]: k, [FREQ]: k ? 2000 : 20 },
                sources: { [IN1]: ['clock'], [IN2]: ['voltage', { volts }], [CV]: ['voltage', { volts }] },
              })
              const out = render(engine, 0.25)
              expect(
                out.every((v) => Number.isFinite(v) && Math.abs(v) <= 5),
                JSON.stringify(c),
              ).toBe(true)
            }
          }
        }
      }
    }
  })

  it('makes no sound change from a NaN on CV after the NaN is gone', async () => {
    const engine = await tides({ sources: { [CV]: ['voltage', { volts: NaN }] } })
    const during = render(engine, 0.1)
    expect(during.every(Number.isFinite)).toBe(true)
    engine.setSource(CV, 'off')
    const after = risingZeroCrossings(render(engine, 1))
    expect(Math.abs(after - 1010)).toBeLessThan(15)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-braids'))('mod2-braids behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-braids')
  const [TIMBRE, MORPH, PITCH, NEXT] = [0, 1, 2, 3]
  const [ENGINE, TRIGGER_JACK] = [0, 1]
  const [IN1, CV] = [0, 2]
  // Engine numbers (braids::MacroOscillatorShape).
  const [CSAW, SINE_TRIANGLE, VOWEL, KICK, QUESTION_MARK] = [0, 3, 22, 34, 47]
  const [FREE_RUN, ENVELOPE] = [0, 1]
  // MIDI note 44, the middle of the pitch knob: 440 Hz * 2^((44 - 69) / 12).
  const NOTE_44_HZ = 103.83

  // One loaded web module with settings, knobs and sources applied.
  async function braids({ settings = {}, knobs = {}, sources = {}, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    for (const [i, v] of Object.entries(settings)) engine.setSetting(Number(i), v)
    for (const [i, v] of Object.entries(knobs)) engine.setControl(Number(i), v)
    for (const [i, [kind, params]] of Object.entries(sources)) engine.setSource(Number(i), kind, params)
    return engine
  }

  it('lists all 48 engines and starts on the first, free-running', async () => {
    expect(desc.settings[ENGINE].choices).toHaveLength(48)
    const engine = await braids()
    expect(engine.settings()).toEqual([CSAW, FREE_RUN])
  })

  it('steps the engine with the button, and wraps after the last engine', async () => {
    const engine = await braids()
    engine.process()
    pressButton(engine, NEXT)
    engine.process()
    expect(engine.settings()[ENGINE]).toBe(1)
    engine.process()
    engine.setSetting(ENGINE, QUESTION_MARK)
    pressButton(engine, NEXT)
    engine.process()
    expect(engine.settings()[ENGINE]).toBe(CSAW)
  })

  // The sine end of the Sine-triangle engine has one rising zero crossing
  // per cycle.
  const sine = { settings: { [ENGINE]: SINE_TRIANGLE }, knobs: { [TIMBRE]: 0, [MORPH]: 0 } }

  it('plays MIDI note 44 at the middle of the pitch knob, at any sample rate', async () => {
    for (const sampleRate of [44100, 48000, 96000]) {
      const hz = risingZeroCrossings(render(await braids({ ...sine, sampleRate }), 2)) / 2
      expect(Math.abs(hz - NOTE_44_HZ), `${sampleRate} Hz`).toBeLessThan(1.5)
    }
  })

  it('spans MIDI notes 24 to 64 on the pitch knob, and doubles the pitch for +1 V on CV', async () => {
    const hz = async (note, volts = 0) => {
      const engine = await braids({
        ...sine,
        knobs: { ...sine.knobs, [PITCH]: note },
        sources: { [CV]: ['voltage', { volts }] },
      })
      return risingZeroCrossings(render(engine, 2)) / 2
    }
    expect(Math.abs((await hz(24)) - 32.7)).toBeLessThan(1)
    expect(Math.abs((await hz(64)) - 329.63)).toBeLessThan(4)
    expect((await hz(44, 1)) / (await hz(44))).toBeCloseTo(2, 1)
  })

  it('changes the sound with Timbre and with Morph', async () => {
    const run = async (knobs) => render(await braids({ knobs }), 0.25)
    const base = await run({})
    expect(worstDiff(await run({ [TIMBRE]: 1 }), base)).toBeGreaterThan(0.5)
    expect(worstDiff(await run({ [MORPH]: 1 }), base)).toBeGreaterThan(0.5)
  })

  it('keeps a percussive engine silent until a trigger strikes it', async () => {
    const engine = await braids({ settings: { [ENGINE]: KICK }, sources: { [IN1]: ['trigger'] } })
    // The oscillator strikes once when it starts, in Rack too. Let that end.
    render(engine, 3)
    expect(span(render(engine, 0.25))).toBeLessThan(0.05)
    engine.fire(IN1)
    expect(span(render(engine, 0.1))).toBeGreaterThan(1)
    // The kick decays by itself.
    render(engine, 3)
    expect(span(render(engine, 0.1))).toBeLessThan(0.05)
  })

  // BraidsCore.h: engines 28..36 (Plucked to Snare), 45 and 46 get no
  // envelope; the engines beside them (27, 37, 44, 47) are continuous. With
  // the Trigger jack setting on Envelope and the gate low, the envelope stays
  // shut, so a continuous engine gives exactly 0 V and the others do not.
  it('puts the envelope on the continuous engines only', async () => {
    const shut = async (shape) => {
      const engine = await braids({
        settings: { [ENGINE]: shape, [TRIGGER_JACK]: ENVELOPE },
        sources: { [IN1]: ['trigger'] },
      })
      return span(render(engine, 0.25)) === 0
    }
    for (const shape of [27, 37, 44, QUESTION_MARK]) expect(await shut(shape), `engine ${shape}`).toBe(true)
    for (const shape of [28, 29, 30, 31, 35, 45, 46]) expect(await shut(shape), `engine ${shape}`).toBe(false)
  })

  // A struck engine sounds at full level at once. The envelope would hold a
  // continuous engine under 10 % in the first 5 ms (7 blocks of 32 samples,
  // 0.01 a block).
  it('strikes the last struck engine, Snare, at full level on a trigger', async () => {
    const first5ms = async (shape) => {
      const engine = await braids({
        settings: { [ENGINE]: shape, [TRIGGER_JACK]: ENVELOPE },
        sources: { [IN1]: ['trigger'] },
      })
      // Let the strike at the start end.
      render(engine, 3)
      engine.fire(IN1)
      return span(render(engine, 0.005))
    }
    expect(await first5ms(36)).toBeGreaterThan(2)
    expect(await first5ms(37)).toBeLessThan(1)
  })

  it('lets a continuous engine drone with the Trigger jack setting on Free-run', async () => {
    const engine = await braids()
    expect(span(render(engine, 0.25))).toBeGreaterThan(2)
  })

  it('opens and closes a continuous engine with the gate when the setting is Envelope', async () => {
    const engine = await braids({
      settings: { [TRIGGER_JACK]: ENVELOPE },
      sources: { [IN1]: ['voltage', { volts: 0 }] },
    })
    expect(span(render(engine, 0.25))).toBe(0)
    engine.setSource(IN1, 'voltage', { volts: 5 })
    // Attack: 100 blocks of 32 samples, about 67 ms at 48 kHz.
    const attack = render(engine, 0.2)
    expect(span(attack.subarray(0, 480))).toBeLessThan(span(attack.subarray(attack.length - 480)))
    expect(span(attack.subarray(attack.length - 480))).toBeGreaterThan(2)
    engine.setSource(IN1, 'voltage', { volts: 0 })
    // Release: 1000 blocks, about 670 ms. Half-way it is still open.
    const release = render(engine, 0.33)
    expect(span(release.subarray(release.length - 480))).toBeGreaterThan(0.5)
    render(engine, 0.5)
    expect(span(render(engine, 0.1))).toBe(0)
  })

  it('gates the vowel engines from IN1', async () => {
    const engine = await braids({ settings: { [ENGINE]: VOWEL }, sources: { [IN1]: ['voltage', { volts: 5 }] } })
    const open = render(engine, 0.25)
    expect(span(open)).toBeGreaterThan(1)
    expect(open.every(Number.isFinite)).toBe(true)
  })

  it('lights the LED while the gate is high', async () => {
    const engine = await braids({ sources: { [IN1]: ['voltage', { volts: 5 }] } })
    render(engine, 0.05)
    expect(engine.lights()[0]).toBe(1)
    engine.setSource(IN1, 'voltage', { volts: 0 })
    render(engine, 0.5)
    expect(engine.lights()[0]).toBeLessThan(0.01)
  })

  it('stays inside +/-5 V with no NaN in every engine at the knob and CV extremes', async () => {
    for (let shape = 0; shape < 48; shape++) {
      for (const k of [0, 1]) {
        for (const volts of [-5, 10]) {
          const engine = await braids({
            settings: { [ENGINE]: shape, [TRIGGER_JACK]: k },
            knobs: { [TIMBRE]: k, [MORPH]: 1 - k, [PITCH]: k ? 64 : 24 },
            sources: { [IN1]: ['clock'], [CV]: ['voltage', { volts }] },
          })
          engine.setBpm(480)
          const out = render(engine, 0.25)
          expect(
            out.every((v) => Number.isFinite(v) && Math.abs(v) <= 5),
            JSON.stringify({ shape, k, volts }),
          ).toBe(true)
        }
      }
    }
  })

  it('sounds in every engine when a clock strikes it', async () => {
    const silent = []
    for (let shape = 0; shape < 48; shape++) {
      const engine = await braids({ settings: { [ENGINE]: shape }, sources: { [IN1]: ['clock'] } })
      if (span(render(engine, 1.5)) < 0.1) silent.push(desc.settings[ENGINE].choices[shape])
    }
    expect(silent).toEqual([])
  })

  it('takes a NaN on CV with no NaN on OUT, and plays on after it', async () => {
    const engine = await braids({ ...sine, sources: { [CV]: ['voltage', { volts: NaN }] } })
    expect(render(engine, 0.1).every(Number.isFinite)).toBe(true)
    engine.setSource(CV, 'off')
    // The first cycles after the change are not whole cycles of the new pitch.
    render(engine, 0.5)
    const hz = risingZeroCrossings(render(engine, 2)) / 2
    expect(Math.abs(hz - NOTE_44_HZ)).toBeLessThan(1.5)
  })
})

// ---- MOD2 effects -----------------------------------------------------------
//
// An effect reads audio on the CV jack. The bench's audio source feeds it: a
// steady sine here, so that a change in level comes only from the effect.

describe.runIf(modules.some((m) => m.slug === 'mod2-tremolo'))('mod2-tremolo behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-tremolo')
  const [RATE, DEPTH, MIX, SHAPE] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const steady = ['audio', { wave: 2, pitch: 440, level: 5, mode: 0 }]

  async function tremolo({ rate = 0.5, depth = 0.5, mix = 1, presses = 0, clock = false, bpm = 120 } = {}) {
    const { engine } = await load(desc)
    engine.setBpm(bpm)
    engine.setControl(RATE, rate)
    engine.setControl(DEPTH, depth)
    engine.setControl(MIX, mix)
    engine.setSource(CV, ...steady)
    if (clock) engine.setSource(IN1, 'clock')
    // Each press cycles the shape: Sine, Triangle, Square, Ramp. The button's
    // trigger must see the button up for one block before the first press.
    engine.process()
    for (let i = 0; i < presses; i++) {
      engine.setControl(SHAPE, 1)
      engine.process()
      engine.setControl(SHAPE, 0)
      engine.process()
    }
    return engine
  }

  // LFO cycles per second, from the LED after each block.
  function ledHz(engine, seconds) {
    const led = renderBlocks(engine, seconds).lights.map((l) => l[0])
    return risingEdges(led, 0.5).length / seconds
  }

  it('starts with the audio source on the CV jack', () => {
    const jack = desc.inputs.find((j) => j.index === CV)
    expect(initialSourceKind(jack)).toBe('audio')
  })

  it('passes the input with no change at depth 0', async () => {
    const engine = await tremolo({ depth: 0 })
    // The depth smoother starts at the core's default, so let it settle.
    renderJacks(engine, 1)
    const r = renderJacks(engine, 1)
    expect(span(r.ins[CV])).toBeGreaterThan(9.9)
    expect(worstDiff(r.outs[0], r.ins[CV])).toBeLessThan(1e-3)
  })

  it('passes the input with no change at mix 0, at full depth', async () => {
    const engine = await tremolo({ depth: 1, mix: 0 })
    renderJacks(engine, 1)
    const r = renderJacks(engine, 1)
    expect(span(r.ins[CV])).toBeGreaterThan(9.9)
    expect(worstDiff(r.outs[0], r.ins[CV])).toBeLessThan(1e-3)
  })

  it('chops the input to silence for half of each cycle with the square shape at full depth', async () => {
    const engine = await tremolo({ depth: 1, presses: 2 })
    render(engine, 1)
    const out = render(engine, 4)
    // The peak of each 10 ms window: 440 Hz has more than four cycles in it.
    const win = 480
    const peaks = []
    for (let i = 0; i + win <= out.length; i += win) peaks.push(Math.max(...out.subarray(i, i + win).map(Math.abs)))
    const quiet = peaks.filter((p) => p < 0.25).length / peaks.length
    const loud = peaks.filter((p) => p > 4.5).length / peaks.length
    expect(quiet).toBeGreaterThan(0.35)
    expect(loud).toBeGreaterThan(0.35)
  })

  it('runs free at the rate of the knob: 0.1 Hz times 300 to the power of the knob', async () => {
    const engine = await tremolo({ rate: 1 })
    render(engine, 1)
    expect(Math.abs(ledHz(engine, 4) - 30)).toBeLessThan(1)
  })

  it('runs free at 1.73 Hz with the knob at the middle', async () => {
    const engine = await tremolo({ rate: 0.5 })
    render(engine, 1)
    // 0.1 * 300 ** 0.5 = 1.732 Hz: 34 or 35 cycles in 20 s.
    expect(Math.abs(ledHz(engine, 20) - 1.732)).toBeLessThan(0.06)
  })

  it('keeps the clock when the tempo falls to a third', async () => {
    const engine = await tremolo({ rate: 0.5, clock: true })
    render(engine, 2)
    // The next tick comes after three old periods, inside the limit of four.
    engine.setBpm(40)
    render(engine, 4)
    // 40 BPM is a 0.667 Hz clock at 1x; the knob rate would be 1.73 Hz.
    expect(Math.abs(ledHz(engine, 12) - 0.667)).toBeLessThan(0.1)
  })

  it('follows a clock on IN1: the knob picks a ratio of the clock rate', async () => {
    // 120 BPM is a 2 Hz clock. The top of the knob is 4x, the middle is 1x.
    const fast = await tremolo({ rate: 1, clock: true })
    render(fast, 2)
    expect(Math.abs(ledHz(fast, 4) - 8)).toBeLessThan(0.5)
    const even = await tremolo({ rate: 0.5, clock: true })
    render(even, 2)
    expect(Math.abs(ledHz(even, 4) - 2)).toBeLessThan(0.5)
  })

  it('goes back to the knob rate when the clock stops', async () => {
    const engine = await tremolo({ rate: 1, clock: true })
    render(engine, 2)
    engine.setSource(IN1, 'off')
    // The clock is lost after four periods (2 s at 120 BPM).
    render(engine, 3)
    expect(Math.abs(ledHz(engine, 4) - 30)).toBeLessThan(1)
  })

  it('restarts the LFO at its peak on an IN2 trigger', async () => {
    const engine = await tremolo({ rate: 0, depth: 1 })
    engine.setSource(IN2, 'trigger')
    // 0.1 Hz: after 4 s the cosine LFO is near its trough.
    render(engine, 4)
    expect(engine.lights()[0]).toBeLessThan(0.5)
    engine.fire(IN2)
    render(engine, 0.1)
    expect(engine.lights()[0]).toBeGreaterThan(0.95)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-wavefolder'))('mod2-wavefolder behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-wavefolder')
  const [FOLD, SYMM, MIX, CURVE] = [0, 1, 2, 3]
  const [IN2, CV] = [0, 1]
  const steady = ['audio', { wave: 2, pitch: 440, level: 5, mode: 0 }]
  const DT = f(1 / SR)
  const TWO_PI_F = f(6.28318530717958647692)

  // sc::onePoleCoef (sc_dsp.h).
  const onePole = (fc, dt) => {
    const a = f(f(TWO_PI_F * fc) * dt)
    return a > f(0.99) ? f(0.99) : a
  }

  // sc::wavefolderReflect and sc::wavefolderCurve (WavefolderCore.h).
  function reflect(x) {
    let t = f(f(0.25 * x) - 0.25)
    t = f(t - Math.floor(t))
    return f(f(4 * Math.abs(f(t - 0.5))) - 1)
  }
  function curve(mode, d) {
    if (mode === 1) return f(Math.sin(d))
    if (mode === 2) {
      let y = d
      for (let i = 0; i < 4; i++) y = reflect(f(1.5 * y))
      return y
    }
    return reflect(d)
  }

  // A JS copy of sc::WavefolderCore and the glue's wm_process(), in 32-bit
  // floats. block() takes one block of the IN2 and CV jacks and the controls,
  // and returns the output and the LED after the block.
  function wavefolderRef() {
    const c = { foldGain: 1, offset: 0, wet: 1, mode: 0 }
    const s = { foldGain: 1, offset: 0, toneHz: 18000, wet: 1 }
    let [prevIn, osLp1, osLp2, toneLp, ledEnv, dcX1, dcY1] = [0, 0, 0, 0, 0, 0, 0]
    let [comp, lastGain, lastOffset, lastMode, compWait] = [1, -1, 999, 255, 0]
    let [prevMode, xfade] = [0, 1]
    let button = 'unset'

    function updateComp() {
      let acc = 0
      for (const r of [0.09, 0.17, 0.26, 0.35, 0.43, 0.52, 0.61, 0.71]) {
        const up = curve(c.mode, f(s.foldGain * f(f(r) + s.offset)))
        const down = curve(c.mode, f(s.foldGain * f(s.offset - f(r))))
        acc = f(acc + f(f(up * up) + f(down * down)))
      }
      const rms = f(Math.sqrt(f(acc * f(1 / 16))))
      comp = scClamp(f(f(0.409) / (rms > f(1e-4) ? rms : f(1e-4))), 0.25, 4)
    }

    function process(x) {
      const pc = onePole(30, DT)
      s.foldGain = f(s.foldGain + f(f(c.foldGain - s.foldGain) * pc))
      s.offset = f(s.offset + f(f(c.offset - s.offset) * pc))
      s.wet = f(s.wet + f(f(c.wet - s.wet) * pc))
      if (compWait > 0) {
        compWait--
      } else if (
        Math.abs(f(s.foldGain - lastGain)) > f(0.01) ||
        Math.abs(f(s.offset - lastOffset)) > f(0.01) ||
        c.mode !== lastMode
      ) {
        ;[lastGain, lastOffset, lastMode] = [s.foldGain, s.offset, c.mode]
        updateComp()
        compWait = 7
      }
      const crossfading = xfade < 1
      if (crossfading) xfade = Math.min(f(xfade + f(DT / f(0.005))), 1)
      const blend = raisedCosine(xfade)
      const osCoef = onePole(f(f(0.45) / DT), f(DT * 0.25))
      for (let k = 0; k < 4; k++) {
        const t = f((k + 1) * 0.25)
        const d = f(s.foldGain * f(f(prevIn + f(f(x - prevIn) * t)) + s.offset))
        let y = curve(c.mode, d)
        if (crossfading) {
          const yOld = curve(prevMode, d)
          y = f(yOld + f(f(y - yOld) * blend))
        }
        osLp1 = f(osLp1 + f(f(y - osLp1) * osCoef))
        osLp2 = f(osLp2 + f(f(osLp1 - osLp2) * osCoef))
      }
      prevIn = x
      const folded = f(osLp2 * comp)
      const dc = f(f(folded - dcX1) + f(f(0.998) * dcY1))
      ;[dcX1, dcY1] = [folded, dc]
      toneLp = f(toneLp + f(f(dc - toneLp) * onePole(s.toneHz, DT)))
      ledEnv = f(ledEnv + f(f(Math.abs(toneLp) - ledEnv) * onePole(20, DT)))
      return scClamp(f(x + f(f(toneLp - x) * s.wet)), -1.2, 1.2)
    }

    return {
      block(bypass, audio, controls) {
        const down = controls[CURVE] > 0.5
        if (button === 'low' && down) {
          prevMode = c.mode
          c.mode = (c.mode + 1) % 3
          xfade = 0
        }
        button = down ? 'high' : 'low'
        c.foldGain = f(1 + f(19 * controls[FOLD]))
        c.offset = f(controls[SYMM] - 0.5)
        c.wet = controls[MIX]
        const out = new Float32Array(audio.length)
        for (let i = 0; i < audio.length; i++) {
          const x = f(audio[i] / 5)
          const y = bypass[i] > 1 ? x : process(x)
          // The core runs in bypass too; only its output is replaced.
          if (bypass[i] > 1) process(x)
          out[i] = f(scClamp(y, -1, 1) * 5)
        }
        return { out, light: scClamp(ledEnv, 0, 1) }
      },
    }
  }

  // The wasm and the reference, driven block by block with the same jacks and
  // controls. run() returns the span it ran: the CV input, the wasm output and
  // LED, and the reference output and LED.
  async function wavefolder({ fold = 0.3, symm = 0.5, mix = 1, presses = 0 } = {}) {
    const { engine } = await load(desc)
    const ref = wavefolderRef()
    const controls = [0.3, 0.5, 1, 0].map(f)
    const set = (i, v) => {
      engine.setControl(i, v)
      controls[i] = f(v)
    }
    function run(seconds) {
      const blocks = Math.ceil((seconds * SR) / BLOCK)
      const r = { input: new Float32Array(blocks * BLOCK), out: new Float32Array(blocks * BLOCK) }
      r.ref = new Float32Array(blocks * BLOCK)
      r.lights = []
      r.refLights = []
      for (let b = 0; b < blocks; b++) {
        const out = engine.process()[0].buf
        const audio = engine.inputs[CV].buf
        const { out: refOut, light } = ref.block(engine.inputs[IN2].buf, audio, controls)
        r.input.set(audio, b * BLOCK)
        r.out.set(out, b * BLOCK)
        r.ref.set(refOut, b * BLOCK)
        r.lights.push(engine.lights()[0])
        r.refLights.push(light)
      }
      return r
    }
    set(FOLD, fold)
    set(SYMM, symm)
    set(MIX, mix)
    engine.setSource(CV, ...steady)
    // Each press cycles the curve: Reflect, Sine, Cascade. The button's
    // trigger must see the button up for one block before the first press.
    run(BLOCK / SR)
    for (let i = 0; i < presses; i++) {
      set(CURVE, 1)
      run(BLOCK / SR)
      set(CURVE, 0)
      run(BLOCK / SR)
    }
    return { engine, run, set, controls }
  }

  // Rising zero crossings per second over one second, after the smoothers and
  // the DC blocker settle.
  async function crossingsPerSecond(opts) {
    const { run } = await wavefolder(opts)
    run(0.2)
    const r = run(1)
    expect(span(r.input)).toBeGreaterThan(9.9)
    return risingZeroCrossings(r.out) / (r.out.length / SR)
  }

  it('starts with the audio source on the CV jack', () => {
    const jack = desc.inputs.find((j) => j.index === CV)
    expect(initialSourceKind(jack)).toBe('audio')
  })

  const cases = [
    ['Reflect', { fold: 0.5, presses: 0 }],
    ['Sine', { fold: 0.5, presses: 1 }],
    ['Cascade', { fold: 0.5, presses: 2 }],
    ['Reflect again after three presses', { fold: 0.5, presses: 3 }],
    ['Reflect with the symmetry knob up', { fold: 0.7, symm: 0.8 }],
    ['Sine with the symmetry knob down', { fold: 0.2, symm: 0.15, presses: 1 }],
    ['Cascade at half mix', { fold: 0.9, mix: 0.5, presses: 2 }],
  ]
  for (const [name, opts] of cases) {
    it(`matches the core sample for sample: ${name}`, async () => {
      const { run } = await wavefolder(opts)
      // The run includes the knob smoothing from the core's defaults.
      const r = run(0.5)
      expect(span(r.input)).toBeGreaterThan(9.9)
      expect(span(r.out)).toBeGreaterThan(2)
      expect(worstDiff(r.out, r.ref)).toBeLessThan(1e-3)
      expect(worstDiff(r.lights, r.refLights)).toBeLessThan(1e-4)
    })
  }

  it('matches the core through each curve change and its crossfade', async () => {
    const { run, set } = await wavefolder({ fold: 0.6 })
    const r = [run(0.1)]
    for (let i = 0; i < 4; i++) {
      set(CURVE, 1)
      r.push(run(BLOCK / SR))
      set(CURVE, 0)
      r.push(run(0.05))
    }
    for (const part of r) expect(worstDiff(part.out, part.ref)).toBeLessThan(1e-3)
  })

  it('gives each curve its own output', async () => {
    const outs = []
    for (const presses of [0, 1, 2]) {
      const { run } = await wavefolder({ fold: 0.5, presses })
      outs.push(run(0.3).out)
    }
    expect(worstDiff(outs[0], outs[1])).toBeGreaterThan(1)
    expect(worstDiff(outs[1], outs[2])).toBeGreaterThan(1)
    expect(worstDiff(outs[0], outs[2])).toBeGreaterThan(1)
  })

  // Fold gain G = 1 + 19 * knob. Reflect crosses zero where the driven input
  // is 2k, and each k with |2k| < G gives one rising crossing per input
  // cycle. Sine crosses zero where the driven input is k * pi.
  it('does not fold a 5 V sine with the fold knob at 0: one crossing per cycle', async () => {
    expect(Math.abs((await crossingsPerSecond({ fold: 0 })) - 440)).toBeLessThan(3)
  })

  it('folds 11 times per cycle with Reflect at a gain of 11', async () => {
    expect(Math.abs((await crossingsPerSecond({ fold: 10 / 19 })) - 11 * 440)).toBeLessThan(10)
  })

  it('folds 19 times per cycle with Reflect near the top of the fold knob', async () => {
    // G = 19.05: the curve crosses zero at each even number, k from -9 to 9.
    expect(Math.abs((await crossingsPerSecond({ fold: 0.95 })) - 19 * 440)).toBeLessThan(10)
  })

  // These two tests do not use the JS reference: it copies the core's level
  // compensation, so it would agree with a wrong one.
  const rmsVolts = (xs) => Math.sqrt(xs.reduce((a, v) => a + v * v, 0) / xs.length)

  it('holds its level at the top of the fold knob, with every curve', async () => {
    for (const presses of [0, 1, 2]) {
      const { run } = await wavefolder({ fold: 1, presses })
      run(0.3)
      const r = run(1)
      expect(span(r.input)).toBeGreaterThan(9.9)
      // The 5 V sine in has an RMS of 3.54 V. Three probes gave more than
      // 10 V here, flat against the +/-5 V clamp.
      expect(rmsVolts(r.out), `curve ${presses}`).toBeGreaterThan(1.5)
      expect(rmsVolts(r.out), `curve ${presses}`).toBeLessThan(4)
      expect(shareAbove(r.out, 4.99), `curve ${presses}`).toBeLessThan(0.01)
    }
  })

  it('plays as loud with the symmetry knob at 0.2 as at 0.8', async () => {
    async function level(symm) {
      const { run } = await wavefolder({ fold: 0, symm })
      run(0.3)
      return rmsVolts(run(1).out)
    }
    const up = await level(0.8)
    const down = await level(0.2)
    expect(up).toBeGreaterThan(1)
    // Within 1 dB. Probes on the positive side only gave 11 dB.
    expect(Math.abs(20 * Math.log10(up / down))).toBeLessThan(1)
  })

  it('folds 7 times per cycle with Sine at a gain of 11', async () => {
    // |k * pi| < 11 for k from -3 to 3.
    expect(Math.abs((await crossingsPerSecond({ fold: 10 / 19, presses: 1 })) - 7 * 440)).toBeLessThan(10)
  })

  it('folds as often as the Cascade curve predicts at a gain of 11', async () => {
    // Count the rising crossings of the curve itself over one input cycle.
    let perCycle = 0
    let last = 0
    for (let i = 0; i <= 100000; i++) {
      const y = curve(2, f(11 * Math.sin((2 * Math.PI * i) / 100000)))
      if (i > 0 && last < 0 && y >= 0) perCycle++
      last = y
    }
    expect(perCycle).toBeGreaterThan(11)
    expect(Math.abs((await crossingsPerSecond({ fold: 10 / 19, presses: 2 })) - perCycle * 440)).toBeLessThan(10)
  })

  it('adds even harmonics with the symmetry knob off center, the same amount each way', async () => {
    async function secondHarmonic(symm) {
      const { run } = await wavefolder({ fold: 0, symm })
      run(0.3)
      const out = run(1).out
      return powerAt(out, 880, SR) / powerAt(out, 440, SR)
    }
    // At gain 1 an offset of +/-0.3 pushes one peak to 1.3, so it folds back
    // to 0.7 and the other peak does not.
    const center = await secondHarmonic(0.5)
    const up = await secondHarmonic(0.8)
    const down = await secondHarmonic(0.2)
    expect(center).toBeLessThan(1e-6)
    expect(up).toBeGreaterThan(1e-3)
    expect(Math.abs(up - down) / up).toBeLessThan(0.05)
  })

  it('passes the input with no change at mix 0', async () => {
    const { run } = await wavefolder({ fold: 1, mix: 0, presses: 2 })
    // The mix smoother starts at the core's default of 1, so let it settle.
    run(1)
    const r = run(0.5)
    expect(span(r.input)).toBeGreaterThan(9.9)
    expect(worstDiff(r.out, r.input)).toBeLessThan(1e-4)
  })

  it('passes the dry input while IN2 is above 1 V, and folds at 1 V', async () => {
    const { engine, run } = await wavefolder({ fold: 0.5 })
    engine.setSource(IN2, 'voltage', { volts: 1.1 })
    run(0.1)
    const dry = run(0.3)
    expect(span(dry.input)).toBeGreaterThan(9.9)
    expect(worstDiff(dry.out, dry.input)).toBeLessThan(1e-5)
    engine.setSource(IN2, 'voltage', { volts: 1 })
    const wet = run(0.3)
    expect(worstDiff(wet.out, wet.input)).toBeGreaterThan(1)
    expect(worstDiff(wet.out, wet.ref)).toBeLessThan(1e-3)
  })

  it('lights the LED with the fold density, and darkens it with no input', async () => {
    const { engine, run } = await wavefolder({ fold: 0.5 })
    const lit = run(0.5)
    expect(lit.lights.at(-1)).toBeGreaterThan(0.2)
    engine.setSource(CV, 'off')
    const dark = run(1)
    expect(dark.lights.at(-1)).toBeLessThan(1e-3)
    expect(worstDiff(dark.lights, dark.refLights)).toBeLessThan(1e-4)
  })

  it('puts a control back to its default on a NaN', async () => {
    const { engine, run, controls } = await wavefolder({ fold: 1 })
    engine.wm.wm_set_control(FOLD, NaN)
    controls[FOLD] = f(0.3)
    const r = run(0.3)
    expect(span(r.out)).toBeGreaterThan(2)
    expect(worstDiff(r.out, r.ref)).toBeLessThan(1e-3)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-distortion'))('mod2-distortion behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-distortion')
  const [DRIVE, TONE, MIX, ALGO] = [0, 1, 2, 3]
  const [IN2, CV] = [0, 1]
  const [SOFT, HARD, TUBE, FOLD, FUZZ] = [0, 1, 2, 3, 4]
  const NAMES = ['Soft', 'Hard', 'Tube', 'Foldback', 'Fuzz']
  const sine = (level, pitch = 440) => ['audio', { wave: 2, pitch, level, mode: 0 }]
  const DT = f(1 / SR)
  const TWO_PI_F = f(6.28318530717958647692)

  // sc::onePoleCoef (sc_dsp.h).
  const onePole = (fc, dt) => {
    const a = f(f(TWO_PI_F * fc) * dt)
    return a > f(0.99) ? f(0.99) : a
  }

  // sc::distortionDriveGain: 10 to the power of 1.7 times the knob.
  const driveGain = (knob) => f(Math.pow(10, f(f(1.7) * scClamp(f(knob), 0, 1))))

  // DistortionCore::shape() for a mode and a drive gain.
  function shape(mode, drive, x) {
    if (mode === HARD) return scClamp(f(f(1.2) * x), -1, 1)
    if (mode === TUBE) {
      const bias = f(f(0.25) + f(f(0.1) * scClamp(f(drive * f(0.05)), 0, 1)))
      return f(f(Math.tanh(f(x + bias))) - f(Math.tanh(bias)))
    }
    if (mode === FOLD) {
      let t = f(f(f(0.25) * x) + f(0.25))
      t = f(t - Math.floor(t))
      return f(f(4 * Math.abs(f(t - 0.5))) - 1)
    }
    if (mode === FUZZ) {
      return x >= 0 ? f(1 - f(Math.exp(f(-2 * x)))) : f(f(-0.8) * f(1 - f(Math.exp(f(f(1.5) * x)))))
    }
    return f(Math.tanh(x))
  }

  // DistortionCore::updateComp(): Foldback probes its peak, the other modes
  // their end value.
  function compFor(mode, drive) {
    const ref = f(0.4)
    const probe = f(drive * ref)
    const y = mode === FOLD ? Math.min(probe, 1) : Math.abs(shape(mode, drive, probe))
    return scClamp(f(ref / (y > f(1e-4) ? y : f(1e-4))), 0.25, 6)
  }

  // A JS copy of sc::DistortionCore and the glue's wm_process(), in 32-bit
  // floats. block() takes one block of the IN2 and CV jacks and the controls,
  // and returns the output and the LED after the block.
  function distortionRef() {
    const c = { drive: 1, tone: 0.5, wet: 1, mode: SOFT }
    let [prevIn, tiltLp, gateEnv, comp, lastDrive, lastMode, dcX1, dcY1] = [0, 0, 0, 1, -1, 255, 0, 0]
    let button = 'unset'
    let led = 0

    function process(x) {
      if (c.drive !== lastDrive || c.mode !== lastMode) {
        ;[lastDrive, lastMode] = [c.drive, c.mode]
        comp = compFor(c.mode, c.drive)
      }
      const mid = f(f(0.5) * f(prevIn + x))
      prevIn = x
      let y = f(f(0.5) * f(shape(c.mode, c.drive, f(c.drive * mid)) + shape(c.mode, c.drive, f(c.drive * x))))
      y = f(y * comp)
      if (c.mode === FUZZ) {
        gateEnv = f(gateEnv + f(f(Math.abs(x) - gateEnv) * onePole(20, DT)))
        const g = scClamp(f(gateEnv * f(1 / f(0.03))), 0, 1)
        y = f(y * f(g * g))
      }
      tiltLp = f(tiltLp + f(f(y - tiltLp) * onePole(1200, DT)))
      y = f(2 * f(f(f(1 - c.tone) * tiltLp) + f(c.tone * f(y - tiltLp))))
      const dc = f(f(y - dcX1) + f(f(0.998) * dcY1))
      ;[dcX1, dcY1] = [y, dc]
      y = scClamp(dc, -1.2, 1.2)
      return f(x + f(f(y - x) * c.wet))
    }

    return {
      block(bypass, audio, controls) {
        const down = controls[ALGO] > 0.5
        if (button === 'low' && down) c.mode = (c.mode + 1) % 5
        button = down ? 'high' : 'low'
        c.drive = driveGain(controls[DRIVE])
        c.tone = controls[TONE]
        c.wet = controls[MIX]
        const out = new Float32Array(audio.length)
        for (let i = 0; i < audio.length; i++) {
          const x = f(audio[i] / 5)
          // The core runs in bypass too; only its output is replaced.
          let y = process(x)
          if (bypass[i] > 1) y = x
          out[i] = f(scClamp(y, -1, 1) * 5)
          // wm::SmoothLight with lambda 30.
          const b = Math.abs(y)
          led = b < led ? f(led + f(f(f(b - led) * 30) * DT)) : b
        }
        return { out, light: scClamp(led, 0, 1) }
      },
    }
  }

  // The wasm and the reference, driven block by block with the same jacks and
  // controls. run() returns the span it ran: the CV input, the wasm output and
  // LED, and the reference output and LED.
  async function distortion({ drive = 0.3, tone = 0.5, mix = 1, presses = 0, level = 5, pitch = 440 } = {}) {
    const { engine } = await load(desc)
    const ref = distortionRef()
    const controls = [0.3, 0.5, 1, 0].map(f)
    const set = (i, v) => {
      engine.setControl(i, v)
      controls[i] = f(v)
    }
    function run(seconds) {
      const blocks = Math.ceil((seconds * SR) / BLOCK)
      const r = { input: new Float32Array(blocks * BLOCK), out: new Float32Array(blocks * BLOCK) }
      r.ref = new Float32Array(blocks * BLOCK)
      r.lights = []
      r.refLights = []
      for (let b = 0; b < blocks; b++) {
        const out = engine.process()[0].buf
        const audio = engine.inputs[CV].buf
        const { out: refOut, light } = ref.block(engine.inputs[IN2].buf, audio, controls)
        r.input.set(audio, b * BLOCK)
        r.out.set(out, b * BLOCK)
        r.ref.set(refOut, b * BLOCK)
        r.lights.push(engine.lights()[0])
        r.refLights.push(light)
      }
      return r
    }
    set(DRIVE, drive)
    set(TONE, tone)
    set(MIX, mix)
    engine.setSource(CV, ...sine(level, pitch))
    // Each press cycles the algorithm: Soft, Hard, Tube, Foldback, Fuzz. The
    // button's trigger must see the button up for one block before the first
    // press.
    run(BLOCK / SR)
    for (let i = 0; i < presses; i++) {
      set(ALGO, 1)
      run(BLOCK / SR)
      set(ALGO, 0)
      run(BLOCK / SR)
    }
    return { engine, run, set, controls }
  }

  // The amplitude of one frequency, in volts. One second of a whole number of
  // cycles puts the frequency on a Goertzel bin.
  const amplitudeAt = (out, freq) => 2 * Math.sqrt(powerAt(out, freq, SR))

  // The fundamental of the static shaper, in volts: a 5 V * `amp` sine through
  // shape() and the level compensation, with no oversampling, no tone tilt and
  // no DC blocker. At 440 Hz those three change the fundamental by well under
  // 1 percent with the tone knob at the middle.
  function staticFundamental(mode, knob, amp = 1) {
    const drive = driveGain(knob)
    const comp = compFor(mode, drive)
    const N = 4096
    let a1 = 0
    for (let i = 0; i < N; i++) {
      const s = Math.sin((2 * Math.PI * i) / N)
      a1 += shape(mode, drive, f(drive * f(amp * s))) * s
    }
    return Math.abs(5 * comp * ((2 * a1) / N))
  }

  // The RMS of a signal.
  const rms = (xs) => Math.sqrt(xs.reduce((a, v) => a + v * v, 0) / xs.length)

  it('starts with the audio source on the CV jack', () => {
    const jack = desc.inputs.find((j) => j.index === CV)
    expect(initialSourceKind(jack)).toBe('audio')
  })

  const cases = [
    ['Soft', { presses: SOFT }],
    ['Hard', { drive: 0.6, presses: HARD }],
    ['Tube', { drive: 0.8, presses: TUBE }],
    ['Foldback', { drive: 0.7, presses: FOLD }],
    ['Fuzz', { drive: 1, presses: FUZZ }],
    ['Soft again after five presses', { drive: 0.5, presses: 5 }],
    ['Tube with the tone knob at 0', { drive: 0.5, tone: 0, presses: TUBE }],
    ['Hard with the tone knob at 1', { drive: 0.5, tone: 1, presses: HARD }],
    ['Foldback at half mix', { drive: 0.9, mix: 0.5, presses: FOLD }],
    ['Fuzz on a quiet input', { drive: 1, level: 0.05, presses: FUZZ }],
  ]
  for (const [name, opts] of cases) {
    it(`matches the core sample for sample: ${name}`, async () => {
      const { run } = await distortion(opts)
      const r = run(0.5)
      expect(span(r.input)).toBeGreaterThan(1.9 * (opts.level ?? 5))
      expect(span(r.out)).toBeGreaterThan(0.01)
      expect(worstDiff(r.out, r.ref)).toBeLessThan(1e-3)
      expect(worstDiff(r.lights, r.refLights)).toBeLessThan(1e-4)
    })
  }

  it('matches the core through each algorithm change', async () => {
    const { run, set } = await distortion({ drive: 0.6 })
    const r = [run(0.1)]
    for (let i = 0; i < 6; i++) {
      set(ALGO, 1)
      r.push(run(BLOCK / SR))
      set(ALGO, 0)
      r.push(run(0.05))
    }
    for (const part of r) expect(worstDiff(part.out, part.ref)).toBeLessThan(1e-3)
  })

  it('gives each algorithm its own output', async () => {
    const outs = []
    for (const presses of [SOFT, HARD, TUBE, FOLD, FUZZ]) {
      const { run } = await distortion({ drive: 0.6, presses })
      outs.push(run(0.3).out)
    }
    for (let a = 0; a < outs.length; a++) {
      for (let b = a + 1; b < outs.length; b++) expect(worstDiff(outs[a], outs[b])).toBeGreaterThan(0.3)
    }
  })

  // The drive knob sets the gain G = 10 ** (1.7 * knob) before the shaper,
  // and the level compensation scales the output by 0.4 / |shape(0.4 * G)|.
  for (const [mode, knob] of [
    [SOFT, 0],
    [SOFT, 0.5],
    [HARD, 0],
    [HARD, 0.1],
    [HARD, 1],
    [TUBE, 0.4],
    [FOLD, 0.3],
    [FUZZ, 0.6],
  ]) {
    it(`gives the fundamental of the shaper formula: ${NAMES[mode]} with the drive knob at ${knob}`, async () => {
      const { run } = await distortion({ drive: knob, presses: mode })
      run(0.5)
      const r = run(1)
      expect(span(r.input)).toBeGreaterThan(9.9)
      const want = staticFundamental(mode, knob)
      expect(want).toBeGreaterThan(1)
      expect(Math.abs(amplitudeAt(r.out, 440) - want) / want).toBeLessThan(0.01)
    })
  }

  it('flattens Hard into a 2 V square at the top of the drive knob', async () => {
    // G = 50 clips everything above 1 / 60 of the peak; the compensation is
    // 0.4, so the square is +/-2 V and its fundamental is 4 / pi * 2 V.
    const { run } = await distortion({ drive: 1, presses: HARD })
    run(0.5)
    const r = run(1)
    expect(span(r.input)).toBeGreaterThan(9.9)
    expect(Math.abs(amplitudeAt(r.out, 440) - (4 / Math.PI) * 2)).toBeLessThan(0.03)
  })

  it('keeps the Foldback level within 4 dB of a 2 V input across the drive knob', async () => {
    // A 2 V sine is the compensation's own probe level. The compensation used
    // to probe the end value, which falls to 0 at a driven probe of 2, 6, 10:
    // then the level rose 11.7 dB and clipped.
    for (let knob = 0; knob <= 1.0001; knob += 0.05) {
      const { run } = await distortion({ drive: knob, level: 2, presses: FOLD })
      run(0.2)
      const r = run(0.5)
      expect(span(r.input)).toBeGreaterThan(3.9)
      const db = 20 * Math.log10(rms(r.out) / rms(r.input))
      expect(db).toBeLessThan(1)
      expect(db).toBeGreaterThan(-4)
    }
  })

  it('keeps Foldback off the output clamp with a 5 V input across the drive knob', async () => {
    // The old probe pushed the fold against the +/-5 V clamp at the nulls.
    // Below 0.3 the fold gain is low and the peak of the sine itself is at
    // 5 V, so the test starts there.
    for (let knob = 0.3; knob <= 1.0001; knob += 0.05) {
      const { run } = await distortion({ drive: knob, level: 5, presses: FOLD })
      run(0.2)
      const r = run(0.5)
      expect(span(r.input)).toBeGreaterThan(9.9)
      expect(shareAbove(r.out, 4.99), `drive ${knob}`).toBeLessThan(0.01)
    }
  })

  it('tilts the tone around 1.2 kHz: the one-pole low band at 0, the high band at 1', async () => {
    // Tone 0 gives 2 * LP(y), tone 1 gives 2 * (y - LP(y)), where LP is the
    // one-pole y += a * (x - y) with a = 2 pi * 1200 / 48000.
    const a = 2 * Math.PI * (1200 / SR)
    const w = 2 * Math.PI * (440 / SR)
    const re = 1 - (1 - a) * Math.cos(w)
    const im = (1 - a) * Math.sin(w)
    const lp = { re: (a * re) / (re * re + im * im), im: (-a * im) / (re * re + im * im) }
    const lowGain = 2 * Math.hypot(lp.re, lp.im)
    const highGain = 2 * Math.hypot(1 - lp.re, -lp.im)
    // A 2 V input keeps the doubled low band under the output clamp.
    const flat = staticFundamental(SOFT, 0, 0.4)
    for (const [tone, gain] of [
      [0, lowGain],
      [0.5, 1],
      [1, highGain],
    ]) {
      const { run } = await distortion({ drive: 0, tone, level: 2 })
      run(0.5)
      const r = run(1)
      expect(span(r.input)).toBeGreaterThan(3.9)
      expect(Math.max(...r.out.map(Math.abs))).toBeLessThan(4.9)
      expect(Math.abs(amplitudeAt(r.out, 440) - flat * gain) / (flat * gain)).toBeLessThan(0.01)
    }
    expect(lowGain).toBeGreaterThan(1.8)
    expect(highGain).toBeLessThan(0.8)
  })

  it('takes out the DC that Tube and Fuzz make', async () => {
    for (const mode of [TUBE, FUZZ]) {
      // The static curve's mean, as the core would give it with no DC blocker.
      const drive = driveGain(1)
      const comp = compFor(mode, drive)
      let dc = 0
      for (let i = 0; i < 4096; i++) dc += shape(mode, drive, f(drive * Math.sin((2 * Math.PI * i) / 4096)))
      dc = Math.abs((5 * comp * dc) / 4096)
      expect(dc).toBeGreaterThan(0.1)
      const { run } = await distortion({ drive: 1, presses: mode })
      run(1)
      const r = run(1)
      expect(span(r.input)).toBeGreaterThan(9.9)
      expect(Math.abs(mean(r.out))).toBeLessThan(dc / 100)
    }
  })

  it('chokes Fuzz on a quiet input: the gate squares the input level over 0.03', async () => {
    // A 0.05 V sine is 0.01 in the core. Its mean size, 0.02 / pi, sits in
    // the 20 Hz follower; the gate is (0.02 / pi / 0.03) ** 2 = 0.045.
    const gate = (0.02 / Math.PI / 0.03) ** 2
    const { run } = await distortion({ drive: 1, level: 0.05, presses: FUZZ })
    run(0.5)
    const r = run(1)
    expect(span(r.input)).toBeGreaterThan(0.099)
    const want = staticFundamental(FUZZ, 1, 0.01) * gate
    expect(Math.abs(amplitudeAt(r.out, 440) - want) / want).toBeLessThan(0.02)
    // At 0.5 V the follower sits above 0.03, so the gate is open.
    const open = await distortion({ drive: 1, level: 0.5, presses: FUZZ })
    open.run(0.5)
    const loud = open.run(1)
    const openWant = staticFundamental(FUZZ, 1, 0.1)
    expect(Math.abs(amplitudeAt(loud.out, 440) - openWant) / openWant).toBeLessThan(0.02)
  })

  it('passes the input with no change at mix 0', async () => {
    const { run } = await distortion({ drive: 1, mix: 0, presses: FOLD })
    const r = run(0.5)
    expect(span(r.input)).toBeGreaterThan(9.9)
    expect(worstDiff(r.out, r.input)).toBeLessThan(1e-5)
  })

  it('gives half the input plus half the wet output at mix 0.5', async () => {
    const half = (await distortion({ drive: 0.5, mix: 0.5, presses: TUBE })).run(0.5)
    const full = (await distortion({ drive: 0.5, mix: 1, presses: TUBE })).run(0.5)
    expect(span(half.input)).toBeGreaterThan(9.9)
    expect(worstDiff(full.out, full.input)).toBeGreaterThan(1)
    const blend = half.input.map((x, i) => (x + full.out[i]) / 2)
    expect(worstDiff(half.out, blend)).toBeLessThan(1e-4)
  })

  it('passes the dry input while IN2 is above 1 V, and drives at 1 V', async () => {
    const { engine, run } = await distortion({ drive: 0.7, presses: HARD })
    engine.setSource(IN2, 'voltage', { volts: 1.1 })
    run(0.1)
    const dry = run(0.3)
    expect(span(dry.input)).toBeGreaterThan(9.9)
    expect(worstDiff(dry.out, dry.input)).toBeLessThan(1e-5)
    engine.setSource(IN2, 'voltage', { volts: 1 })
    const wet = run(0.3)
    expect(worstDiff(wet.out, wet.input)).toBeGreaterThan(1)
    expect(worstDiff(wet.out, wet.ref)).toBeLessThan(1e-3)
  })

  it('lights the LED with the output level, and darkens it with no input', async () => {
    const { engine, run } = await distortion({ drive: 0.5 })
    const lit = run(0.5)
    expect(lit.lights.at(-1)).toBeGreaterThan(0.3)
    engine.setSource(CV, 'off')
    const dark = run(1)
    // The tone filter and the DC blocker ring out in the first half second.
    expect(Math.max(...dark.out.subarray(SR / 2).map(Math.abs))).toBeLessThan(1e-3)
    expect(dark.lights.at(-1)).toBeLessThan(1e-3)
    expect(worstDiff(dark.lights, dark.refLights)).toBeLessThan(1e-4)
  })

  it('puts a control back to its default on a NaN', async () => {
    const { engine, run, controls } = await distortion({ drive: 1, presses: HARD })
    engine.wm.wm_set_control(DRIVE, NaN)
    controls[DRIVE] = f(0.3)
    const r = run(0.3)
    expect(span(r.out)).toBeGreaterThan(2)
    expect(worstDiff(r.out, r.ref)).toBeLessThan(1e-3)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-bitcrusher'))('mod2-bitcrusher behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-bitcrusher')
  const [RATE, BITS, MIX, STYLE] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const [TRUNC, DITHER, MASK] = [0, 1, 2]
  const NAMES = ['truncate', 'dither', 'AND mask']
  const sine = (level = 5, pitch = 440) => ['audio', { wave: 2, pitch, level, mode: 0 }]
  const noise = ['audio', { wave: 3, level: 5, mode: 0 }]
  const DT = f(1 / SR)

  // The bits knob for a whole bit depth n: sc::bitcrusherBits is 12 - 11 * knob.
  const bitsKnob = (n) => (12 - n) / 11
  // The step between two output levels at n bits: 2 ** (1 - n) of 5 V.
  const stepVolts = (n) => 5 * 2 ** (1 - n)

  // sc::bitcrushQuantTruncN and sc::bitcrushQuantMaskN.
  const truncN = (x, n) => f(Math.floor(f(x * 2 ** (n - 1))) / 2 ** (n - 1))
  function maskN(x, n) {
    const i = Math.trunc(f(scClamp(x, -1, 1) * 32767))
    const m = i & 0xffff & ((0xffff << (16 - n)) & 0xffff)
    return f((m >= 0x8000 ? m - 0x10000 : m) * f(1 / 32768))
  }

  // A JS copy of sc::BitcrusherCore and the glue's wm_process(), in 32-bit
  // floats. block() takes one block of the jacks and the controls, and
  // returns the output and the LED after the block. It copies powf only at
  // the ends of the rate knob, where the exponent is 0 or 1, and in the
  // dither only at whole bit depths, where the exponent is a whole number.
  function crusherRef() {
    const c = { rateHz: f(36600), bits: 12, mode: TRUNC, wet: 1 }
    let [phase, held, clockAge, clockPeriod, led] = [1, 0, 10, 0, 0]
    const rng = { state: 0x9e3779b9 }
    const clock = rackSchmitt()
    let button = 'unset'

    function quantize(x) {
      x = scClamp(x, -1, 1)
      const b = scClamp(c.bits, 1, 16)
      if (c.mode === DITHER) {
        const scale = f(2 ** f(b - 1))
        const tpdf = f(f(0.5) * f(noise1f(rng) + noise1f(rng)))
        return scClamp(f(Math.floor(f(f(f(x * scale) + f(0.5)) + tpdf)) / scale), -1, 1)
      }
      const n0 = Math.trunc(b)
      const fr = f(b - n0)
      const q = c.mode === MASK ? maskN : truncN
      const lo = q(x, n0)
      return f(lo + f(f(q(x, n0 + 1) - lo) * fr))
    }

    function process(x, useExt, tick) {
      let capture = false
      if (useExt) capture = tick
      else {
        phase = f(phase + f(c.rateHz * DT))
        if (phase >= 1) {
          phase = f(phase - Math.floor(phase))
          capture = true
        }
      }
      if (capture) held = scClamp(quantize(x), -1, 1)
      return f(x + f(f(held - x) * c.wet))
    }

    return {
      block(clockIn, bypass, audio, controls) {
        const down = controls[STYLE] > 0.5
        if (button === 'low' && down) c.mode = (c.mode + 1) % 3
        button = down ? 'high' : 'low'
        const r = controls[RATE]
        c.rateHz = f(SR * (r === 0 ? 1 : r === 1 ? f(200 / SR) : NaN))
        c.bits = f(12 - f(11 * controls[BITS]))
        c.wet = controls[MIX]
        const out = new Float32Array(audio.length)
        for (let i = 0; i < audio.length; i++) {
          const tick = clock(clockIn[i])
          if (tick) {
            clockPeriod = clockAge <= 2.5 ? clockAge : 0
            clockAge = 0
          } else if (clockAge < 10) clockAge = f(clockAge + DT)
          const x = f(audio[i] / 5)
          let y = process(x, clockAge < Math.max(f(0.3), f(clockPeriod * 4)), tick)
          if (bypass[i] > 1) y = x
          out[i] = f(scClamp(y, -1, 1) * 5)
          led = smoothLight(led, Math.abs(y), DT)
        }
        return { out, light: scClamp(led, 0, 1) }
      },
    }
  }

  // The wasm and the reference, driven block by block with the same jacks and
  // controls. run() returns the span it ran: the CV input, the wasm output and
  // LED, and the reference output and LED.
  async function crusher({ rate = 0, bits = 0, mix = 1, presses = 0, source = sine(), sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    const ref = crusherRef()
    const controls = [0, 0, 1, 0].map(f)
    const set = (i, v) => {
      engine.setControl(i, v)
      controls[i] = f(v)
    }
    function run(seconds) {
      const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
      const r = { input: new Float32Array(blocks * BLOCK), out: new Float32Array(blocks * BLOCK) }
      r.ref = new Float32Array(blocks * BLOCK)
      r.lights = []
      r.refLights = []
      for (let b = 0; b < blocks; b++) {
        const out = engine.process()[0].buf
        const audio = engine.inputs[CV].buf
        const { out: refOut, light } = ref.block(engine.inputs[IN1].buf, engine.inputs[IN2].buf, audio, controls)
        r.input.set(audio, b * BLOCK)
        r.out.set(out, b * BLOCK)
        r.ref.set(refOut, b * BLOCK)
        r.lights.push(engine.lights()[0])
        r.refLights.push(light)
      }
      return r
    }
    set(RATE, rate)
    set(BITS, bits)
    set(MIX, mix)
    engine.setSource(CV, ...source)
    // Each press cycles the style: truncate, dither, AND mask. The button's
    // trigger must see the button up for one block before the first press.
    run(BLOCK / SR)
    for (let i = 0; i < presses; i++) {
      set(STYLE, 1)
      run(BLOCK / SR)
      set(STYLE, 0)
      run(BLOCK / SR)
    }
    return { engine, run, set }
  }

  // How many times a signal changes value: one for each new sample the
  // sample-and-hold takes, when the input changes between them. The core's
  // mix, x + (held - x) * 1, leaves a rounding error of about 1e-7 V on a
  // held step, so a change must be larger than 1 mV. One 12-bit step is
  // 2.4 mV.
  function changes(xs) {
    let n = 0
    for (let i = 1; i < xs.length; i++) if (Math.abs(xs[i] - xs[i - 1]) > 1e-3) n++
    return n
  }

  // The amplitude of one frequency, in volts. One second of a whole number of
  // cycles puts the frequency on a Goertzel bin.
  const amplitudeAt = (out, freq) => 2 * Math.sqrt(powerAt(out, freq, SR))

  it('starts with the audio source on the CV jack', () => {
    const jack = desc.inputs.find((j) => j.index === CV)
    expect(initialSourceKind(jack)).toBe('audio')
  })

  const cases = [
    ['truncate at 12 bits', {}],
    ['truncate between 6 and 7 bits', { bits: 0.5 }],
    ['truncate at 1 bit, 200 Hz', { rate: 1, bits: 1 }],
    ['dither at 12 bits', { presses: DITHER }],
    ['dither at 1 bit, 200 Hz', { rate: 1, bits: 1, presses: DITHER }],
    ['AND mask between 3 and 4 bits', { bits: 0.73, presses: MASK }],
    ['AND mask at 200 Hz, half mix', { rate: 1, bits: 0.3, mix: 0.5, presses: MASK }],
    ['truncate again after three presses', { bits: 0.8, presses: 3 }],
    ['noise into dither at 12 bits', { source: noise, presses: DITHER }],
  ]
  for (const [name, opts] of cases) {
    it(`matches the core sample for sample: ${name}`, async () => {
      const { run } = await crusher(opts)
      const r = run(0.5)
      expect(span(r.input)).toBeGreaterThan(9.9)
      expect(span(r.out)).toBeGreaterThan(1)
      expect(worstDiff(r.out, r.ref)).toBeLessThan(1e-4)
      expect(worstDiff(r.lights, r.refLights)).toBeLessThan(1e-4)
    })
  }

  it('matches the core through each style change', async () => {
    const { run, set } = await crusher({ bits: 1, rate: 1 })
    const parts = [run(0.1)]
    for (let i = 0; i < 4; i++) {
      set(STYLE, 1)
      parts.push(run(BLOCK / SR))
      set(STYLE, 0)
      parts.push(run(0.05))
    }
    for (const part of parts) expect(worstDiff(part.out, part.ref)).toBeLessThan(1e-4)
  })

  it('truncates at 12 bits: each output sample is at most one 12-bit step below the input', async () => {
    const { run } = await crusher()
    const r = run(0.5)
    expect(span(r.input)).toBeGreaterThan(9.9)
    let [below, above] = [0, 0]
    r.out.forEach((y, i) => {
      below = Math.max(below, r.input[i] - y)
      above = Math.max(above, y - r.input[i])
    })
    expect(below).toBeLessThan(stepVolts(12) + 1e-5)
    expect(below).toBeGreaterThan(stepVolts(12) / 2)
    expect(above).toBeLessThan(1e-5)
  })

  for (const style of [TRUNC, DITHER, MASK]) {
    for (const n of [1, 3, 6]) {
      it(`puts every output sample on the ${n}-bit grid, ${stepVolts(n)} V apart: ${NAMES[style]}`, async () => {
        const { run } = await crusher({ bits: bitsKnob(n), presses: style })
        const r = run(0.5)
        expect(span(r.input)).toBeGreaterThan(9.9)
        const step = stepVolts(n)
        let off = 0
        for (const y of r.out) off = Math.max(off, Math.abs(y / step - Math.round(y / step)) * step)
        expect(off).toBeLessThan(1e-4)
        // A full-scale sine uses most of the 2 ** n levels.
        const levels = new Set(r.out.map((y) => Math.round(y / step))).size
        expect(levels).toBeGreaterThanOrEqual(2 ** n * 0.9)
        expect(levels).toBeLessThanOrEqual(2 ** n + 1)
      })
    }
  }

  it('floors a steady 0.7 V to the 3-bit step below it in truncate and AND mask', async () => {
    // 3 bits gives a step of 1.25 V: 0.7 V falls to 0 V, -0.7 V to -1.25 V.
    for (const style of [TRUNC, MASK]) {
      for (const [volts, want] of [
        [0.7, 0],
        [-0.7, -1.25],
      ]) {
        const { run } = await crusher({ bits: bitsKnob(3), presses: style, source: ['voltage', { volts }] })
        const r = run(0.2)
        expect(Math.abs(mean(r.input) - volts)).toBeLessThan(1e-6)
        expect(Math.max(...r.out.map((y) => Math.abs(y - want)))).toBeLessThan(1e-4)
      }
    }
  })

  it('dithers a steady 0.7 V at 3 bits: the mean stays at 0.7 V, on three grid levels', async () => {
    // TPDF dither of one step makes the rounding unbiased.
    const { run } = await crusher({ bits: bitsKnob(3), presses: DITHER, source: ['voltage', { volts: 0.7 }] })
    const r = run(2)
    expect(Math.abs(mean(r.input) - 0.7)).toBeLessThan(1e-6)
    expect(Math.abs(mean(r.out) - 0.7)).toBeLessThan(0.02)
    const levels = [...new Set(r.out.map((y) => Math.round(y / 1.25)))].sort()
    expect(levels).toEqual([0, 1, 2])
  })

  it('keeps the fundamental of a 2.5 V sine at 3 bits with dither', async () => {
    const { run } = await crusher({ bits: bitsKnob(3), presses: DITHER, source: sine(2.5) })
    const r = run(1)
    expect(span(r.input)).toBeGreaterThan(4.9)
    expect(Math.abs(amplitudeAt(r.out, 440) - 2.5) / 2.5).toBeLessThan(0.02)
  })

  it('gives each style its own output for a steady 5 V at 1 bit', async () => {
    // At 1 bit the grid is -5, 0 and 5 V. Truncate keeps 5 V. AND mask reads
    // 5 V as the 16-bit word 32767, whose top bit is 0, so it gives 0 V.
    // Dither gives 0 V when its TPDF value is below -0.5 (a chance of 1 / 8)
    // and 5 V the rest of the time: a mean of 4.375 V.
    const want = { [TRUNC]: 5, [DITHER]: 4.375, [MASK]: 0 }
    for (const style of [TRUNC, DITHER, MASK]) {
      const { run } = await crusher({ bits: 1, presses: style, source: ['voltage', { volts: 5 }] })
      const r = run(2)
      expect(Math.abs(mean(r.input) - 5)).toBeLessThan(1e-6)
      expect(Math.abs(mean(r.out) - want[style])).toBeLessThan(0.05)
    }
  })

  for (const [sampleRate, knob] of [
    [SR, 1],
    [SR, 0.5],
    [SR, 0.2],
    [44100, 0.5],
  ]) {
    const hz = sampleRate * (200 / sampleRate) ** knob
    it(`takes ${hz.toFixed(1)} samples a second with the rate knob at ${knob} and a ${sampleRate} Hz sample rate`, async () => {
      // sc::bitcrusherRateHz: fs * (200 / fs) ** knob. Noise changes at every
      // new sample, almost always also at 12 bits.
      const { run } = await crusher({ rate: knob, source: noise, sampleRate })
      const r = run(2)
      expect(span(r.input)).toBeGreaterThan(9.5)
      expect(Math.abs(changes(r.out) / 2 - hz) / hz).toBeLessThan(0.01)
    })
  }

  it('passes each sample at full rate with the rate knob at 0', async () => {
    const { run } = await crusher({ source: noise })
    const r = run(0.5)
    expect(changes(r.out)).toBeGreaterThan(r.out.length * 0.99)
  })

  it('takes one sample on each rising edge of a clock on IN1, and ignores the rate knob', async () => {
    // 60000 BPM is a 1 kHz clock.
    const { engine, run } = await crusher({ source: noise })
    engine.setBpm(60000)
    engine.setSource(IN1, 'clock')
    run(0.1)
    const r = run(2)
    expect(Math.abs(changes(r.out) / 2 - 1000)).toBeLessThan(5)
    expect(worstDiff(r.out, r.ref)).toBeLessThan(1e-4)
  })

  it('holds each sample for the whole beat with the bench clock at 120 BPM', async () => {
    // A 2 Hz clock is slower than the 0.3 s window. From the second edge the
    // window is four periods, so the rate knob at 0 (every sample) never
    // takes over between edges.
    const { engine, run } = await crusher({ source: noise })
    engine.setSource(IN1, 'clock')
    run(1.6)
    const r = run(4)
    expect(span(r.input)).toBeGreaterThan(9)
    expect(Math.abs(changes(r.out) - 8)).toBeLessThanOrEqual(1)
  })

  it('goes back to the rate knob four periods after a slow clock stops', async () => {
    const { engine, run } = await crusher({ source: noise })
    engine.setSource(IN1, 'clock')
    run(1.6)
    engine.setSource(IN1, 'off')
    // The last edge came at 1.5 s. Four periods of 0.5 s end at 3.5 s.
    expect(changes(run(1.8).out)).toBe(0)
    run(0.2)
    const free = run(0.5)
    expect(changes(free.out)).toBeGreaterThan(free.out.length * 0.99)
  })

  it('holds for 0.3 s after the last edge on IN1, then goes back to the rate knob', async () => {
    const { engine, run } = await crusher({ source: noise })
    engine.setBpm(60000)
    engine.setSource(IN1, 'clock')
    run(0.1)
    engine.setSource(IN1, 'off')
    // The last edge came at most 1 ms before the source went off.
    const held = run(0.28)
    expect(changes(held.out)).toBe(0)
    run(0.05)
    const free = run(0.5)
    expect(changes(free.out)).toBeGreaterThan(free.out.length * 0.99)
    expect(worstDiff(free.out, free.ref)).toBeLessThan(1e-4)
  })

  it('takes a sample on the first edge on IN1, and holds it for 0.3 s', async () => {
    // The rate knob at 1 takes a sample only every 240 samples, so a new
    // sample at the edge comes from the clock.
    const { engine, run } = await crusher({ rate: 1, source: noise })
    engine.setSource(IN1, 'trigger')
    run(0.1)
    engine.fire(IN1)
    // The trigger starts at the next block, on its first sample.
    const r = run(0.25)
    expect(span(r.input)).toBeGreaterThan(9.5)
    expect(r.input[0] - r.out[0]).toBeGreaterThanOrEqual(-1e-5)
    expect(r.input[0] - r.out[0]).toBeLessThan(stepVolts(12) + 1e-5)
    expect(changes(r.out)).toBe(0)
    expect(worstDiff(r.out, r.ref)).toBeLessThan(1e-4)
  })

  it('passes the input with no change at mix 0', async () => {
    const { run } = await crusher({ rate: 1, bits: 1, mix: 0 })
    const r = run(0.5)
    expect(span(r.input)).toBeGreaterThan(9.9)
    expect(worstDiff(r.out, r.input)).toBeLessThan(1e-5)
  })

  it('gives half the input plus half the crushed output at mix 0.5', async () => {
    const half = (await crusher({ rate: 1, bits: 0.7, mix: 0.5 })).run(0.5)
    const full = (await crusher({ rate: 1, bits: 0.7, mix: 1 })).run(0.5)
    expect(span(half.input)).toBeGreaterThan(9.9)
    expect(worstDiff(full.out, full.input)).toBeGreaterThan(1)
    const blend = half.input.map((x, i) => (x + full.out[i]) / 2)
    expect(worstDiff(half.out, blend)).toBeLessThan(1e-4)
  })

  it('passes the dry input while IN2 is above 1 V, and crushes at 1 V', async () => {
    const { engine, run } = await crusher({ rate: 1, bits: 1 })
    engine.setSource(IN2, 'voltage', { volts: 1.1 })
    run(0.1)
    const dry = run(0.3)
    expect(span(dry.input)).toBeGreaterThan(9.9)
    expect(worstDiff(dry.out, dry.input)).toBeLessThan(1e-5)
    engine.setSource(IN2, 'voltage', { volts: 1 })
    const wet = run(0.3)
    expect(worstDiff(wet.out, wet.input)).toBeGreaterThan(1)
    expect(worstDiff(wet.out, wet.ref)).toBeLessThan(1e-4)
  })

  it('lights the LED with the output level, and darkens it with no input', async () => {
    const { engine, run } = await crusher()
    const lit = run(0.5)
    expect(lit.lights.at(-1)).toBeGreaterThan(0.3)
    engine.setSource(CV, 'off')
    const dark = run(0.5)
    expect(Math.max(...dark.out.map(Math.abs))).toBeLessThan(1e-6)
    expect(dark.lights.at(-1)).toBeLessThan(1e-3)
    expect(worstDiff(dark.lights, dark.refLights)).toBeLessThan(1e-4)
  })

  it('puts a control back to its default on a NaN', async () => {
    // Bits at 1 (1 bit) and mix at 0 (dry). The defaults are 12 bits and full
    // mix. Mix proves the default path: a NaN clamped to 0 would stay dry.
    const { engine, run } = await crusher({ bits: 1, mix: 0 })
    engine.wm.wm_set_control(BITS, NaN)
    engine.wm.wm_set_control(MIX, NaN)
    const r = run(0.3)
    expect(span(r.input)).toBeGreaterThan(9.9)
    // Wet at 12 bits: within one step of the input, and not equal to it.
    expect(worstDiff(r.out, r.input)).toBeLessThan(stepVolts(12) + 1e-5)
    expect(worstDiff(r.out, r.input)).toBeGreaterThan(0)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-ringmod'))('mod2-ringmod behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-ringmod')
  const [FREQ, SHAPE, MIX, MODE] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const BLEND = 0
  const [FIXED, TRACK, SH] = [0, 1, 2]
  const sine = (level = 5, pitch = 440) => ['audio', { wave: 2, pitch, level, mode: 0 }]
  const saw = (level = 5, pitch = 110) => ['audio', { wave: 0, pitch, level, mode: 0 }]
  // A steady 5 V input is 1 inside the core, so the output is 5 V times the
  // carrier: the tests read the carrier's frequency straight off the output.
  const steady = ['voltage', { volts: 5 }]

  // sc::ringModCarrierHz: 0.5 * 10000 ** knob. freqKnob() inverts it.
  const carrierHz = (knob) => 0.5 * 10000 ** knob
  const freqKnob = (hz) => Math.log10(hz / 0.5) / 4
  // sc::ringModTrackRatio: 0.25 * 16 ** knob, so a ratio of 2 is knob 0.75.
  const RATIO_2 = 0.75

  // The wasm on the bench. run() returns the span it ran: the CV and IN1
  // inputs, the output and the LED after each block.
  async function ringmod({
    freq = 0.55,
    shape = 0,
    mix = 1,
    blend = 0,
    presses = 0,
    source = sine(),
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    function run(seconds) {
      const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
      const r = {
        input: new Float32Array(blocks * BLOCK),
        sync: new Float32Array(blocks * BLOCK),
        out: new Float32Array(blocks * BLOCK),
        lights: [],
      }
      for (let b = 0; b < blocks; b++) {
        r.out.set(engine.process()[0].buf, b * BLOCK)
        r.input.set(engine.inputs[CV].buf, b * BLOCK)
        r.sync.set(engine.inputs[IN1].buf, b * BLOCK)
        r.lights.push(engine.lights()[0])
      }
      return r
    }
    engine.setControl(FREQ, freq)
    engine.setControl(SHAPE, shape)
    engine.setControl(MIX, mix)
    engine.setSetting(BLEND, blend)
    engine.setSource(CV, ...source)
    // Each press cycles the mode: Fixed, Track, S&H. The button's trigger
    // must see the button up for one block before the first press.
    run(BLOCK / sampleRate)
    for (let i = 0; i < presses; i++) {
      engine.setControl(MODE, 1)
      run(BLOCK / sampleRate)
      engine.setControl(MODE, 0)
      run(BLOCK / sampleRate)
    }
    // The core glides the carrier to a new frequency in a few ms.
    run(0.1)
    return { engine, run }
  }

  // The amplitude of one frequency, in volts.
  const amplitudeAt = (out, freq, sampleRate = SR) => 2 * Math.sqrt(powerAt(out, freq, sampleRate))
  const rms = (xs) => Math.sqrt(xs.reduce((a, v) => a + v * v, 0) / xs.length)
  const peak = (xs) => Math.max(...xs.map(Math.abs))

  it('starts with the audio source on the CV jack', () => {
    const jack = desc.inputs.find((j) => j.index === CV)
    expect(initialSourceKind(jack)).toBe('audio')
  })

  for (const sampleRate of [SR, 44100]) {
    it(`gives the sum and difference frequencies at half the input level each, at ${sampleRate} Hz`, async () => {
      // A sine carrier at fc times a sine at fin is half a sine at fin + fc
      // plus half a sine at fin - fc, with nothing left at fin.
      const { run } = await ringmod({ freq: freqKnob(100), sampleRate })
      const r = run(1)
      expect(amplitudeAt(r.input, 440, sampleRate)).toBeGreaterThan(4.95)
      expect(Math.abs(amplitudeAt(r.out, 540, sampleRate) - 2.5)).toBeLessThan(0.05)
      expect(Math.abs(amplitudeAt(r.out, 340, sampleRate) - 2.5)).toBeLessThan(0.05)
      expect(amplitudeAt(r.out, 440, sampleRate)).toBeLessThan(0.05)
    })
  }

  for (const knob of [0.4, 0.6, 0.8]) {
    const fc = carrierHz(knob)
    it(`moves the sidebands to 1000 +/- ${fc.toFixed(1)} Hz with the frequency knob at ${knob}`, async () => {
      const { run } = await ringmod({ freq: knob, source: sine(5, 1000) })
      const r = run(1)
      expect(amplitudeAt(r.input, 1000)).toBeGreaterThan(4.95)
      expect(Math.abs(amplitudeAt(r.out, 1000 + fc) - 2.5)).toBeLessThan(0.1)
      expect(Math.abs(amplitudeAt(r.out, 1000 - fc) - 2.5)).toBeLessThan(0.1)
      expect(amplitudeAt(r.out, 1000)).toBeLessThan(0.05)
    })
  }

  for (const knob of [0.3, 0.6, 0.9]) {
    it(`runs the carrier at 0.5 * 10000 ** ${knob} Hz in Fixed mode`, async () => {
      const { run } = await ringmod({ freq: knob, source: steady })
      const r = run(1)
      expect(Math.abs(mean(r.input) - 5)).toBeLessThan(1e-6)
      expect(Math.abs(risingZeroCrossings(r.out) - carrierHz(knob))).toBeLessThanOrEqual(1)
      // A sine carrier at full level: 5 V peak, 5 / sqrt(2) V RMS.
      expect(Math.abs(peak(r.out) - 5)).toBeLessThan(0.01)
      expect(Math.abs(rms(r.out) - 5 / Math.SQRT2)).toBeLessThan(0.02)
    })
  }

  for (const level of [5, 0.5]) {
    it(`keeps the output under the input peak at every shape, with a ${level} V input`, async () => {
      for (const shape of [0, 0.25, 0.5, 0.75, 1]) {
        const { run } = await ringmod({ shape, source: sine(level) })
        const r = run(0.5)
        expect(peak(r.input)).toBeGreaterThan(level * 0.99)
        expect(peak(r.out)).toBeLessThanOrEqual(peak(r.input) * 1.0001)
        expect(peak(r.out)).toBeGreaterThan(level * 0.9)
      }
      // A sine carrier gives 1 / sqrt(2) of the input's RMS.
      const { run } = await ringmod({ source: sine(level) })
      const r = run(1)
      expect(Math.abs(rms(r.out) / rms(r.input) - Math.SQRT1_2)).toBeLessThan(0.01)
    })
  }

  // Each shape's first and third sidebands, as a share of the input level.
  // A triangle's harmonics are 8 / pi^2 and 8 / (9 pi^2); the core's square
  // is a steep trapezoid, just under a square's 4 / pi and 4 / (3 pi). The
  // halfway sine-triangle blend keeps both waves in phase: its fundamental
  // is (1 + 8 / pi^2) / 2.
  const TRI = 8 / Math.PI ** 2
  const shapes = [
    ['sine', 0, 1 / 2, 0],
    ['halfway to triangle', 0.25, (1 + TRI) / 4, TRI / 9 / 4],
    ['triangle', 0.5, TRI / 2, TRI / 9 / 2],
  ]
  for (const [name, shape, first, third] of shapes) {
    it(`gives the ${name} carrier's sidebands: ${first.toFixed(3)} and ${third.toFixed(3)} of the input`, async () => {
      const { run } = await ringmod({ freq: freqKnob(100), shape })
      const r = run(1)
      expect(amplitudeAt(r.input, 440)).toBeGreaterThan(4.95)
      expect(Math.abs(amplitudeAt(r.out, 540) / 5 - first)).toBeLessThan(0.005)
      expect(Math.abs(amplitudeAt(r.out, 340) / 5 - first)).toBeLessThan(0.005)
      expect(Math.abs(amplitudeAt(r.out, 740) / 5 - third)).toBeLessThan(0.005)
    })
  }

  it("gives the square carrier's sidebands just under a square's 4 / pi and 4 / (3 pi)", async () => {
    const { run } = await ringmod({ freq: freqKnob(100), shape: 1 })
    const r = run(1)
    expect(amplitudeAt(r.input, 440)).toBeGreaterThan(4.95)
    const first = amplitudeAt(r.out, 540) / 5
    const third = amplitudeAt(r.out, 740) / 5
    expect(first).toBeLessThanOrEqual(2 / Math.PI + 0.002)
    expect(first).toBeGreaterThan(2 / Math.PI - 0.02)
    expect(third).toBeLessThanOrEqual(2 / (3 * Math.PI) + 0.002)
    expect(third).toBeGreaterThan(2 / (3 * Math.PI) - 0.02)
  })

  // The core's AM blend b: carrier * (1 - b / 2) + b / 2. A sine input then
  // keeps b / 2 of its level, and each sideband gets (1 - b / 2) / 2.
  for (const step of [0, 1, 2, 4]) {
    const b = step / 4
    it(`keeps ${b / 2} of the input and ${(1 - b / 2) / 2} in each sideband at AM blend ${b * 100}%`, async () => {
      const { engine, run } = await ringmod({ freq: freqKnob(100), blend: step })
      expect(engine.settings()).toEqual([step])
      const r = run(1)
      expect(amplitudeAt(r.input, 440)).toBeGreaterThan(4.95)
      expect(Math.abs(amplitudeAt(r.out, 440) / 5 - b / 2)).toBeLessThan(0.005)
      expect(Math.abs(amplitudeAt(r.out, 540) / 5 - (1 - b / 2) / 2)).toBeLessThan(0.005)
    })
  }

  it('ignores an AM blend setting outside 0 to 4', async () => {
    const { engine } = await ringmod({ blend: 2 })
    for (const v of [-1, 5]) {
      engine.setSetting(BLEND, v)
      expect(engine.settings()).toEqual([2])
    }
  })

  it('passes the input with no change at mix 0', async () => {
    const { run } = await ringmod({ shape: 1, mix: 0 })
    const r = run(0.5)
    expect(span(r.input)).toBeGreaterThan(9.9)
    expect(worstDiff(r.out, r.input)).toBeLessThan(1e-5)
  })

  it('gives half the input plus half the ring-modulated output at mix 0.5', async () => {
    const half = (await ringmod({ shape: 0.7, mix: 0.5 })).run(0.5)
    const full = (await ringmod({ shape: 0.7, mix: 1 })).run(0.5)
    expect(span(half.input)).toBeGreaterThan(9.9)
    expect(worstDiff(full.out, full.input)).toBeGreaterThan(1)
    const blend = half.input.map((x, i) => (x + full.out[i]) / 2)
    expect(worstDiff(half.out, blend)).toBeLessThan(1e-4)
  })

  it('drops the carrier an octave while IN2 is above 1 V, and not at 1 V', async () => {
    const { engine, run } = await ringmod({ freq: freqKnob(400), source: steady })
    engine.setSource(IN2, 'voltage', { volts: 1.1 })
    run(0.1)
    expect(Math.abs(risingZeroCrossings(run(1).out) - 200)).toBeLessThanOrEqual(1)
    engine.setSource(IN2, 'voltage', { volts: 1 })
    run(0.1)
    expect(Math.abs(risingZeroCrossings(run(1).out) - 400)).toBeLessThanOrEqual(1)
  })

  it('drops the carrier an octave for half of each beat with the bench clock on IN2 at 120 BPM', async () => {
    // A 50% gate: half of each second at 400 Hz and half at 200 Hz, 300
    // cycles in all, less a little for the glide at each change.
    const { engine, run } = await ringmod({ freq: freqKnob(400), source: steady })
    engine.setSource(IN2, 'clock')
    run(0.5)
    const n = risingZeroCrossings(run(2).out) / 2
    expect(n).toBeGreaterThan(290)
    expect(n).toBeLessThan(305)
  })

  // Indices where the IN1 input crosses 1 V upward: the sync trigger's edges.
  const syncEdges = (r) => risingEdges(r.sync, 1)

  it('restarts the carrier at zero on each rising edge on IN1', async () => {
    // A 100 Hz carrier and a 150 Hz clock (9000 BPM): each edge restarts
    // the sine, so the output repeats at 150 Hz.
    const { engine, run } = await ringmod({ freq: freqKnob(100), source: steady })
    engine.setBpm(9000)
    engine.setSource(IN1, 'clock')
    run(0.1)
    const r = run(1)
    const edges = syncEdges(r)
    expect(edges.length).toBeGreaterThan(140)
    // One sample after phase 0: 5 V * sin(2 pi * 100 / 48000).
    for (const i of edges) expect(Math.abs(r.out[i])).toBeLessThan(0.07)
    expect(powerAt(r.out, 150, SR)).toBeGreaterThan(10 * powerAt(r.out, 100, SR))
  })

  it('restarts the triangle and the square carrier near zero too', async () => {
    // With the triangle a quarter cycle behind the sine, a sync put the
    // carrier at -3 V (shape 0.3) or -5 V (shape 1): a click on every edge.
    for (const shape of [0.3, 0.5, 1]) {
      const { engine, run } = await ringmod({ freq: freqKnob(100), shape, source: steady })
      engine.setBpm(9000)
      engine.setSource(IN1, 'clock')
      run(0.1)
      const r = run(1)
      const edges = syncEdges(r)
      expect(edges.length).toBeGreaterThan(140)
      for (const i of edges) expect(Math.abs(r.out[i]), `shape ${shape}`).toBeLessThan(0.5)
    }
  })

  it('restarts the carrier on each beat with the bench clock on IN1 at 120 BPM', async () => {
    const { engine, run } = await ringmod({ freq: freqKnob(7), source: steady })
    engine.setSource(IN1, 'clock')
    run(0.1)
    const r = run(3)
    const edges = syncEdges(r)
    expect(edges.length).toBe(6)
    // A 7 Hz carrier is far from zero at most beats without the sync.
    for (const i of edges) expect(Math.abs(r.out[i])).toBeLessThan(0.01)
  })

  // The core's tracker starts at 220 Hz, so these tests use other pitches:
  // a test at 220 Hz would pass with no pitch search at all.
  it('tracks a 300 Hz sine in Track mode and puts the carrier at twice its pitch', async () => {
    // Carrier 600 Hz: sidebands at 300 and 900 Hz, half the input each.
    const { run } = await ringmod({ freq: RATIO_2, presses: TRACK, source: sine(5, 300) })
    run(0.5)
    const r = run(1)
    expect(amplitudeAt(r.input, 300)).toBeGreaterThan(4.95)
    expect(Math.abs(amplitudeAt(r.out, 900) - 2.5)).toBeLessThan(0.1)
    expect(Math.abs(amplitudeAt(r.out, 300) - 2.5)).toBeLessThan(0.1)
  })

  it('tracks a quiet 0.05 V sine as well as a loud one', async () => {
    const { run } = await ringmod({ freq: RATIO_2, presses: TRACK, source: sine(0.05, 300) })
    run(0.5)
    const r = run(1)
    expect(amplitudeAt(r.input, 300)).toBeGreaterThan(0.0495)
    expect(Math.abs(amplitudeAt(r.out, 900) - 0.025)).toBeLessThan(0.001)
  })

  it('tracks a 110 Hz saw and follows it to 165 Hz', async () => {
    // The frequency knob at 0.6 gives a ratio of 0.25 * 16 ** 0.6 = 1.32. A
    // ratio that is not a simple fraction keeps the sidebands of the saw's
    // harmonics apart. A saw's fundamental is 2 / pi of its peak, so its sum
    // sideband is 1 / pi of the peak.
    const ratio = 0.25 * 16 ** 0.6
    const { engine, run } = await ringmod({ freq: 0.6, presses: TRACK, source: saw(5, 110) })
    run(0.5)
    const low = run(1)
    expect(amplitudeAt(low.input, 110)).toBeGreaterThan(3)
    expect(Math.abs(amplitudeAt(low.out, 110 * (1 + ratio)) / 5 - 1 / Math.PI)).toBeLessThan(0.01)
    engine.setSource(CV, ...saw(5, 165))
    run(0.5)
    const high = run(1)
    // The tracker reads the higher saw a fraction of a hertz off, and the
    // sideband's energy spreads into the next bins.
    expect(Math.abs(amplitudeAt(high.out, 165 * (1 + ratio)) / 5 - 1 / Math.PI)).toBeLessThan(0.02)
    expect(amplitudeAt(high.out, 110 * (1 + ratio))).toBeLessThan(0.05)
  })

  it('ignores the pitch of the input in Fixed mode', async () => {
    // Without Track mode the carrier stays at 0.5 * 10000 ** 0.75 = 50 Hz.
    const { run } = await ringmod({ freq: RATIO_2, source: sine(5, 300) })
    const r = run(1)
    expect(Math.abs(amplitudeAt(r.out, 300 + carrierHz(RATIO_2)) - 2.5)).toBeLessThan(0.1)
    expect(amplitudeAt(r.out, 900)).toBeLessThan(0.05)
  })

  it('picks a new random carrier from 50 Hz to 2 kHz on each beat in S&H mode, at 120 BPM', async () => {
    const { engine, run } = await ringmod({ presses: SH, source: steady })
    engine.setSource(IN1, 'clock')
    run(0.1)
    const r = run(4)
    const edges = syncEdges(r)
    expect(edges.length).toBe(8)
    const rates = []
    for (let k = 0; k + 1 < edges.length; k++) {
      // Skip the first 50 ms of each beat: the glide to the new frequency.
      const from = edges[k] + 0.05 * SR
      const part = r.out.slice(from, edges[k + 1])
      rates.push(risingZeroCrossings(part) / (part.length / SR))
    }
    for (const hz of rates) {
      expect(hz).toBeGreaterThan(45)
      expect(hz).toBeLessThan(2050)
    }
    expect(new Set(rates.map(Math.round)).size).toBeGreaterThanOrEqual(5)
  })

  it('ignores the frequency knob in S&H mode', async () => {
    const runs = []
    for (const freq of [0.2, 0.9]) {
      const { engine, run } = await ringmod({ freq, presses: SH, source: steady })
      engine.setSource(IN1, 'clock')
      // The carrier glides from the knob's frequency before the first edge;
      // compare from the third beat on.
      run(1)
      runs.push(run(1).out)
    }
    expect(span(runs[0])).toBeGreaterThan(9)
    expect(worstDiff(runs[0], runs[1])).toBeLessThan(1e-4)
  })

  it('goes back to Fixed mode after three presses', async () => {
    const { run } = await ringmod({ freq: 0.6, presses: 3, source: steady })
    expect(Math.abs(risingZeroCrossings(run(1).out) - carrierHz(0.6))).toBeLessThanOrEqual(1)
  })

  it('goes back to Fixed mode on reset, and keeps the AM blend', async () => {
    const { engine, run } = await ringmod({ freq: 0.6, blend: 3, presses: SH, source: steady })
    engine.wm.wm_reset()
    run(0.1)
    // 75% blend on a steady 1: 0.625 * carrier + 0.375, times 5 V.
    const r = run(1)
    expect(engine.settings()).toEqual([3])
    expect(Math.abs(risingZeroCrossings(r.out.map((v) => v - 1.875)) - carrierHz(0.6))).toBeLessThanOrEqual(1)
    expect(Math.abs(mean(r.out) - 1.875)).toBeLessThan(0.02)
  })

  it('blinks the LED with a 1 Hz carrier', async () => {
    const { run } = await ringmod({ freq: freqKnob(1) })
    const r = run(2)
    expect(Math.min(...r.lights)).toBeLessThan(0.01)
    expect(Math.max(...r.lights)).toBeGreaterThan(0.99)
  })

  it('puts a control back to its default on a NaN', async () => {
    // Frequency at 0.9 and mix at 0 (dry). The defaults are 0.55 (79.4 Hz)
    // and full mix. Both prove the default path: a NaN clamped to 0 would
    // give 0.5 Hz and a dry output.
    const { engine, run } = await ringmod({ freq: 0.9, mix: 0, source: steady })
    engine.wm.wm_set_control(FREQ, NaN)
    engine.wm.wm_set_control(MIX, NaN)
    run(0.1)
    const r = run(1)
    expect(Math.abs(risingZeroCrossings(r.out) - carrierHz(0.55))).toBeLessThanOrEqual(1)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-filter'))('mod2-filter behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-filter')
  const [FREQ, SHAPE, MIX, MODE] = [0, 1, 2, 3]
  const [IN2, CV] = [0, 1]
  const MODE_SETTING = 0
  const [TILT, LP, HP, BP] = [0, 1, 2, 3]
  const sine = (pitch, level = 0.25) => ['audio', { wave: 2, pitch, level, mode: 0 }]

  // The knob mappings, as the core's comments state them.
  const cutoffHz = (knob) => 20 * 800 ** knob
  const resonanceQ = (knob) => 0.5 * 40 ** knob
  const tiltDb = (knob) => -6 + 12 * knob
  // The knob that gives Q = 1 / sqrt(2): there the -3 dB point of the
  // low-pass and the high-pass is the cutoff.
  const BUTTERWORTH = Math.log(Math.SQRT2) / Math.log(40)

  // The analytic gain of a 2-pole state-variable filter made with the
  // bilinear transform: the cutoff is prewarped, so the gain at the cutoff
  // frequency is exact at every sample rate.
  function svfGain(mode, fc, q, f, sampleRate) {
    const x = Math.tan((Math.PI * f) / sampleRate) / Math.tan((Math.PI * fc) / sampleRate)
    const den = Math.hypot(1 - x * x, x / q)
    if (mode === LP) return 1 / den
    if (mode === HP) return (x * x) / den
    return x / den
  }

  // The wasm on the bench. run() returns the span it ran: the CV and IN2
  // inputs, the output and the LED after each block.
  async function filter({
    freq = 0.5,
    shape = 0.5,
    mix = 1,
    mode = TILT,
    presses = 0,
    source = sine(440),
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    function run(seconds) {
      const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
      const r = {
        input: new Float32Array(blocks * BLOCK),
        gate: new Float32Array(blocks * BLOCK),
        out: new Float32Array(blocks * BLOCK),
        lights: [],
      }
      for (let b = 0; b < blocks; b++) {
        r.out.set(engine.process()[0].buf, b * BLOCK)
        r.input.set(engine.inputs[CV].buf, b * BLOCK)
        r.gate.set(engine.inputs[IN2].buf, b * BLOCK)
        r.lights.push(engine.lights()[0])
      }
      return r
    }
    engine.setControl(FREQ, freq)
    engine.setControl(SHAPE, shape)
    engine.setControl(MIX, mix)
    engine.setSetting(MODE_SETTING, mode)
    engine.setSource(CV, ...source)
    // The button's trigger must see the button up for one block before the
    // first press.
    run(BLOCK / sampleRate)
    for (let i = 0; i < presses; i++) {
      engine.setControl(MODE, 1)
      run(BLOCK / sampleRate)
      engine.setControl(MODE, 0)
      run(BLOCK / sampleRate)
    }
    // The core smooths the knobs at 30 Hz, and a Q of 20 at 76 Hz rings for
    // about 0.1 s: wait for both.
    run(0.6)
    return { engine, run }
  }

  // The gain at one frequency: output over input, from a 1 s run.
  async function gainAt(opts, f) {
    const { run } = await filter({ ...opts, source: sine(f, opts.level ?? 0.25), sampleRate: opts.sampleRate ?? SR })
    const r = run(1)
    const sr = opts.sampleRate ?? SR
    const input = Math.sqrt(powerAt(r.input, f, sr))
    expect(input, `input at ${f} Hz`).toBeGreaterThan(0.1 * (opts.level ?? 0.25))
    return Math.sqrt(powerAt(r.out, f, sr)) / input
  }
  const db = (g) => 20 * Math.log10(g)
  const peak = (xs) => Math.max(...xs.map(Math.abs))

  it('starts with the audio source on the CV jack, in Tilt EQ', async () => {
    const jack = desc.inputs.find((j) => j.index === CV)
    expect(initialSourceKind(jack)).toBe('audio')
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([TILT])
  })

  for (const sampleRate of [SR, 44100]) {
    for (const [name, mode] of [
      ['low-pass', LP],
      ['high-pass', HP],
    ]) {
      it(`puts the ${name} -3 dB point on 20 * 800 ** knob Hz at Q 0.707, at ${sampleRate} Hz`, async () => {
        for (const knob of [0.3, 0.6, 0.9]) {
          const g = await gainAt({ mode, freq: knob, shape: BUTTERWORTH, sampleRate }, cutoffHz(knob))
          expect(Math.abs(db(g) + 3.01), `knob ${knob}`).toBeLessThan(0.05)
        }
      })
    }
  }

  // Each filter mode against the analytic gain, over the cutoff and the
  // resonance knobs, an octave either side of the cutoff and on it. A Q of
  // 20 gives +26 dB at the cutoff, so the input is quiet enough to keep the
  // output under the soft saturation's bend.
  for (const [name, mode] of [
    ['low-pass', LP],
    ['high-pass', HP],
    ['band-pass', BP],
  ]) {
    it(`gives the ${name} gain of a 2-pole state-variable filter at each cutoff and resonance`, async () => {
      for (const freq of [0.35, 0.65]) {
        for (const shape of [0, 0.5, 1]) {
          const fc = cutoffHz(freq)
          const q = resonanceQ(shape)
          for (const f of [fc / 2, fc, fc * 2]) {
            const g = await gainAt({ mode, freq, shape, level: 0.02 }, f)
            const want = svfGain(mode, fc, q, f, SR)
            expect(Math.abs(db(g) - db(want)), `freq ${freq} shape ${shape} at ${f.toFixed(0)} Hz`).toBeLessThan(0.1)
          }
        }
      }
    })
  }

  it('gives the resonance as the gain at the cutoff: Q 0.5, 3.16 and 20', async () => {
    for (const shape of [0, 0.5, 1]) {
      const g = await gainAt({ mode: LP, freq: 0.5, shape, level: 0.02 }, cutoffHz(0.5))
      expect(Math.abs(g / resonanceQ(shape) - 1), `shape ${shape}`).toBeLessThan(0.01)
    }
  })

  it('tilts by -6 to +6 dB around the pivot, flat at the pivot and at noon', async () => {
    // The pivot is 670 Hz, the geometric middle of 30 Hz and 15 kHz, so the
    // two shelves are on their plateaus at the ends.
    const freq = Math.log(Math.sqrt(30 * 15000) / 20) / Math.log(800)
    for (const shape of [0, 0.25, 0.5, 0.75, 1]) {
      const low = db(await gainAt({ freq, shape }, 30))
      const pivot = db(await gainAt({ freq, shape }, cutoffHz(freq)))
      const high = db(await gainAt({ freq, shape }, 15000))
      expect(Math.abs(low + tiltDb(shape)), `low, shape ${shape}`).toBeLessThan(0.1)
      expect(Math.abs(pivot), `pivot, shape ${shape}`).toBeLessThan(0.05)
      expect(Math.abs(high - tiltDb(shape)), `high, shape ${shape}`).toBeLessThan(0.1)
    }
  })

  it('moves the tilt pivot with the frequency knob', async () => {
    // Full bright tilt: the pivot is at 0 dB, an octave above is boosted
    // and an octave below is cut, for each pivot.
    for (const freq of [0.3, 0.7]) {
      const fc = cutoffHz(freq)
      expect(Math.abs(db(await gainAt({ freq, shape: 1 }, fc)))).toBeLessThan(0.05)
      expect(db(await gainAt({ freq, shape: 1 }, fc * 2))).toBeGreaterThan(1)
      expect(db(await gainAt({ freq, shape: 1 }, fc / 2))).toBeLessThan(-1)
    }
  })

  it('passes a 0.5 V sine at unity gain in Tilt EQ at noon', async () => {
    // The soft saturation takes 0.02 dB off a 0.5 V sine; it takes 1.7 dB
    // off a 5 V one.
    const { run } = await filter({ source: sine(440, 0.5) })
    const r = run(1)
    expect(peak(r.input)).toBeGreaterThan(0.49)
    const g = Math.sqrt(powerAt(r.out, 440, SR) / powerAt(r.input, 440, SR))
    expect(Math.abs(db(g))).toBeLessThan(0.03)
  })

  it('stays inside +/-5 V with no NaN at full resonance, with a 5 V input on the cutoff, up to 16 kHz', async () => {
    for (const mode of [LP, HP, BP]) {
      for (const freq of [0, 0.5, 1]) {
        const { run } = await filter({ mode, freq, shape: 1, source: sine(Math.min(cutoffHz(freq), 16000), 5) })
        const r = run(0.5)
        // A 16 kHz sine sampled at 48 kHz peaks at 5 * sin(60°) = 4.33 V.
        expect(peak(r.input)).toBeGreaterThan(4.3)
        expect(r.out.every((v) => Number.isFinite(v) && Math.abs(v) <= 5)).toBe(true)
        expect(peak(r.out), `mode ${mode} freq ${freq}`).toBeGreaterThan(4)
        // The output clamp turns a NaN into a steady +5 V, which would pass
        // the two lines above. A filter that still works swings both ways.
        expect(span(r.out), `mode ${mode} freq ${freq}`).toBeGreaterThan(8)
      }
    }
  })

  it('blocks a steady 2 V input in High-pass and passes it in Low-pass', async () => {
    const steady = ['voltage', { volts: 2 }]
    const hp = (await filter({ mode: HP, freq: 0.3, source: steady })).run(0.5)
    const lp = (await filter({ mode: LP, freq: 0.3, source: steady })).run(0.5)
    expect(mean(hp.input)).toBeCloseTo(2, 5)
    expect(Math.abs(mean(hp.out))).toBeLessThan(1e-3)
    // The soft saturation bends 0.4 to 0.382: 1.91 V.
    expect(Math.abs(mean(lp.out) - 1.91)).toBeLessThan(0.01)
  })

  it('passes the input with no change at mix 0', async () => {
    const { run } = await filter({ mode: LP, freq: 0.2, mix: 0, source: sine(2000, 5) })
    const r = run(0.5)
    expect(span(r.input)).toBeGreaterThan(9.9)
    expect(worstDiff(r.out, r.input)).toBeLessThan(1e-5)
  })

  it('gives half the input plus half the filtered output at mix 0.5', async () => {
    const opts = { mode: LP, freq: 0.4, shape: 0.8, source: sine(330, 2) }
    const half = (await filter({ ...opts, mix: 0.5 })).run(0.5)
    const full = (await filter({ ...opts, mix: 1 })).run(0.5)
    expect(span(half.input)).toBeGreaterThan(3.9)
    expect(worstDiff(full.out, full.input)).toBeGreaterThan(0.5)
    const blend = half.input.map((x, i) => (x + full.out[i]) / 2)
    expect(worstDiff(half.out, blend)).toBeLessThan(1e-3)
  })

  it('passes the dry input while IN2 is above 1 V, and filters it at 1 V', async () => {
    const { engine, run } = await filter({ mode: LP, freq: 0.2, source: sine(2000, 5) })
    engine.setSource(IN2, 'voltage', { volts: 1.1 })
    const dry = run(0.2)
    expect(span(dry.input)).toBeGreaterThan(9.9)
    // Volts to the core's units and back rounds by a few float steps.
    expect(worstDiff(dry.out, dry.input)).toBeLessThan(1e-6)
    engine.setSource(IN2, 'voltage', { volts: 1 })
    run(0.2)
    // A 2 kHz sine through a 76 Hz low-pass: about -57 dB.
    expect(peak(run(0.2).out)).toBeLessThan(0.05)
  })

  it('bypasses the filter for half of each beat with the bench clock on IN2 at 120 BPM', async () => {
    const { engine, run } = await filter({ mode: LP, freq: 0.2, source: sine(2000, 5) })
    engine.setSource(IN2, 'clock')
    run(0.5)
    const r = run(2)
    let high = 0
    let low = 0
    for (let i = 0; i < r.out.length; i++) {
      if (r.gate[i] > 1) {
        high++
        expect(Math.abs(r.out[i] - r.input[i])).toBeLessThan(1e-6)
      } else if (i > 0 && r.gate[i - 1] <= 1) {
        // Skip the first sample after a fall: the filter carries on from
        // its own state, which the bypass did not touch.
        low++
        expect(Math.abs(r.out[i])).toBeLessThan(0.1)
      }
    }
    expect(high / r.out.length).toBeCloseTo(0.5, 2)
    expect(low / r.out.length).toBeGreaterThan(0.49)
  })

  it('cycles the mode with the button and shows it in the setting: Tilt, LP, HP, BP, Tilt', async () => {
    const { engine, run } = await filter({ freq: 0.5, shape: 0.5, source: sine(100, 0.1) })
    run(BLOCK / SR)
    for (const want of [LP, HP, BP, TILT]) {
      engine.setControl(MODE, 1)
      run(BLOCK / SR)
      engine.setControl(MODE, 0)
      run(BLOCK / SR)
      expect(engine.settings()).toEqual([want])
    }
  })

  it('sounds the mode that the button picked', async () => {
    // A 100 Hz sine and a 566 Hz cutoff at Q 3.16: the low-pass passes it,
    // the high-pass cuts it by 30 dB, the band-pass by 15 dB.
    const fc = cutoffHz(0.5)
    const q = resonanceQ(0.5)
    for (const [presses, mode] of [
      [1, LP],
      [2, HP],
      [3, BP],
    ]) {
      const g = await gainAt({ presses, level: 0.1 }, 100)
      expect(Math.abs(db(g) - db(svfGain(mode, fc, q, 100, SR))), `presses ${presses}`).toBeLessThan(0.1)
    }
  })

  it('moves the button on from the mode that the setting picked', async () => {
    const { engine, run } = await filter({ mode: HP })
    expect(engine.settings()).toEqual([HP])
    engine.setControl(MODE, 1)
    run(BLOCK / SR)
    engine.setControl(MODE, 0)
    run(BLOCK / SR)
    expect(engine.settings()).toEqual([BP])
  })

  it('ignores a mode setting outside 0 to 3', async () => {
    const { engine } = await filter({ mode: BP })
    for (const v of [-1, 4]) {
      engine.setSetting(MODE_SETTING, v)
      expect(engine.settings()).toEqual([BP])
    }
  })

  it('goes back to Tilt EQ on reset', async () => {
    const { engine, run } = await filter({ mode: HP, source: sine(100, 0.25) })
    engine.wm.wm_reset()
    expect(engine.settings()).toEqual([TILT])
    run(0.2)
    const r = run(1)
    // Tilt EQ at noon is flat; the high-pass cut 100 Hz by 30 dB.
    const g = Math.sqrt(powerAt(r.out, 100, SR) / powerAt(r.input, 100, SR))
    expect(Math.abs(db(g))).toBeLessThan(0.05)
  })

  it('lights the LED with the output level and puts it out to exactly 0 in silence', async () => {
    const { engine, run } = await filter({ source: sine(440, 5) })
    const loud = run(0.5)
    expect(Math.min(...loud.lights.slice(-20))).toBeGreaterThan(0.5)
    engine.setSource(CV, 'off')
    const quiet = run(3)
    // The release must reach 0, not stop on a subnormal number.
    expect(quiet.lights.at(-1)).toBe(0)
  })

  it('puts a control back to its default on a NaN', async () => {
    // Low-pass with cutoff 0.9 (8.2 kHz) and resonance 1 (Q 20). The
    // defaults are 0.5 for both: 566 Hz and Q 3.16, so a 566 Hz sine gains
    // 3.16. A NaN clamped to 0 would give a 20 Hz cutoff and cut it.
    const fc = cutoffHz(0.5)
    const { engine, run } = await filter({ mode: LP, freq: 0.9, shape: 1, source: sine(fc, 0.02) })
    engine.wm.wm_set_control(FREQ, NaN)
    engine.wm.wm_set_control(SHAPE, NaN)
    run(0.6)
    const r = run(1)
    const g = Math.sqrt(powerAt(r.out, fc, SR) / powerAt(r.input, fc, SR))
    expect(Math.abs(g / resonanceQ(0.5) - 1)).toBeLessThan(0.01)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-dynamics'))('mod2-dynamics behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-dynamics')
  const [AMOUNT, RELEASE, MIX, MODE] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const MODE_SETTING = 0
  const [COMP, LIMIT, DUCK] = [0, 1, 2]
  const sine = (pitch, level) => ['audio', { wave: 2, pitch, level, mode: 0 }]
  const steady = (volts) => ['voltage', { volts }]

  // The curves and mappings, as the core's comments state them.
  const releaseSec = (knob) => 0.03 * (1000 / 30) ** knob
  const compCurve = (a) => ({ th: -6 - 26 * a, ratio: 1.5 + 10.5 * a, makeup: 16 * a })
  const limitCurve = (a) => ({ th: -1 - 17 * a, ratio: 20, makeup: 1 + 17 * a })
  const duckDepth = (a) => 0.97 * a
  // The soft-knee gain computer (6 dB knee): the gain change in dB for a
  // level `over` dB above the threshold.
  function grDb(over, ratio, knee = 6) {
    const slope = 1 / ratio - 1
    if (over <= -knee / 2) return 0
    if (over >= knee / 2) return slope * over
    return (slope * (over + knee / 2) ** 2) / (2 * knee)
  }
  // The safety stage at the end of the core (sc::softSat), and its inverse,
  // which reads the gain back from an output sample.
  const softSat = (x) => (x > 3 ? 1 : x < -3 ? -1 : (x * (27 + x * x)) / (27 + 9 * x * x))
  function unSat(y) {
    let lo = 0
    let hi = 3
    for (let i = 0; i < 60; i++) {
      const m = (lo + hi) / 2
      if (softSat(m) < Math.abs(y)) lo = m
      else hi = m
    }
    return (Math.sign(y) * (lo + hi)) / 2
  }
  const db = (g) => 20 * Math.log10(g)
  // A steady input settles the detector on its own level, so the output is
  // the static curve: input times the gain computer's gain and the makeup.
  function staticOut(volts, { th, ratio, makeup }) {
    const x = volts / 5
    return 5 * softSat(x * 10 ** ((grDb(db(Math.abs(x)) - th, ratio) + makeup) / 20))
  }

  // The wasm on the bench. run() returns the span it ran: the three inputs,
  // the output and the LED after each block.
  async function dyn({
    amount = 0.3,
    release = 0.4,
    mix = 0,
    mode = COMP,
    presses = 0,
    source = steady(2),
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    function run(seconds) {
      const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
      const r = {
        input: new Float32Array(blocks * BLOCK),
        duck: new Float32Array(blocks * BLOCK),
        gate: new Float32Array(blocks * BLOCK),
        out: new Float32Array(blocks * BLOCK),
        lights: [],
      }
      for (let b = 0; b < blocks; b++) {
        r.out.set(engine.process()[0].buf, b * BLOCK)
        r.input.set(engine.inputs[CV].buf, b * BLOCK)
        r.duck.set(engine.inputs[IN1].buf, b * BLOCK)
        r.gate.set(engine.inputs[IN2].buf, b * BLOCK)
        r.lights.push(engine.lights()[0])
      }
      return r
    }
    engine.setControl(AMOUNT, amount)
    engine.setControl(RELEASE, release)
    engine.setControl(MIX, mix)
    engine.setSetting(MODE_SETTING, mode)
    engine.setSource(CV, ...source)
    // The triggers must see the button up and IN1 low for one block before
    // the first press or edge.
    run(BLOCK / sampleRate)
    for (let i = 0; i < presses; i++) {
      engine.setControl(MODE, 1)
      run(BLOCK / sampleRate)
      engine.setControl(MODE, 0)
      run(BLOCK / sampleRate)
    }
    // The core smooths the knobs at 25 Hz, and the detector settles on a
    // steady input within its attack: wait for both.
    run(1)
    return { engine, run }
  }

  // The gain of each output sample against its input sample, read back
  // through the soft-sat.
  const gains = (r) => r.out.map((y, i) => unSat(y / 5) / (r.input[i] / 5))
  const lastOf = (xs) => xs[xs.length - 1]

  it('starts with the audio source on the CV jack, IN1 off, in Compressor mode', async () => {
    expect(initialSourceKind(desc.inputs.find((j) => j.index === CV))).toBe('audio')
    expect(initialSourceKind(desc.inputs.find((j) => j.index === IN1))).toBe('off')
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([COMP])
  })

  for (const sampleRate of [SR, 44100]) {
    for (const [name, mode, curve] of [
      ['compressor', COMP, compCurve],
      ['limiter', LIMIT, limitCurve],
    ]) {
      it(`gives the ${name}'s static curve for a steady input, at ${sampleRate} Hz`, async () => {
        for (const amount of [0, 0.5, 1]) {
          for (const level of [-40, -25, -15, -8, -3, 0]) {
            const volts = 5 * 10 ** (level / 20)
            const { run } = await dyn({ mode, amount, source: steady(volts), sampleRate })
            const r = run(0.1)
            expect(lastOf(r.input)).toBeCloseTo(volts, 5)
            const want = staticOut(volts, curve(amount))
            expect(Math.abs(db(lastOf(r.out) / want)), `amount ${amount} level ${level}`).toBeLessThan(0.02)
          }
        }
      })
    }
  }

  it('compresses a sine at the ratio: 10 dB more in gives 10 / 12 dB more out at full amount', async () => {
    // At full amount the threshold is -32 dB: both sines are above the knee.
    const level = async (volts) => {
      const { run } = await dyn({ amount: 1, source: sine(1000, volts) })
      const r = run(1)
      expect(Math.max(...r.input), `${volts} V`).toBeGreaterThan(0.99 * volts)
      return Math.sqrt(powerAt(r.out, 1000, SR))
    }
    const rise = db((await level(5)) / (await level(5 / Math.sqrt(10))))
    expect(Math.abs(rise - 10 / 12)).toBeLessThan(0.05)
  })

  it('holds the limiter near its ceiling: 15 dB more in gives under 1.5 dB more out', async () => {
    for (const amount of [0, 1]) {
      const outs = []
      for (const level of [-15, 0]) {
        const volts = 5 * 10 ** (level / 20)
        const { run } = await dyn({ mode: LIMIT, amount, source: sine(1000, volts) })
        const r = run(1)
        expect(Math.max(...r.input)).toBeGreaterThan(0.99 * volts)
        outs.push(Math.max(...r.out.map(Math.abs)))
      }
      const rise = db(outs[1] / outs[0])
      // Full amount puts the ceiling at -18 dB, so both sines are above it.
      // At no amount the -15 dB sine is under the -1 dB ceiling.
      if (amount === 1) expect(rise, 'amount 1').toBeLessThan(1.5)
      else expect(rise, 'amount 0').toBeGreaterThan(10)
    }
  })

  it('still moves, inside +/-5 V, in Limiter mode on a 5 V step, square or sine', async () => {
    for (const source of [sine(1000, 5), ['audio', { wave: 1, pitch: 100, level: 5, mode: 0 }]]) {
      for (const amount of [0, 0.5, 1]) {
        const { engine, run } = await dyn({ mode: LIMIT, amount, source: steady(0) })
        engine.setSource(CV, ...source)
        const r = run(0.5)
        expect(Math.max(...r.input)).toBeGreaterThan(4.9)
        expect(r.out.every((v) => Number.isFinite(v) && Math.abs(v) <= 5)).toBe(true)
        // The output clamp turns a NaN into a steady +5 V, which would pass
        // the line above. A limiter that still works swings both ways.
        expect(span(r.out), `amount ${amount}`).toBeGreaterThan(7)
      }
    }
  })

  for (const sampleRate of [SR, 44100]) {
    it(`delays the audio by the 1 ms lookahead in Limiter mode only, at ${sampleRate} Hz`, async () => {
      // The ring holds 48 samples, so the delay is 1 ms but at most 47 samples.
      const lookahead = Math.min(Math.floor(0.001 * sampleRate), 47)
      for (const [mode, want] of [
        [COMP, 0],
        [LIMIT, lookahead],
        [DUCK, 0],
      ]) {
        const { engine, run } = await dyn({ mode, source: steady(0), sampleRate })
        engine.setSource(CV, ...steady(2))
        const r = run(0.01)
        expect(r.input[0]).toBe(2)
        expect(
          r.out.findIndex((v) => v !== 0),
          `mode ${mode}`,
        ).toBe(want)
      }
    })
  }

  // The time a gain trace takes to cover 63% of its change in dB.
  function t63(g, sampleRate) {
    const dbs = Array.from(g, db)
    const start = dbs[0]
    const end = lastOf(dbs)
    const i = dbs.findIndex((v) => (v - start) / (end - start) >= 0.632)
    return i / sampleRate
  }

  it('scales the compressor attack and release with the release knob, at every sample rate', async () => {
    // A steady -26 dB input, then -6 dB, then -26 dB again, at full amount.
    // The attack is 3% of the release time. Each time constant acts twice
    // (on the detector, then on the gain) and the detector's RMS half
    // follows over 10 ms, so the gain takes longer than the knob's time.
    const times = {}
    for (const sampleRate of [SR, 44100]) {
      for (const knob of [0, 1]) {
        const rel = releaseSec(knob)
        const { engine, run } = await dyn({ amount: 1, release: knob, source: steady(0.25), sampleRate })
        engine.setSource(CV, ...steady(2.5))
        const attack = t63(gains(run(rel * 0.5)), sampleRate)
        run(rel * 0.5)
        engine.setSource(CV, ...steady(0.25))
        const release = t63(gains(run(rel * 8)), sampleRate)
        expect(attack / (0.03 * rel), `attack, knob ${knob} at ${sampleRate} Hz`).toBeGreaterThan(1)
        expect(attack / (0.03 * rel), `attack, knob ${knob} at ${sampleRate} Hz`).toBeLessThan(3)
        expect(release / rel, `release, knob ${knob} at ${sampleRate} Hz`).toBeGreaterThan(2)
        expect(release / rel, `release, knob ${knob} at ${sampleRate} Hz`).toBeLessThan(4)
        times[`${sampleRate} ${knob}`] = { attack, release }
      }
    }
    for (const knob of [0, 1]) {
      const a = times[`${SR} ${knob}`]
      const b = times[`44100 ${knob}`]
      expect(Math.abs(a.attack / b.attack - 1), `attack, knob ${knob}`).toBeLessThan(0.03)
      expect(Math.abs(a.release / b.release - 1), `release, knob ${knob}`).toBeLessThan(0.03)
    }
    // The knob spans 30 ms to 1 s, 33 times. The fixed 10 ms RMS shortens
    // the span a little.
    for (const key of ['attack', 'release']) {
      const ratio = times[`${SR} 1`][key] / times[`${SR} 0`][key]
      expect(ratio, key).toBeGreaterThan(25)
      expect(ratio, key).toBeLessThan(34)
    }
  })

  // A ducker with 0.5 V on the CV jack and a manual trigger on IN1. It
  // returns the run, the gain trace and the first sample of the pulse.
  async function duckOnce({ amount = 1, release = 0.4, sampleRate = SR, seconds = 0.5 } = {}) {
    const { engine, run } = await dyn({ mode: DUCK, amount, release, source: steady(0.5), sampleRate })
    engine.setSource(IN1, 'trigger')
    // The gain on the last sample before the pulse.
    const before = lastOf(gains(run(BLOCK / sampleRate)))
    engine.fire(IN1)
    const r = run(seconds)
    // The pulse starts on the first sample of the run.
    expect(r.duck[0]).toBeGreaterThanOrEqual(1)
    return { engine, run, r, g: gains(r), before }
  }

  for (const sampleRate of [SR, 44100]) {
    it(`ducks by 97% of the amount, rises over 3 ms and recovers over the release time, at ${sampleRate} Hz`, async () => {
      for (const amount of [0.5, 1]) {
        for (const knob of [0, 0.5, 1]) {
          const rel = releaseSec(knob)
          const { r, g, before } = await duckOnce({ amount, release: knob, sampleRate, seconds: rel * 3 + 0.05 })
          expect(r.input[0]).toBe(0.5)
          expect(Math.abs(before - 1)).toBeLessThan(1e-4)
          let low = 0
          for (let i = 0; i < g.length; i++) if (g[i] < g[low]) low = i
          const tag = `amount ${amount} knob ${knob}`
          expect(Math.abs(g[low] - (1 - duckDepth(amount))), tag).toBeLessThan(1e-3)
          expect(Math.abs(low / sampleRate - 0.003), tag).toBeLessThan(2 / sampleRate)
          // A one-pole recovery: after one release time, 37% of the depth is
          // left.
          const after = g[low + Math.round(rel * sampleRate)]
          expect(Math.abs((1 - after) / duckDepth(amount) - Math.exp(-1)), tag).toBeLessThan(0.01)
        }
      }
    })
  }

  it('ramps the duck: no step of more than 1% gain from one sample to the next', async () => {
    // A jump to -30 dB in one sample clicks.
    const { g, before } = await duckOnce({ release: 0 })
    let worst = Math.abs(g[0] - before)
    for (let i = 1; i < g.length; i++) worst = Math.max(worst, Math.abs(g[i] - g[i - 1]))
    expect(Math.min(...g)).toBeLessThan(0.031)
    expect(worst).toBeLessThan(0.01)
  })

  it('ducks once on a trigger held high, and recovers while it stays high', async () => {
    const { engine, run } = await dyn({ mode: DUCK, amount: 1, release: 0, source: steady(0.5) })
    engine.setSource(IN1, ...steady(5))
    const r = run(0.3)
    const g = gains(r)
    expect(r.duck.every((v) => v === 5)).toBe(true)
    expect(Math.min(...g)).toBeLessThan(0.031)
    expect(lastOf(g)).toBeGreaterThan(0.99)
  })

  it('stays ducked under fast triggers, with no click at each retrigger', async () => {
    // A 20 Hz square on IN1 retriggers the duck every 50 ms; with a 1 s
    // release the gain never climbs far.
    const { engine, run } = await dyn({ mode: DUCK, amount: 1, release: 1, source: steady(0.5) })
    engine.setSource(IN1, 'lfo', { rate: 20, shape: 3, level: 5 })
    run(0.2)
    const r = run(1)
    const g = gains(r)
    expect(risingEdges(r.duck).length).toBeGreaterThanOrEqual(19)
    expect(Math.max(...g)).toBeLessThan(0.1)
    let worst = 0
    for (let i = 1; i < g.length; i++) worst = Math.max(worst, Math.abs(g[i] - g[i - 1]))
    expect(worst).toBeLessThan(0.01)
  })

  it('pumps once a beat with the bench clock on IN1 at 120 BPM', async () => {
    for (const knob of [0, 1]) {
      const rel = releaseSec(knob)
      const { engine, run } = await dyn({ mode: DUCK, amount: 1, release: knob, source: steady(0.5) })
      engine.setSource(IN1, 'clock')
      run(1)
      const r = run(2.5)
      const g = gains(r)
      const beat = Math.round(0.5 * SR)
      const edges = risingEdges(r.duck).filter((e) => e + beat <= g.length)
      expect(edges.length, `knob ${knob}`).toBe(4)
      // Just before the next beat (0.5 s on), the gain has recovered by
      // 1 - exp(-0.497 s / release) of the depth.
      const top = 1 - duckDepth(1) * Math.exp(-0.497 / rel)
      for (const e of edges) {
        // Deepest 3 ms after each beat.
        expect(Math.min(...g.slice(e, e + beat)), `knob ${knob}`).toBeLessThan(0.031)
        expect(Math.abs(g[e + beat - 1] - top), `knob ${knob}`).toBeLessThan(0.01)
      }
    }
  })

  it('does not duck at a change to Ducker mode after triggers in another mode', async () => {
    // A trigger in Compressor mode used to stay pending and duck the audio
    // by up to 30 dB at the change to Ducker mode.
    for (const mode of [COMP, LIMIT]) {
      const { engine, run } = await dyn({ mode, amount: 1 })
      engine.setSource(IN1, 'clock')
      expect(risingEdges(run(0.6).duck).length).toBe(1)
      engine.setSource(IN1, 'off')
      engine.setSetting(MODE_SETTING, DUCK)
      const r = run(0.3)
      expect(span(r.input) + Math.abs(mean(r.input))).toBeGreaterThan(1)
      expect(Math.max(...r.lights), `mode ${mode}`).toBe(0)
    }
  })

  it('does not go on with a duck that a mode change cut short', async () => {
    const { engine, run } = await dyn({ mode: DUCK, amount: 1, release: 1 })
    engine.setSource(IN1, 'trigger')
    run(0.05)
    engine.fire(IN1)
    expect(Math.max(...run(0.05).lights)).toBeGreaterThan(0.5)
    engine.setSetting(MODE_SETTING, COMP)
    run(0.05)
    engine.setSetting(MODE_SETTING, DUCK)
    expect(Math.max(...run(0.2).lights)).toBe(0)
  })

  it('ignores IN1 in Compressor and Limiter modes', async () => {
    for (const mode of [COMP, LIMIT]) {
      const plain = (await dyn({ mode, amount: 0.7, source: sine(220, 3) })).run(1)
      const clocked = await dyn({ mode, amount: 0.7, source: sine(220, 3) })
      clocked.engine.setSource(IN1, 'clock')
      const r = clocked.run(1)
      expect(risingEdges(r.duck).length).toBe(2)
      expect(span(r.out)).toBeGreaterThan(1)
      expect(worstDiff(r.out, plain.out), `mode ${mode}`).toBe(0)
    }
  })

  it('passes the input through only the soft-sat at full dry blend, and blends half and half at 0.5', async () => {
    const opts = { amount: 1, source: sine(330, 2) }
    const dry = (await dyn({ ...opts, mix: 1 })).run(0.5)
    const wet = (await dyn({ ...opts, mix: 0 })).run(0.5)
    const half = (await dyn({ ...opts, mix: 0.5 })).run(0.5)
    expect(span(dry.input)).toBeGreaterThan(3.9)
    expect(
      worstDiff(
        dry.out,
        dry.input.map((x) => 5 * softSat(x / 5)),
      ),
    ).toBeLessThan(1e-5)
    // Full amount gains a -8 dB sine by about +4 dB: wet and dry differ.
    expect(worstDiff(wet.out, dry.out)).toBeGreaterThan(0.5)
    const blend = half.input.map((x, i) => 5 * softSat((x / 5 + unSat(wet.out[i] / 5)) / 2))
    expect(worstDiff(half.out, blend)).toBeLessThan(1e-3)
  })

  it('passes the dry input while IN2 is above 1 V, and processes it at 1 V', async () => {
    const { engine, run } = await dyn({ amount: 1, source: sine(440, 2) })
    engine.setSource(IN2, ...steady(1.1))
    const dry = run(0.2)
    expect(span(dry.input)).toBeGreaterThan(3.9)
    // Volts to the core's units and back rounds by a few float steps.
    expect(worstDiff(dry.out, dry.input)).toBeLessThan(1e-6)
    engine.setSource(IN2, ...steady(1))
    const wet = run(0.2)
    expect(worstDiff(wet.out, wet.input)).toBeGreaterThan(0.5)
  })

  it('bypasses the module for half of each beat with the bench clock on IN2 at 120 BPM', async () => {
    const { engine, run } = await dyn({ amount: 1, source: sine(440, 2) })
    engine.setSource(IN2, 'clock')
    run(0.5)
    const r = run(2)
    let high = 0
    let wet = 0
    for (let i = 0; i < r.out.length; i++) {
      if (r.gate[i] > 1) {
        high++
        expect(Math.abs(r.out[i] - r.input[i])).toBeLessThan(1e-6)
      } else if (Math.abs(r.out[i] - r.input[i]) > 0.1) wet++
    }
    expect(high / r.out.length).toBeCloseTo(0.5, 2)
    expect(wet / r.out.length).toBeGreaterThan(0.25)
  })

  it('cycles the mode with the button and shows it in the setting: Compressor, Limiter, Ducker, Compressor', async () => {
    const { engine, run } = await dyn()
    for (const want of [LIMIT, DUCK, COMP]) {
      engine.setControl(MODE, 1)
      run(BLOCK / SR)
      engine.setControl(MODE, 0)
      run(BLOCK / SR)
      expect(engine.settings()).toEqual([want])
    }
  })

  it('sounds the mode that the button picked', async () => {
    // One press: the limiter's lookahead delays a step by 47 samples. Two
    // presses: a trigger on IN1 ducks the audio.
    const lim = await dyn({ presses: 1, source: steady(0) })
    lim.engine.setSource(CV, ...steady(2))
    expect(lim.run(0.01).out.findIndex((v) => v !== 0)).toBe(47)
    const duck = await dyn({ presses: 2, amount: 1, source: steady(0.5) })
    expect(duck.engine.settings()).toEqual([DUCK])
    duck.engine.setSource(IN1, 'trigger')
    duck.run(BLOCK / SR)
    duck.engine.fire(IN1)
    expect(Math.min(...gains(duck.run(0.05)))).toBeLessThan(0.031)
  })

  it('moves the button on from the mode that the setting picked', async () => {
    const { engine, run } = await dyn({ mode: LIMIT })
    engine.setControl(MODE, 1)
    run(BLOCK / SR)
    engine.setControl(MODE, 0)
    run(BLOCK / SR)
    expect(engine.settings()).toEqual([DUCK])
  })

  it('ignores a mode setting outside 0 to 2', async () => {
    const { engine } = await dyn({ mode: DUCK })
    for (const v of [-1, 3]) {
      engine.setSetting(MODE_SETTING, v)
      expect(engine.settings()).toEqual([DUCK])
    }
  })

  it('goes back to Compressor mode on reset', async () => {
    const { engine, run } = await dyn({ mode: LIMIT, amount: 1, source: steady(1) })
    engine.wm.wm_reset()
    expect(engine.settings()).toEqual([COMP])
    run(0.5)
    const r = run(0.1)
    // The limiter at full amount would give a very different level.
    expect(Math.abs(db(lastOf(r.out) / staticOut(1, compCurve(1))))).toBeLessThan(0.02)
  })

  it('lights the LED with the gain reduction in dB / 24, and puts it out in silence', async () => {
    for (const [mode, curve] of [
      [COMP, compCurve],
      [LIMIT, limitCurve],
    ]) {
      const volts = 5 * 10 ** (-3 / 20)
      const { engine, run } = await dyn({ mode, amount: 1, source: steady(volts) })
      const loud = run(0.2)
      const { th, ratio } = curve(1)
      const want = Math.min(-grDb(-3 - th, ratio) / 24, 1)
      expect(want).toBeGreaterThan(0.3)
      expect(Math.abs(lastOf(loud.lights) - want), `mode ${mode}`).toBeLessThan(0.005)
      engine.setSource(CV, 'off')
      const quiet = run(3)
      expect(Math.abs(lastOf(quiet.lights)), `mode ${mode}`).toBe(0)
    }
  })

  it('lights the LED with the duck depth in Ducker mode, and puts it out to exactly 0', async () => {
    // The LED is read once a block (2.7 ms), so it misses the 0.97 peak at
    // 3 ms by a little decay.
    const { run, r } = await duckOnce({ amount: 1, release: 0, seconds: 0.01 })
    expect(Math.max(...r.lights)).toBeGreaterThan(0.85)
    const later = run(0.5)
    expect(lastOf(later.lights)).toBe(0)
  })

  it('puts a control back to its default on a NaN', async () => {
    // Amount 1 and release 1 go back to the defaults, 0.3 and 0.4. A NaN
    // clamped to 0 would give amount 0 and a 30 ms release instead.
    const volts = 5 * 10 ** (-10 / 20)
    const { engine, run } = await dyn({ amount: 1, release: 1, source: steady(volts) })
    engine.wm.wm_set_control(AMOUNT, NaN)
    engine.wm.wm_set_control(RELEASE, NaN)
    run(1)
    const r = run(0.1)
    expect(Math.abs(db(lastOf(r.out) / staticOut(volts, compCurve(0.3))))).toBeLessThan(0.02)
    // The release, through the ducker's one-pole recovery.
    engine.setSetting(MODE_SETTING, DUCK)
    engine.setSource(CV, ...steady(0.5))
    engine.setSource(IN1, 'trigger')
    run(0.2)
    engine.fire(IN1)
    const d = run(0.6)
    const g = gains(d)
    let low = 0
    for (let i = 0; i < g.length; i++) if (g[i] < g[low]) low = i
    const depth = 1 - g[low]
    expect(Math.abs(depth - duckDepth(0.3))).toBeLessThan(1e-3)
    const after = g[low + Math.round(releaseSec(0.4) * SR)]
    expect(Math.abs((1 - after) / depth - Math.exp(-1))).toBeLessThan(0.01)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-chorus'))('mod2-chorus behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-chorus')
  const [RATE, DEPTH, MIX, MODE] = [0, 1, 2, 3]
  const [IN2, CV] = [0, 1]
  const MODE_SETTING = 0
  const [CHORUS_I, CHORUS_II, ENSEMBLE] = [0, 1, 2]
  const sine = (pitch, level = 5) => ['audio', { wave: 2, pitch, level, mode: 0 }]

  // The mappings and tap times, as the core's comments state them.
  const rateHz = (knob, mode) => 0.1 * 80 ** knob * (mode === CHORUS_II ? 1.6 : 1)
  const BASE_MS = { [CHORUS_I]: 4, [CHORUS_II]: 3, [ENSEMBLE]: 5 }
  const SWING_MS = { [CHORUS_I]: 1.6, [CHORUS_II]: 2.5, [ENSEMBLE]: 3.5 }

  async function chorus({ rate = 0.35, depth = 0.5, mix = 0.5, mode = CHORUS_I, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(RATE, rate)
    engine.setControl(DEPTH, depth)
    engine.setControl(MIX, mix)
    engine.setSetting(MODE_SETTING, mode)
    return engine
  }

  // Run the bench sources for `seconds`: the CV input, the output and the
  // LED after each block.
  function run(engine, seconds) {
    const blocks = Math.ceil((seconds * engine.transport.sampleRate) / BLOCK)
    const r = { input: new Float32Array(blocks * BLOCK), out: new Float32Array(blocks * BLOCK), lights: [] }
    for (let b = 0; b < blocks; b++) {
      r.out.set(engine.process()[0].buf, b * BLOCK)
      r.input.set(engine.inputs[CV].buf, b * BLOCK)
      r.lights.push(engine.lights()[0])
    }
    return r
  }

  // Play a signal of our own (volts) into the CV jack, with IN2 low, past the
  // bench sources. Returns the output.
  function play(engine, xs) {
    const out = new Float32Array(xs.length)
    for (let i = 0; i < xs.length; i += BLOCK) {
      const n = Math.min(BLOCK, xs.length - i)
      engine.inputs[CV].buf.fill(0)
      engine.inputs[CV].buf.set(xs.subarray(i, i + n))
      engine.inputs[IN2].buf.fill(0)
      engine.wm.wm_process(n)
      out.set(engine.outputs[0].buf.subarray(0, n), i)
    }
    return out
  }

  // A 5 V click every `period` samples, from sample 0.
  function clicks(sampleRate, seconds, periodMs) {
    const xs = new Float32Array(Math.round(seconds * sampleRate))
    const period = Math.round((periodMs * sampleRate) / 1000)
    for (let i = 0; i < xs.length; i += period) xs[i] = 5
    return { xs, period }
  }

  // The taps that one click made: the centroid of each run of samples above
  // `level` volts after the click, in ms after it. A tap that reads between
  // two samples splits the click over both, so the centroid is the
  // fractional delay.
  function tapsAfter(out, start, length, sampleRate, level = 0.1) {
    const taps = []
    let i = start
    while (i < start + length) {
      if (out[i] > level) {
        let s = 0
        let w = 0
        while (out[i] > level) {
          s += (i - start) * out[i]
          w += out[i]
          i++
        }
        taps.push(((s / w) * 1000) / sampleRate)
      } else i++
    }
    return taps
  }

  it('starts with the audio source on the CV jack, in Chorus I', async () => {
    const jack = desc.inputs.find((j) => j.index === CV)
    expect(initialSourceKind(jack)).toBe('audio')
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([CHORUS_I])
  })

  // At depth 0 every tap sits on the mode's base delay, so a click comes
  // out once. The core's read(1) is the sample just written, so each tap
  // is one sample shorter than its time in ms (0.02 ms at 48 kHz).
  for (const sampleRate of [SR, 44100]) {
    it(`puts a click out 4, 3 and 5 ms later (less one sample) in the three modes at depth 0, at ${sampleRate} Hz`, async () => {
      for (const mode of [CHORUS_I, CHORUS_II, ENSEMBLE]) {
        const engine = await chorus({ depth: 0, mix: 1, mode, sampleRate })
        const { xs } = clicks(sampleRate, 0.02, 1000)
        const out = play(engine, xs)
        const taps = tapsAfter(out, 0, xs.length, sampleRate)
        expect(taps.length, `mode ${mode}`).toBe(1)
        const want = BASE_MS[mode] - 1000 / sampleRate
        expect(Math.abs(taps[0] - want), `mode ${mode}`).toBeLessThan(0.002)
      }
    })
  }

  for (const sampleRate of [SR, 44100]) {
    for (const mode of [CHORUS_I, CHORUS_II]) {
      it(`swings two taps in anti-phase by +/- ${SWING_MS[mode]} ms at full depth in mode ${mode}, at ${sampleRate} Hz`, async () => {
        // A click every 10 ms for one LFO cycle at rate 0.5. Each click
        // comes out twice, once from each tap; their mean stays on the
        // base delay. The taps move a little while the clicks pass, which
        // limits the mean to about 0.03 ms.
        const engine = await chorus({ rate: 0.5, depth: 1, mix: 1, mode, sampleRate })
        const { xs, period } = clicks(sampleRate, 1.2 / rateHz(0.5, mode), 10)
        const out = play(engine, xs)
        let lo = Infinity
        let hi = -Infinity
        let pairs = 0
        const oneSample = 1000 / sampleRate
        for (let m = 0; m + period < xs.length; m += period) {
          const taps = tapsAfter(out, m, period, sampleRate)
          if (taps.length !== 2) continue
          pairs++
          expect(Math.abs((taps[0] + taps[1]) / 2 - (BASE_MS[mode] - oneSample))).toBeLessThan(0.06)
          lo = Math.min(lo, taps[0])
          hi = Math.max(hi, taps[1])
        }
        // The taps meet twice per cycle, where the click comes out once.
        expect(pairs).toBeGreaterThan(80)
        expect(Math.abs(lo - (BASE_MS[mode] - SWING_MS[mode] - oneSample))).toBeLessThan(0.01)
        expect(Math.abs(hi - (BASE_MS[mode] + SWING_MS[mode] - oneSample))).toBeLessThan(0.01)
      })
    }
  }

  for (const sampleRate of [SR, 44100, 96000]) {
    it(`spreads three Ensemble taps from 1.63 to 8.5 ms at full depth, at ${sampleRate} Hz`, async () => {
      // The slow and the fast LFO of tap 0 both start on their peak, so tap
      // 0 reaches 5 + 3.5 = 8.5 ms at once. The fast LFO runs exactly 10
      // times faster from the same phase, so it is never on its trough
      // while the slow one is: the shortest tap is 1.63 ms, not 1.5 ms.
      const engine = await chorus({ rate: 0.3, depth: 1, mix: 1, mode: ENSEMBLE, sampleRate })
      const { xs, period } = clicks(sampleRate, 3, 11)
      const out = play(engine, xs)
      let lo = Infinity
      let hi = -Infinity
      let triples = 0
      for (let m = 0; m + period < xs.length; m += period) {
        const taps = tapsAfter(out, m, period, sampleRate, 0.05)
        expect(taps.length).toBeLessThanOrEqual(3)
        if (taps.length !== 3) continue
        triples++
        lo = Math.min(lo, taps[0])
        hi = Math.max(hi, taps[2])
      }
      expect(triples).toBeGreaterThan(200)
      const oneSample = 1000 / sampleRate
      expect(lo).toBeGreaterThan(1.5)
      expect(lo).toBeLessThan(1.7)
      expect(Math.abs(hi - (8.5 - oneSample))).toBeLessThan(0.05)
    })
  }

  for (const sampleRate of [SR, 44100]) {
    it(`breathes the LED at 0.1 * 80 ** knob Hz, 1.6 times faster in Chorus II, at ${sampleRate} Hz`, async () => {
      for (const mode of [CHORUS_I, CHORUS_II, ENSEMBLE]) {
        for (const rate of [0.3, 0.7, 1]) {
          const engine = await chorus({ rate, mode, sampleRate })
          const want = rateHz(rate, mode)
          const r = run(engine, 20 / want)
          const rises = risingEdges(r.lights, 0.5)
          const hz = (rises.length - 1) / (((rises.at(-1) - rises[0]) * BLOCK) / sampleRate)
          expect(Math.abs(hz / want - 1), `mode ${mode} rate ${rate}`).toBeLessThan(0.01)
          expect(Math.min(...r.lights)).toBeLessThan(0.02)
          expect(Math.max(...r.lights)).toBeGreaterThan(0.98)
        }
      }
    })
  }

  it('cancels a steady sine twice per LFO cycle at mix 1 in Chorus I and II', async () => {
    // The two taps are 2 * swing * lfo ms apart. For a sine whose half
    // period is the widest gap (2 * swing ms), they cancel only at the two
    // ends of each LFO cycle and add where they meet, so the envelope of the
    // wet output moves at twice the LFO rate.
    for (const mode of [CHORUS_I, CHORUS_II]) {
      for (const rate of [0.5, 0.8]) {
        const f = 1000 / (4 * SWING_MS[mode])
        const engine = await chorus({ rate, depth: 1, mix: 1, mode })
        engine.setSource(CV, ...sine(f))
        const r = run(engine, 8 / rateHz(rate, mode))
        expect(span(r.input)).toBeGreaterThan(9.9)
        // The level over each period of the sine.
        const w = Math.round(SR / f)
        const env = []
        for (let i = 0; i + w <= r.out.length; i += w) {
          let s = 0
          for (let j = i; j < i + w; j++) s += r.out[j] * r.out[j]
          env.push(Math.sqrt(s / w))
        }
        const m = mean(env)
        const ac = env.map((v) => v - m)
        const want = 2 * rateHz(rate, mode)
        let best = 0
        let bestHz = 0
        for (let g = want / 3; g < want * 3; g += want / 200) {
          const p = powerAt(ac, g, SR / w)
          if (p > best) [best, bestHz] = [p, g]
        }
        expect(Math.abs(bestHz / want - 1), `mode ${mode} rate ${rate}`).toBeLessThan(0.03)
        // The dips are deep: below a tenth of the peak level.
        expect(Math.min(...env) / Math.max(...env)).toBeLessThan(0.1)
      }
    }
  })

  it('passes the input with no change at mix 0', async () => {
    for (const mode of [CHORUS_I, CHORUS_II, ENSEMBLE]) {
      const engine = await chorus({ depth: 1, mix: 0, mode })
      engine.setSource(CV, ...sine(440))
      const r = run(engine, 0.3)
      expect(span(r.input)).toBeGreaterThan(9.9)
      expect(worstDiff(r.out, r.input)).toBeLessThan(1e-5)
    }
  })

  it('gives half the input plus half the wet output at mix 0.5', async () => {
    const opts = { rate: 0.6, depth: 0.8, mode: ENSEMBLE }
    const half = await chorus({ ...opts, mix: 0.5 })
    const full = await chorus({ ...opts, mix: 1 })
    half.setSource(CV, ...sine(330, 2))
    full.setSource(CV, ...sine(330, 2))
    const h = run(half, 0.5)
    const f = run(full, 0.5)
    expect(span(h.input)).toBeGreaterThan(3.9)
    expect(worstDiff(f.out, f.input)).toBeGreaterThan(0.5)
    const blend = h.input.map((x, i) => (x + f.out[i]) / 2)
    expect(worstDiff(h.out, blend)).toBeLessThan(1e-3)
  })

  it('cuts the bass in the wet path with a one-pole high-pass at 150 Hz', async () => {
    // At depth 0 the wet output is the input, delayed and high-passed. A
    // one-pole high-pass at 150 Hz gives -10 dB at 50 Hz and -0.05 dB at
    // 1 kHz.
    const hpDb = (f) => 20 * Math.log10(f / 150 / Math.hypot(1, f / 150))
    for (const f of [50, 1000]) {
      const engine = await chorus({ depth: 0, mix: 1 })
      engine.setSource(CV, ...sine(f, 2))
      run(engine, 0.2)
      const r = run(engine, 1)
      expect(span(r.input)).toBeGreaterThan(3.9)
      const g = 10 * Math.log10(powerAt(r.out, f, SR) / powerAt(r.input, f, SR))
      expect(Math.abs(g - hpDb(f)), `${f} Hz`).toBeLessThan(0.3)
    }
  })

  it('keeps a steady full-scale sine inside +/-5 V in every mode, with no clamp needed', async () => {
    // The output is a crossfade of the input and an average of taps, and
    // the high-pass gain is below 1, so a steady sine cannot pass its own
    // peak. The high-pass overshoots on a step, so the first 0.2 s is left
    // out.
    for (const mode of [CHORUS_I, CHORUS_II, ENSEMBLE]) {
      for (const f of [50, 440, 3000]) {
        for (const [depth, mix] of [
          [0, 1],
          [1, 0.5],
          [1, 1],
        ]) {
          const engine = await chorus({ rate: 1, depth, mix, mode })
          engine.setSource(CV, ...sine(f))
          run(engine, 0.2)
          const r = run(engine, 0.5)
          expect(Math.max(...r.input)).toBeGreaterThan(4.99)
          const peak = Math.max(...r.out.map(Math.abs))
          expect(peak, `mode ${mode} ${f} Hz depth ${depth} mix ${mix}`).toBeLessThan(4.999)
          // A NaN clamps to a steady +5 V. A chorus that works swings.
          expect(span(r.out)).toBeGreaterThan(2)
        }
      }
    }
  })

  it('passes the dry input while IN2 is above 1 V', async () => {
    const engine = await chorus({ depth: 1, mix: 1 })
    engine.setSource(CV, ...sine(2000))
    engine.setSource(IN2, 'voltage', { volts: 1.1 })
    const dry = run(engine, 0.2)
    expect(span(dry.input)).toBeGreaterThan(9.9)
    expect(worstDiff(dry.out, dry.input)).toBeLessThan(1e-6)
    engine.setSource(IN2, 'voltage', { volts: 1 })
    const wet = run(engine, 0.2)
    expect(worstDiff(wet.out, wet.input)).toBeGreaterThan(1)
  })

  it('cycles the mode with the button and shows it in the setting: I, II, Ensemble, I', async () => {
    const engine = await chorus()
    run(engine, BLOCK / SR)
    for (const want of [CHORUS_II, ENSEMBLE, CHORUS_I]) {
      engine.setControl(MODE, 1)
      run(engine, BLOCK / SR)
      engine.setControl(MODE, 0)
      run(engine, BLOCK / SR)
      expect(engine.settings()).toEqual([want])
    }
  })

  it('sounds the mode that the button picked, and steps on from the mode that the setting picked', async () => {
    const engine = await chorus({ depth: 0, mix: 1, mode: CHORUS_II })
    run(engine, BLOCK / SR)
    engine.setControl(MODE, 1)
    run(engine, BLOCK / SR)
    engine.setControl(MODE, 0)
    run(engine, BLOCK / SR)
    expect(engine.settings()).toEqual([ENSEMBLE])
    engine.setSource(CV, 'off')
    play(engine, new Float32Array(1024))
    const { xs } = clicks(SR, 0.02, 1000)
    const taps = tapsAfter(play(engine, xs), 0, xs.length, SR)
    expect(taps.length).toBe(1)
    expect(Math.abs(taps[0] - (BASE_MS[ENSEMBLE] - 1000 / SR))).toBeLessThan(0.002)
  })

  it('ignores a mode setting outside 0 to 2', async () => {
    const engine = await chorus({ mode: ENSEMBLE })
    for (const v of [-1, 3]) {
      engine.setSetting(MODE_SETTING, v)
      expect(engine.settings()).toEqual([ENSEMBLE])
    }
  })

  it('clears the delay line and goes back to Chorus I on reset', async () => {
    const engine = await chorus({ depth: 1, mix: 1, mode: ENSEMBLE })
    engine.setSource(CV, ...sine(440))
    const loud = run(engine, 0.2)
    expect(span(loud.out)).toBeGreaterThan(2)
    engine.wm.wm_reset()
    expect(engine.settings()).toEqual([CHORUS_I])
    // A line that kept its audio would play its last 8.5 ms again.
    const out = play(engine, new Float32Array(2048))
    expect(out.every((v) => v === 0)).toBe(true)
  })

  it('goes to exactly 0 V in silence after audio', async () => {
    // The wet high-pass state must reach 0, not stop on a subnormal number.
    const engine = await chorus({ depth: 1, mix: 1 })
    engine.setSource(CV, ...sine(440))
    const loud = run(engine, 0.5)
    expect(span(loud.out)).toBeGreaterThan(2)
    const quiet = play(engine, new Float32Array(SR))
    expect(quiet.slice(-BLOCK).every((v) => v === 0)).toBe(true)
  })

  it('puts a control back to its default on a NaN', async () => {
    // Every default is above 0 (rate 0.35, depth 0.5, mix 0.5), and a NaN
    // clamped to 0 would give a dry output. The NaNs come before any audio,
    // so both engines start from the same LFO phase.
    const nan = await chorus({ rate: 1, depth: 1, mix: 1, mode: ENSEMBLE })
    for (const c of [RATE, DEPTH, MIX]) nan.wm.wm_set_control(c, NaN)
    const ref = await chorus({ mode: ENSEMBLE })
    nan.setSource(CV, ...sine(440))
    ref.setSource(CV, ...sine(440))
    const a = run(nan, 0.5)
    const b = run(ref, 0.5)
    expect(worstDiff(a.out, a.input)).toBeGreaterThan(0.5)
    expect(worstDiff(a.out, b.out)).toBe(0)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-flanger'))('mod2-flanger behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-flanger')
  const [RATE, FEEDBACK, MIX, SHAPE] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const [SHAPE_SETTING, DEPTH_SETTING] = [0, 1]
  const [TRI, SINE, ENV] = [0, 1, 2]
  const sine = (pitch, level = 5) => ['audio', { wave: 2, pitch, level, mode: 0 }]
  const noise = (level = 5) => ['audio', { wave: 3, pitch: 110, level, mode: 0 }]

  // The mappings, as the core's comments state them. The tap sweeps from
  // 12 ms at position 0 to 0.2 ms at position 1, on an exponential curve.
  const delayMs = (pos) => 12 * (0.2 / 12) ** pos
  const rateHz = (knob) => 0.02 * 250 ** knob
  function feedbackOf(pot) {
    const t = pot * 2 - 1
    const mag = Math.abs(t)
    if (mag < 0.08) return 0
    const m = (mag - 0.08) / 0.92
    const fb = 0.9 * m + (m > 0.95 ? (m - 0.95) * 3 : 0)
    return t < 0 ? -fb : fb
  }

  // depth is the Depth setting's step: 0 to 10, each 10 %.
  async function flanger({ rate = 0.4, feedback = 0.5, mix = 1, shape = TRI, depth = 10, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(RATE, rate)
    engine.setControl(FEEDBACK, feedback)
    engine.setControl(MIX, mix)
    engine.setSetting(SHAPE_SETTING, shape)
    engine.setSetting(DEPTH_SETTING, depth)
    return engine
  }

  // Manual mode with feedback: the Feedback knob sets the feedback while
  // the LFO runs, and keeps it when Rate goes fully left and the knob then
  // sweeps the tap.
  function goManual(engine, fbPot, pos) {
    engine.setControl(RATE, 0.5)
    engine.setControl(FEEDBACK, fbPot)
    play(engine, new Float32Array(BLOCK))
    engine.setControl(RATE, 0)
    engine.setControl(FEEDBACK, pos)
  }

  // Run the bench sources for `seconds`: the CV input, the output and the
  // LED after each block.
  function run(engine, seconds) {
    const blocks = Math.ceil((seconds * engine.transport.sampleRate) / BLOCK)
    const r = { input: new Float32Array(blocks * BLOCK), out: new Float32Array(blocks * BLOCK), lights: [] }
    for (let b = 0; b < blocks; b++) {
      r.out.set(engine.process()[0].buf, b * BLOCK)
      r.input.set(engine.inputs[CV].buf, b * BLOCK)
      r.lights.push(engine.lights()[0])
    }
    return r
  }

  // Play a signal of our own (volts) into the CV jack, past the bench
  // sources, with IN1 and IN2 low unless `in1` gives IN1. Returns the output
  // and the LED after each block.
  function play(engine, xs, in1 = null) {
    const out = new Float32Array(xs.length)
    const lights = []
    for (let i = 0; i < xs.length; i += BLOCK) {
      const n = Math.min(BLOCK, xs.length - i)
      engine.inputs[CV].buf.fill(0)
      engine.inputs[CV].buf.set(xs.subarray(i, i + n))
      engine.inputs[IN1].buf.fill(0)
      if (in1) engine.inputs[IN1].buf.set(in1.subarray(i, i + n))
      engine.inputs[IN2].buf.fill(0)
      engine.wm.wm_process(n)
      out.set(engine.outputs[0].buf.subarray(0, n), i)
      lights.push(engine.lights()[0])
    }
    out.lights = lights
    return out
  }

  // A click of `volts` every `period` samples, from sample 0.
  function clicks(sampleRate, seconds, periodMs, volts = 2) {
    const xs = new Float32Array(Math.round(seconds * sampleRate))
    const period = Math.round((periodMs * sampleRate) / 1000)
    for (let i = 0; i < xs.length; i += period) xs[i] = volts
    return { xs, period }
  }

  // The taps that one click made: the centroid of each run of samples above
  // `level` volts after the click, in ms after it. A tap that reads between
  // two samples splits the click over both, so the centroid is the
  // fractional delay.
  function tapsAfter(out, start, length, sampleRate, level = 0.05) {
    const taps = []
    let i = start
    while (i < start + length) {
      if (out[i] > level) {
        let s = 0
        let w = 0
        while (out[i] > level) {
          s += (i - start) * out[i]
          w += out[i]
          i++
        }
        taps.push(((s / w) * 1000) / sampleRate)
      } else i++
    }
    return taps
  }

  // The sum of the samples within 3 of `center`: the size of one tap, with
  // its sign.
  function tapSize(out, center) {
    let s = 0
    for (let i = Math.round(center) - 3; i <= Math.round(center) + 3; i++) s += out[i]
    return s
  }

  // Output power over input power at `freq`, in dB.
  const gainDb = (r, freq, sampleRate = SR) =>
    10 * Math.log10(powerAt(r.out, freq, sampleRate) / powerAt(r.input, freq, sampleRate))

  it('starts with the audio source on the CV jack, at Triangle and 70 % depth', async () => {
    const jack = desc.inputs.find((j) => j.index === CV)
    expect(initialSourceKind(jack)).toBe('audio')
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([TRI, 7])
  })

  // In manual mode the tap sits where the Feedback knob puts it. The core's
  // read(1) is the sample just written, so the tap is one sample shorter
  // than its time in ms (0.02 ms at 48 kHz).
  for (const sampleRate of [SR, 44100]) {
    it(`puts a click out at 12 * (0.2 / 12) ** pos ms (less one sample) in manual mode, at ${sampleRate} Hz`, async () => {
      for (const pos of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]) {
        const engine = await flanger({ rate: 0, feedback: pos, sampleRate })
        const { xs } = clicks(sampleRate, 0.02, 1000)
        const out = play(engine, xs)
        const taps = tapsAfter(out, 0, xs.length, sampleRate)
        expect(taps.length, `pos ${pos}`).toBe(1)
        expect(Math.abs(taps[0] - (delayMs(pos) - 1000 / sampleRate)), `pos ${pos}`).toBeLessThan(0.002)
      }
    })
  }

  it('scales the sweep position by the Depth setting', async () => {
    // Position 1 at 50 % depth is position 0.5: 1.55 ms. At 0 % depth the
    // tap stays on 12 ms.
    for (const [depth, pos] of [
      [5, 0.5],
      [0, 0],
      [3, 0.3],
    ]) {
      const engine = await flanger({ rate: 0, feedback: 1, depth })
      const { xs } = clicks(SR, 0.02, 1000)
      const taps = tapsAfter(play(engine, xs), 0, xs.length, SR)
      expect(taps.length, `depth ${depth}`).toBe(1)
      expect(Math.abs(taps[0] - (delayMs(pos) - 1000 / SR)), `depth ${depth}`).toBeLessThan(0.002)
    }
  })

  it('holds the tap still in manual mode, and the LED shows the position', async () => {
    const engine = await flanger({ rate: 0, feedback: 0.6, depth: 10 })
    const { xs, period } = clicks(SR, 1, 20)
    const out = play(engine, xs)
    const taps = []
    for (let m = 0; m + period < xs.length; m += period) taps.push(...tapsAfter(out, m, period, SR))
    expect(taps.length).toBeGreaterThan(45)
    expect(span(taps)).toBeLessThan(1e-4)
    expect(Math.abs(taps[0] - (delayMs(0.6) - 1000 / SR))).toBeLessThan(0.002)
    expect(out.lights.every((l) => Math.abs(l - 0.6) < 1e-6)).toBe(true)
  })

  for (const sampleRate of [SR, 44100]) {
    it(`repeats a click every 12 ms at 0 % depth, each repeat the feedback times the last, at ${sampleRate} Hz`, async () => {
      // The first tap is one sample short (see above), but the loop is the
      // full 12 ms: the tap goes back into the line on the next sample.
      const d = (12 * sampleRate) / 1000
      for (const pot of [0.1, 0.25, 0.4, 0.6, 0.75, 0.9]) {
        const fb = feedbackOf(pot)
        const engine = await flanger({ feedback: pot, depth: 0, sampleRate })
        const { xs } = clicks(sampleRate, 0.1, 1000, 1)
        const out = play(engine, xs)
        const first = tapSize(out, d - 1)
        const second = tapSize(out, 2 * d - 1)
        const third = tapSize(out, 3 * d - 1)
        expect(first, `pot ${pot}`).toBeGreaterThan(0.9)
        expect(Math.abs(second / first - fb), `pot ${pot}`).toBeLessThan(0.02 * Math.abs(fb))
        // The int16 line truncates each sample, which matters for a small
        // third tap: up to 0.005 off.
        expect(Math.abs(third / second - fb), `pot ${pot}`).toBeLessThan(0.02 * Math.abs(fb) + 0.005)
      }
    })
  }

  it('gives no repeat with the Feedback knob near its center', async () => {
    for (const pot of [0.5, 0.47, 0.53]) {
      const engine = await flanger({ feedback: pot, depth: 0 })
      const { xs } = clicks(SR, 0.1, 1000, 1)
      const out = play(engine, xs)
      expect(tapSize(out, 575)).toBeGreaterThan(0.9)
      expect(Math.abs(tapSize(out, 2 * 576 - 1))).toBeLessThan(1e-3)
    }
  })

  for (const sampleRate of [SR, 44100]) {
    it(`cuts notches at odd multiples of 1 / (2 * delay) at mix 0.5, at ${sampleRate} Hz`, async () => {
      // With no feedback, half the input plus half the tap cancels where the
      // tap is half a period late, and doubles where it is a whole period
      // late. The tap is one sample short of the formula.
      for (const pos of [0.3, 0.6]) {
        const tap = delayMs(pos) / 1000 - 1 / sampleRate
        for (const k of [1, 3]) {
          const engine = await flanger({ rate: 0, feedback: pos, mix: 0.5, sampleRate })
          engine.setSource(CV, ...sine(Math.round(k / (2 * tap)), 1))
          run(engine, 0.1)
          const notch = run(engine, 0.5)
          expect(span(notch.input)).toBeGreaterThan(1.99)
          // A whole number of hertz is up to 0.5 Hz off the notch.
          expect(gainDb(notch, Math.round(k / (2 * tap)), sampleRate), `pos ${pos} k ${k}`).toBeLessThan(-25)
          const peakHz = Math.round((k + 1) / (2 * tap))
          engine.setSource(CV, ...sine(peakHz, 1))
          run(engine, 0.1)
          const peak = run(engine, 0.5)
          expect(Math.abs(gainDb(peak, peakHz, sampleRate)), `pos ${pos} k ${k}`).toBeLessThan(0.3)
        }
      }
    })
  }

  it('puts the comb peaks at multiples of 1 / delay with positive feedback and half a step up with negative', async () => {
    // Wet only, tap at 1.55 ms: peaks every 645.5 Hz. The peak gain is
    // 1 / (1 - |fb|), and halfway between two peaks it is 1 / (1 + |fb|).
    const loop = delayMs(0.5) / 1000
    for (const pot of [0.9, 0.1, 0.75, 0.25]) {
      const fb = feedbackOf(pot)
      const engine = await flanger({ mix: 1 })
      goManual(engine, pot, 0.5)
      const at = fb > 0 ? [2, 2.5] : [2.5, 2]
      const [peakHz, dipHz] = at.map((k) => k / loop)
      // A quiet sine keeps the soft clip in the loop out of the way.
      engine.setSource(CV, ...sine(peakHz, 0.1))
      run(engine, 0.3)
      const peak = run(engine, 0.5)
      expect(span(peak.input)).toBeGreaterThan(0.19)
      engine.setSource(CV, ...sine(dipHz, 0.1))
      run(engine, 0.3)
      const dip = run(engine, 0.5)
      const peakDb = gainDb(peak, peakHz)
      const dipDb = gainDb(dip, dipHz)
      expect(Math.abs(peakDb - 20 * Math.log10(1 / (1 - Math.abs(fb)))), `pot ${pot}`).toBeLessThan(0.5)
      expect(Math.abs(dipDb - 20 * Math.log10(1 / (1 + Math.abs(fb)))), `pot ${pot}`).toBeLessThan(0.5)
    }
  })

  for (const sampleRate of [SR, 44100]) {
    it(`sweeps the LED at 0.02 * 250 ** knob Hz with the triangle and the sine, at ${sampleRate} Hz`, async () => {
      for (const shape of [TRI, SINE]) {
        for (const rate of [0.5, 0.8, 1]) {
          const engine = await flanger({ rate, shape, sampleRate })
          const want = rateHz(rate)
          const r = run(engine, (rate === 0.5 ? 8 : 20) / want)
          const rises = risingEdges(r.lights, 0.5)
          const hz = (rises.length - 1) / (((rises.at(-1) - rises[0]) * BLOCK) / sampleRate)
          expect(Math.abs(hz / want - 1), `shape ${shape} rate ${rate}`).toBeLessThan(0.01)
          expect(Math.min(...r.lights)).toBeLessThan(0.02)
          expect(Math.max(...r.lights)).toBeGreaterThan(0.98)
        }
      }
    })
  }

  it('sweeps linearly with the triangle and dwells at the ends with the sine', async () => {
    // A triangle spends half its time in the middle half of its range, a
    // raised cosine one third.
    for (const [shape, want] of [
      [TRI, 1 / 2],
      [SINE, 1 / 3],
    ]) {
      const engine = await flanger({ rate: 0.9, shape })
      const r = run(engine, 10 / rateHz(0.9))
      const middle = r.lights.filter((l) => l > 0.25 && l < 0.75).length / r.lights.length
      expect(Math.abs(middle - want), `shape ${shape}`).toBeLessThan(0.02)
    }
  })

  it('limits the sweep to the Depth setting', async () => {
    for (const depth of [3, 5, 8]) {
      const engine = await flanger({ rate: 0.7, depth })
      const r = run(engine, 3 / rateHz(0.7))
      expect(Math.abs(Math.max(...r.lights) - depth / 10), `depth ${depth}`).toBeLessThan(0.01)
      expect(Math.min(...r.lights)).toBeLessThan(0.01)
    }
  })

  it('starts the sweep again from its long end on a rising edge at IN1', async () => {
    const engine = await flanger({ rate: 0.3 })
    const before = play(engine, new Float32Array(Math.round(1.5 * SR)))
    expect(before.lights.at(-1)).toBeGreaterThan(0.2)
    // IN1 low for one block, then high: the trigger starts uninitialized.
    const in1 = new Float32Array(2 * BLOCK).fill(5, BLOCK)
    const after = play(engine, new Float32Array(2 * BLOCK), in1)
    expect(after.lights[0]).toBeGreaterThan(0.2)
    expect(after.lights[1]).toBeLessThan(0.01)
  })

  it('drives the sweep with the input level in Envelope: a 30 Hz attack and a 2 Hz release', async () => {
    // A steady 1 V is a level of 0.2, and the sweep position is twice the
    // level. A one-pole follower at fc Hz has a time constant of
    // 1 / (2 pi fc): 5.3 ms up and 79.6 ms down.
    const engine = await flanger({ shape: ENV })
    play(engine, new Float32Array(BLOCK))
    const up = play(engine, new Float32Array(SR / 2).fill(1))
    const tUp = (4 * BLOCK) / SR
    const tauUp = -tUp / Math.log(1 - up.lights[3] / 0.4)
    expect(Math.abs(tauUp / (1 / (2 * Math.PI * 30)) - 1)).toBeLessThan(0.02)
    expect(Math.abs(up.lights.at(-1) - 0.4)).toBeLessThan(1e-4)
    const down = play(engine, new Float32Array(SR / 2))
    const tDown = (40 * BLOCK) / SR
    const tauDown = -tDown / Math.log(down.lights[39] / 0.4)
    expect(Math.abs(tauDown / (1 / (2 * Math.PI * 2)) - 1)).toBeLessThan(0.02)
  })

  it('moves the tap with the input level in Envelope: shorter when louder', async () => {
    const taps = []
    for (const volts of [0.5, 1.5]) {
      const engine = await flanger({ shape: ENV, depth: 10 })
      // A steady level, then a click on top of it. The click is short, so it
      // moves the follower only a little: the tap gets up to 0.7 % shorter.
      const xs = new Float32Array(SR / 2).fill(volts)
      xs[SR / 4] += 1
      const out = play(engine, xs)
      const base = out[SR / 4 - 1]
      const pos = (2 * volts) / 5
      const t = tapsAfter(
        out.map((v) => v - base),
        SR / 4,
        SR / 8,
        SR,
        0.01,
      )
      expect(t.length, `${volts} V`).toBe(1)
      const want = delayMs(pos) - 1000 / SR
      expect(Math.abs(t[0] / want - 1), `${volts} V`).toBeLessThan(0.015)
      taps.push(t[0])
    }
    expect(taps[1]).toBeLessThan(taps[0] / 2)
  })

  it('stays bounded at the full feedback of either sign, and still moves after 10 s', async () => {
    // The last few percent of the knob take the loop gain above 1, and the
    // soft clip in the loop limits it below full scale.
    for (const pot of [0, 1]) {
      for (const src of [sine(440), noise()]) {
        const engine = await flanger({ rate: 0.6, feedback: pot, mix: 1 })
        engine.setSource(CV, ...src)
        const r = run(engine, 10)
        expect(span(r.input)).toBeGreaterThan(9)
        expect(r.out.every(Number.isFinite)).toBe(true)
        expect(
          r.out.reduce((m, v) => Math.max(m, Math.abs(v)), 0),
          `pot ${pot}`,
        ).toBeLessThan(4.99)
        const tail = r.out.subarray(r.out.length - SR / 2)
        expect(span(tail), `pot ${pot}`).toBeGreaterThan(4)
        expect(Math.abs(mean(tail)), `pot ${pot}`).toBeLessThan(0.1)
      }
    }
  })

  it('ends a feedback tail at exactly 0 V', async () => {
    // The delay line holds int16 samples, so a decaying tail stops below one
    // step and the output is then exactly 0. This says nothing about the DC
    // blocker in the feedback loop: its state does not reach the output, so
    // no test here can see whether it stops on a subnormal number.
    for (const pot of [0.05, 0.95]) {
      const engine = await flanger({ feedback: pot, mix: 1 })
      engine.setSource(CV, ...noise())
      const loud = run(engine, 0.3)
      expect(span(loud.out)).toBeGreaterThan(4)
      const quiet = play(engine, new Float32Array(SR))
      expect(quiet.slice(-BLOCK).every((v) => v === 0)).toBe(true)
    }
  })

  it('plays on in Envelope mode after a NaN on the audio input', async () => {
    // The shared NaN test runs the Triangle shape, which does not read the
    // envelope follower. A NaN used to stay in the follower for good.
    const engine = await flanger({ shape: ENV, mix: 0.5 })
    engine.setSource(CV, 'voltage', { volts: NaN })
    run(engine, 0.1)
    engine.setSource(CV, ...sine(440, 2))
    run(engine, 0.5)
    const loud = run(engine, 0.3)
    expect(span(loud.out)).toBeGreaterThan(2)
    expect(loud.lights.every((v) => Number.isFinite(v) && v > 0.3)).toBe(true)
    // The follower still follows: the LED falls when the input goes quiet.
    engine.setSource(CV, ...sine(440, 0.2))
    expect(run(engine, 1).lights.at(-1)).toBeLessThan(0.3)
  })

  it('stays bounded at 192 kHz, where the delay memory is full, at full feedback of each sign', async () => {
    for (const pot of [0, 1]) {
      const engine = await flanger({ feedback: pot, mix: 1, sampleRate: 192000 })
      engine.setSource(CV, ...noise())
      const r = run(engine, 2)
      expect(span(r.input)).toBeGreaterThan(9)
      expect(span(r.out)).toBeGreaterThan(4)
      expect(shareAbove(r.out, 4.99), `feedback ${pot}`).toBeLessThan(0.01)
      expect(Math.abs(mean(r.out)), `feedback ${pot}`).toBeLessThan(0.5)
    }
  })

  it('puts the Envelope LED at exactly 0 after 10 s of silence', async () => {
    // The follower state must reach 0, not stop on a subnormal number.
    const engine = await flanger({ shape: ENV })
    play(engine, new Float32Array(SR / 2).fill(5))
    expect(engine.lights()[0]).toBeGreaterThan(0.99)
    engine.setSource(CV, 'off')
    engine.process()
    runSilent(engine, 10)
    expect(engine.lights()[0]).toBe(0)
  })

  it('passes the input with no change at mix 0', async () => {
    for (const shape of [TRI, SINE, ENV]) {
      const engine = await flanger({ feedback: 0.9, mix: 0, shape })
      engine.setSource(CV, ...sine(440))
      const r = run(engine, 0.3)
      expect(span(r.input)).toBeGreaterThan(9.9)
      expect(worstDiff(r.out, r.input)).toBeLessThan(1e-5)
    }
  })

  it('gives half the input plus half the wet output at mix 0.5', async () => {
    const opts = { rate: 0.7, feedback: 0.8, shape: SINE }
    const half = await flanger({ ...opts, mix: 0.5 })
    const full = await flanger({ ...opts, mix: 1 })
    half.setSource(CV, ...sine(330, 2))
    full.setSource(CV, ...sine(330, 2))
    const h = run(half, 0.5)
    const f = run(full, 0.5)
    expect(span(h.input)).toBeGreaterThan(3.9)
    expect(worstDiff(f.out, f.input)).toBeGreaterThan(0.5)
    const blend = h.input.map((x, i) => (x + f.out[i]) / 2)
    expect(worstDiff(h.out, blend)).toBeLessThan(1e-3)
  })

  it('passes the dry input while IN2 is above 1 V', async () => {
    const engine = await flanger({ feedback: 0.9, mix: 1 })
    engine.setSource(CV, ...sine(2000))
    engine.setSource(IN2, 'voltage', { volts: 1.1 })
    const dry = run(engine, 0.2)
    expect(span(dry.input)).toBeGreaterThan(9.9)
    expect(worstDiff(dry.out, dry.input)).toBeLessThan(1e-6)
    engine.setSource(IN2, 'voltage', { volts: 1 })
    const wet = run(engine, 0.2)
    expect(worstDiff(wet.out, wet.input)).toBeGreaterThan(1)
  })

  it('cycles the shape with the button and shows it in the setting: Triangle, Sine, Envelope, Triangle', async () => {
    const engine = await flanger()
    run(engine, BLOCK / SR)
    for (const want of [SINE, ENV, TRI]) {
      engine.setControl(SHAPE, 1)
      run(engine, BLOCK / SR)
      engine.setControl(SHAPE, 0)
      run(engine, BLOCK / SR)
      expect(engine.settings()).toEqual([want, 10])
    }
  })

  it('sounds the shape that the button picked, and steps on from the shape that the setting picked', async () => {
    // From Sine, one press gives Envelope. In silence the envelope sweep
    // sits at 0, where an LFO would move the LED.
    const engine = await flanger({ rate: 1, shape: SINE })
    engine.setSource(CV, 'off')
    run(engine, BLOCK / SR)
    engine.setControl(SHAPE, 1)
    run(engine, BLOCK / SR)
    engine.setControl(SHAPE, 0)
    expect(engine.settings()).toEqual([ENV, 10])
    const r = run(engine, 0.5)
    expect(r.lights.every((l) => l === 0)).toBe(true)
    engine.setSetting(SHAPE_SETTING, TRI)
    expect(Math.max(...run(engine, 0.5).lights)).toBeGreaterThan(0.9)
  })

  it('ignores a shape outside 0 to 2 and a depth outside 0 to 10', async () => {
    const engine = await flanger({ shape: ENV, depth: 4 })
    for (const v of [-1, 3]) engine.setSetting(SHAPE_SETTING, v)
    for (const v of [-1, 11]) engine.setSetting(DEPTH_SETTING, v)
    expect(engine.settings()).toEqual([ENV, 4])
  })

  it('clears the delay line and goes back to Triangle and 70 % depth on reset', async () => {
    const engine = await flanger({ feedback: 0.95, shape: SINE, depth: 3 })
    engine.setSource(CV, ...sine(440))
    const loud = run(engine, 0.2)
    expect(span(loud.out)).toBeGreaterThan(2)
    engine.wm.wm_reset()
    expect(engine.settings()).toEqual([TRI, 7])
    // A line that kept its audio would play its last 12 ms again.
    const out = play(engine, new Float32Array(2048))
    expect(out.every((v) => v === 0)).toBe(true)
  })

  it('puts a control back to its default on a NaN', async () => {
    // Every default is above 0 (rate 0.4, feedback 0.5, mix 0.5). A NaN
    // clamped to 0 would give manual mode, full negative feedback and a
    // dry output. The NaNs come before any audio, so both engines start
    // from the same LFO phase.
    const nan = await flanger({ rate: 1, feedback: 1, mix: 1, depth: 7 })
    for (const c of [RATE, FEEDBACK, MIX]) nan.wm.wm_set_control(c, NaN)
    const ref = await flanger({ rate: 0.4, feedback: 0.5, mix: 0.5, depth: 7 })
    nan.setSource(CV, ...sine(440))
    ref.setSource(CV, ...sine(440))
    const a = run(nan, 0.5)
    const b = run(ref, 0.5)
    expect(worstDiff(a.out, a.input)).toBeGreaterThan(0.5)
    expect(worstDiff(a.out, b.out)).toBe(0)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-phaser'))('mod2-phaser behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-phaser')
  const [RATE, FEEDBACK, MIX, STAGES] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const [STAGES_SETTING, DEPTH_SETTING] = [0, 1]
  const [S4, S6, S8] = [0, 1, 2]
  const sine = (pitch, level = 5) => ['audio', { wave: 2, pitch, level, mode: 0 }]
  const noise = (level = 5) => ['audio', { wave: 3, pitch: 110, level, mode: 0 }]

  // The theory, from the core's comments. The sweep corner is
  // 632 * 2 ** (sweep * depth * 2.66) Hz, with the sweep from -1 to +1. Each
  // stage is a first-order allpass with the bilinear warp g = tan(pi f / fs),
  // and stage i has g times its detune. Such a stage turns the phase by
  // -2 * atan(tan(pi f / fs) / g): -90 degrees at its corner, -180 at
  // Nyquist. The gain of each stage is 1 at every frequency.
  const DETUNE = [1.0, 1.07, 0.94, 1.13, 0.89, 1.19, 0.84, 1.25]
  const cornerHz = (pos, depth) => 632 * 2 ** ((2 * pos - 1) * depth * 2.66)
  const rateHz = (knob) => 0.02 * 400 ** knob
  const feedbackOf = (pot) => 0.92 * pot
  const stagesOf = (sel) => 4 + 2 * sel
  function chainPhase(f, fc, n, fs) {
    const g = Math.tan((Math.PI * fc) / fs)
    const t = Math.tan((Math.PI * f) / fs)
    let p = 0
    for (let i = 0; i < n; i++) p -= 2 * Math.atan(t / (g * DETUNE[i]))
    return p
  }
  // The phase of the DC blocker in the feedback loop: y = x - x1 + 0.998 y1.
  function dcBlockerPhase(f, fs) {
    const w = (2 * Math.PI * f) / fs
    const num = Math.atan2(Math.sin(w), 1 - Math.cos(w))
    const den = Math.atan2(0.998 * Math.sin(w), 1 - 0.998 * Math.cos(w))
    return num - den
  }
  // The frequency where phase(f) crosses `target`; phase must fall with f.
  function solve(phase, target, fs) {
    let lo = 1
    let hi = fs * 0.4999
    for (let k = 0; k < 80; k++) {
      const mid = Math.sqrt(lo * hi)
      if (phase(mid) > target) lo = mid
      else hi = mid
    }
    return Math.sqrt(lo * hi)
  }
  // N stages at mix 0.5 cut N / 2 notches, where the chain's phase is an odd
  // multiple of -180 degrees. Between two notches the phase is a whole turn
  // and the gain is 1.
  const notches = (fc, n, fs) =>
    Array.from({ length: n / 2 }, (_, k) => solve((f) => chainPhase(f, fc, n, fs), -(2 * k + 1) * Math.PI, fs))
  const peaks = (fc, n, fs) =>
    Array.from({ length: n / 2 - 1 }, (_, k) => solve((f) => chainPhase(f, fc, n, fs), -(2 * k + 2) * Math.PI, fs))

  // depth is the Depth setting's step: 0 to 10, each 10 %.
  async function phaser({ rate = 0.4, feedback = 0, mix = 0.5, stages = S4, depth = 8, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(RATE, rate)
    engine.setControl(FEEDBACK, feedback)
    engine.setControl(MIX, mix)
    engine.setSetting(STAGES_SETTING, stages)
    engine.setSetting(DEPTH_SETTING, depth)
    return engine
  }

  // Manual mode with feedback: the Resonance knob sets the feedback while
  // the LFO runs, and keeps it when Rate goes fully left and the knob then
  // sets the sweep position.
  function goManual(engine, fbPot, pos) {
    engine.setControl(RATE, 0.5)
    engine.setControl(FEEDBACK, fbPot)
    play(engine, new Float32Array(BLOCK))
    engine.setControl(RATE, 0)
    engine.setControl(FEEDBACK, pos)
  }

  // Run the bench sources for `seconds`: the CV input, the output and the
  // LED after each block.
  function run(engine, seconds) {
    const blocks = Math.ceil((seconds * engine.transport.sampleRate) / BLOCK)
    const r = { input: new Float32Array(blocks * BLOCK), out: new Float32Array(blocks * BLOCK), lights: [] }
    for (let b = 0; b < blocks; b++) {
      r.out.set(engine.process()[0].buf, b * BLOCK)
      r.input.set(engine.inputs[CV].buf, b * BLOCK)
      r.lights.push(engine.lights()[0])
    }
    return r
  }

  // Play a signal of our own (volts) into the CV jack, past the bench
  // sources, with IN1 and IN2 low unless `in1` gives IN1. Returns the output
  // and the LED after each block.
  function play(engine, xs, in1 = null) {
    const out = new Float32Array(xs.length)
    const lights = []
    for (let i = 0; i < xs.length; i += BLOCK) {
      const n = Math.min(BLOCK, xs.length - i)
      engine.inputs[CV].buf.fill(0)
      engine.inputs[CV].buf.set(xs.subarray(i, i + n))
      engine.inputs[IN1].buf.fill(0)
      if (in1) engine.inputs[IN1].buf.set(in1.subarray(i, i + n))
      engine.inputs[IN2].buf.fill(0)
      engine.wm.wm_process(n)
      out.set(engine.outputs[0].buf.subarray(0, n), i)
      lights.push(engine.lights()[0])
    }
    out.lights = lights
    return out
  }

  // A sine of any frequency (the bench source takes whole hertz).
  function tone(freq, sampleRate, seconds, volts = 1) {
    const xs = new Float32Array(Math.round(seconds * sampleRate))
    for (let i = 0; i < xs.length; i++) xs[i] = volts * Math.sin((2 * Math.PI * freq * i) / sampleRate)
    return xs
  }

  // Play a sine of `freq` and give output power over input power at `freq`,
  // in dB, after 0.2 s for the transient to end.
  function toneGainDb(engine, freq, volts = 1) {
    const fs = engine.transport.sampleRate
    const xs = tone(freq, fs, 0.6, volts)
    const out = play(engine, xs)
    const skip = Math.round(0.2 * fs)
    expect(span(xs.subarray(skip))).toBeGreaterThan(1.99 * volts)
    return 10 * Math.log10(powerAt(out.subarray(skip), freq, fs) / powerAt(xs.subarray(skip), freq, fs))
  }

  it('starts with the audio source on the CV jack, at 4 stages and 80 % depth', async () => {
    const jack = desc.inputs.find((j) => j.index === CV)
    expect(initialSourceKind(jack)).toBe('audio')
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([S4, 8])
  })

  for (const sampleRate of [SR, 44100]) {
    it(`cuts N / 2 notches where the allpass theory puts them, for 4, 6 and 8 stages, at ${sampleRate} Hz`, async () => {
      // Manual mode, sweep position 0.5: the corner is 632 Hz at any depth.
      for (const sel of [S4, S6, S8]) {
        const n = stagesOf(sel)
        const ns = notches(632, n, sampleRate)
        expect(ns.length).toBe(n / 2)
        for (const f of ns) {
          const engine = await phaser({ rate: 0, feedback: 0.5, stages: sel, sampleRate })
          expect(toneGainDb(engine, f), `${n} stages, notch ${f.toFixed(1)} Hz`).toBeLessThan(-40)
        }
        for (const f of peaks(632, n, sampleRate)) {
          const engine = await phaser({ rate: 0, feedback: 0.5, stages: sel, sampleRate })
          expect(Math.abs(toneGainDb(engine, f)), `${n} stages, peak ${f.toFixed(1)} Hz`).toBeLessThan(0.05)
        }
      }
    })
  }

  it('moves the corner from 100 Hz to 4 kHz on an exponential curve in manual mode', async () => {
    // Position 0 and 1 at full depth are the ends of the sweep. At 50 %
    // depth, position 1 is half the octaves up from 632 Hz: 1589 Hz.
    expect(Math.abs(cornerHz(0, 1) - 100)).toBeLessThan(0.5)
    expect(Math.abs(cornerHz(1, 1) - 4000)).toBeLessThan(10)
    for (const [pos, depth] of [
      [0, 10],
      [0.25, 10],
      [1, 10],
      [1, 5],
    ]) {
      const fc = cornerHz(pos, depth / 10)
      for (const f of notches(fc, 4, SR)) {
        const engine = await phaser({ rate: 0, feedback: pos, depth })
        expect(toneGainDb(engine, f), `pos ${pos} depth ${depth} notch ${f.toFixed(1)} Hz`).toBeLessThan(-40)
      }
    }
  })

  it('gives the input level at every frequency with the wet output only', async () => {
    // An allpass chain is flat; the phaser's notches come from the mix.
    for (const sel of [S4, S8]) {
      for (const pos of [0, 0.5, 1]) {
        for (const f of [60, 250, 1000, 3000, 9000]) {
          const engine = await phaser({ rate: 0, feedback: pos, mix: 1, stages: sel, depth: 10 })
          expect(Math.abs(toneGainDb(engine, f)), `${stagesOf(sel)} stages pos ${pos} ${f} Hz`).toBeLessThan(0.05)
        }
      }
    }
  })

  for (const sampleRate of [SR, 44100]) {
    it(`raises each resonant peak to 1 / (1 - feedback), where the loop with its one-sample delay is a whole turn, at ${sampleRate} Hz`, async () => {
      // Wet only, corner 632 Hz. The loop is the chain, one sample of delay
      // and the DC blocker. Halfway between two peaks the gain is
      // 1 / (1 + feedback).
      const T = 1 / sampleRate
      for (const sel of [S4, S8]) {
        const n = stagesOf(sel)
        const loop = (f) => chainPhase(f, 632, n, sampleRate) - 2 * Math.PI * f * T + dcBlockerPhase(f, sampleRate)
        const peakHz = solve(loop, -2 * Math.PI, sampleRate)
        const dipHz = solve(loop, -3 * Math.PI, sampleRate)
        for (const pot of [0.25, 0.5, 0.75, 1]) {
          const fb = feedbackOf(pot)
          const engine = await phaser({ mix: 1, stages: sel, sampleRate })
          goManual(engine, pot, 0.5)
          // A quiet sine keeps the soft clip in the loop out of the way: at
          // 0.05 V it already takes 0.25 dB off the full resonance.
          const peakDb = toneGainDb(engine, peakHz, 0.005)
          const dipDb = toneGainDb(engine, dipHz, 0.005)
          expect(Math.abs(peakDb - 20 * Math.log10(1 / (1 - fb))), `${n} stages pot ${pot}`).toBeLessThan(0.1)
          expect(Math.abs(dipDb - 20 * Math.log10(1 / (1 + fb))), `${n} stages pot ${pot}`).toBeLessThan(0.1)
        }
        // Without the delay the first peak would sit where the chain alone
        // is a whole turn, and rise to 1 / (1 - feedback) there. With the
        // delay the loop is short of a whole turn at that frequency, and the
        // gain is 1 / |1 - feedback * e^(j * shortfall)|.
        const noDelayHz = solve((f) => chainPhase(f, 632, n, sampleRate), -2 * Math.PI, sampleRate)
        const shortfall = loop(noDelayHz) + 2 * Math.PI
        const fb = feedbackOf(1)
        const wantDb = -20 * Math.log10(Math.hypot(1 - fb * Math.cos(shortfall), fb * Math.sin(shortfall)))
        const engine = await phaser({ mix: 1, stages: sel, sampleRate })
        goManual(engine, 1, 0.5)
        const atNoDelay = toneGainDb(engine, noDelayHz, 0.005)
        expect(Math.abs(atNoDelay - wantDb), `${n} stages`).toBeLessThan(0.1)
        // With 4 stages the gap to the peak is large enough to see.
        if (n === 4) expect(20 * Math.log10(1 / (1 - fb)) - atNoDelay).toBeGreaterThan(1.5)
      }
    })
  }

  for (const sampleRate of [SR, 44100]) {
    it(`sweeps the LED as a sine at 0.02 * 400 ** knob Hz, at ${sampleRate} Hz`, async () => {
      for (const rate of [0.5, 0.8, 1]) {
        const engine = await phaser({ rate, sampleRate })
        const want = rateHz(rate)
        const r = run(engine, (rate === 0.5 ? 8 : 20) / want)
        const rises = risingEdges(r.lights, 0.5)
        const hz = (rises.length - 1) / (((rises.at(-1) - rises[0]) * BLOCK) / sampleRate)
        expect(Math.abs(hz / want - 1), `rate ${rate}`).toBeLessThan(0.01)
        expect(Math.min(...r.lights)).toBeLessThan(0.02)
        expect(Math.max(...r.lights)).toBeGreaterThan(0.98)
        // A sine spends one third of its time in the middle half of its range.
        const middle = r.lights.filter((l) => l > 0.25 && l < 0.75).length / r.lights.length
        expect(Math.abs(middle - 1 / 3), `rate ${rate}`).toBeLessThan(0.02)
      }
    })
  }

  it('holds the notch still at 0 % depth and moves it with the LFO at full depth', async () => {
    const f = notches(632, 4, SR)[0]
    const still = await phaser({ rate: 0.9, depth: 0 })
    expect(toneGainDb(still, f)).toBeLessThan(-40)
    const moving = await phaser({ rate: 0.9, depth: 10 })
    expect(toneGainDb(moving, f)).toBeGreaterThan(-10)
  })

  it('shows the sweep position on the LED in manual mode', async () => {
    const engine = await phaser({ rate: 0, feedback: 0.3 })
    const out = play(engine, new Float32Array(SR / 2))
    expect(out.lights.every((l) => Math.abs(l - 0.3) < 1e-6)).toBe(true)
  })

  it('starts the sweep again from its center on a rising edge at IN1', async () => {
    const engine = await phaser({ rate: 0.3 })
    const before = play(engine, new Float32Array(Math.round(1.5 * SR)))
    expect(Math.abs(before.lights.at(-1) - 0.5)).toBeGreaterThan(0.2)
    // IN1 low for one block, then high: the trigger starts uninitialized.
    const in1 = new Float32Array(2 * BLOCK).fill(5, BLOCK)
    const after = play(engine, new Float32Array(2 * BLOCK), in1)
    expect(Math.abs(after.lights[0] - 0.5)).toBeGreaterThan(0.2)
    expect(Math.abs(after.lights[1] - 0.5)).toBeLessThan(0.01)
  })

  it('stays bounded at full resonance for every stage count, and still moves after 10 s', async () => {
    // The soft clip in the loop limits the feedback to 0.92 * 1, so the
    // chain's input stays below the input plus 0.92.
    for (const sel of [S4, S6, S8]) {
      for (const src of [sine(440, 2.5), noise(2.5)]) {
        const engine = await phaser({ rate: 0.6, feedback: 1, mix: 1, stages: sel, depth: 10 })
        engine.setSource(CV, ...src)
        const r = run(engine, 10)
        expect(span(r.input)).toBeGreaterThan(4.9)
        expect(r.out.every(Number.isFinite)).toBe(true)
        const tail = r.out.subarray(r.out.length - SR / 2)
        expect(span(tail), `${stagesOf(sel)} stages`).toBeGreaterThan(4)
        expect(Math.abs(mean(tail)), `${stagesOf(sel)} stages`).toBeLessThan(0.1)
        expect(shareAbove(tail, 4.99), `${stagesOf(sel)} stages`).toBeLessThan(0.2)
      }
    }
  })

  it('stays bounded at full resonance while the stage count changes every 50 ms', async () => {
    const engine = await phaser({ rate: 0.8, feedback: 1, mix: 1, depth: 10 })
    engine.setSource(CV, ...noise(2.5))
    let worst = 0
    for (let k = 0; k < 60; k++) {
      engine.setSetting(STAGES_SETTING, k % 3)
      const r = run(engine, 0.05)
      expect(r.out.every(Number.isFinite)).toBe(true)
      worst = Math.max(worst, span(r.out))
    }
    expect(worst).toBeGreaterThan(4)
    const tail = run(engine, 0.5)
    expect(span(tail.out)).toBeGreaterThan(4)
    expect(Math.abs(mean(tail.out))).toBeLessThan(0.2)
  })

  it('starts a stage that comes back from silence, not from the signal it held', async () => {
    // Eight stages play noise, four stages then play out the tail into
    // silence, and the four stages that sat out come back. They used to
    // hold the noise of the time they left and play it out again.
    for (const fb of [0, 1]) {
      const engine = await phaser({ rate: 0.7, feedback: fb, mix: 1, stages: S8 })
      engine.setSource(CV, ...noise())
      expect(span(run(engine, 0.3).out)).toBeGreaterThan(4)
      engine.setSetting(STAGES_SETTING, S4)
      engine.setSource(CV, 'off')
      engine.process()
      const quiet = play(engine, new Float32Array(SR))
      expect(quiet.slice(-BLOCK).every((v) => v === 0)).toBe(true)
      engine.setSetting(STAGES_SETTING, S8)
      const back = play(engine, new Float32Array(BLOCK * 8))
      expect(
        back.every((v) => v === 0),
        `feedback ${fb}`,
      ).toBe(true)
    }
  })

  it('ends a tail at exactly 0 V', async () => {
    // Each allpass stage would decay into the subnormal range and stay
    // there, and the last one is the wet output. The DC blocker in the
    // feedback loop has the same fix, but no test here can see it: its
    // state goes through the stages, which snap it to 0 first.
    for (const sel of [S4, S8]) {
      for (const fb of [0, 1]) {
        const engine = await phaser({ rate: 0.3, feedback: fb, mix: 1, stages: sel })
        engine.setSource(CV, ...noise())
        expect(span(run(engine, 0.3).out)).toBeGreaterThan(4)
        engine.setSource(CV, 'off')
        engine.process()
        const quiet = play(engine, new Float32Array(2 * SR))
        expect(
          quiet.slice(-BLOCK).every((v) => v === 0),
          `${stagesOf(sel)} stages feedback ${fb}`,
        ).toBe(true)
      }
    }
  })

  it('plays on at 8 stages and full resonance after a NaN on the audio input', async () => {
    // The shared NaN test runs 4 stages with no feedback, so it reads
    // neither the last four stages nor the loop.
    for (const volts of [NaN, Infinity]) {
      const engine = await phaser({ rate: 0.7, feedback: 1, stages: S8 })
      engine.setSource(CV, ...sine(440, 2))
      run(engine, 0.2)
      engine.setSource(CV, 'voltage', { volts })
      const bad = run(engine, 0.1)
      expect(bad.out.every(Number.isFinite)).toBe(true)
      expect(shareAbove(bad.out.subarray(bad.out.length / 2), 4.9), `${volts} V`).toBeLessThan(0.01)
      engine.setSource(CV, ...sine(440, 2))
      run(engine, 0.5)
      const loud = run(engine, 0.5)
      expect(span(loud.out), `${volts} V`).toBeGreaterThan(2)
      expect(shareAbove(loud.out, 4.9), `${volts} V`).toBeLessThan(0.01)
      expect(Math.abs(mean(loud.out)), `${volts} V`).toBeLessThan(0.1)
    }
  })

  it('passes the input with no change at mix 0', async () => {
    for (const sel of [S4, S6, S8]) {
      const engine = await phaser({ feedback: 1, mix: 0, stages: sel })
      engine.setSource(CV, ...sine(440))
      const r = run(engine, 0.3)
      expect(span(r.input)).toBeGreaterThan(9.9)
      expect(worstDiff(r.out, r.input)).toBeLessThan(1e-5)
    }
  })

  it('gives half the input plus half the wet output at mix 0.5', async () => {
    const opts = { rate: 0.7, feedback: 0.6, stages: S6 }
    const half = await phaser({ ...opts, mix: 0.5 })
    const full = await phaser({ ...opts, mix: 1 })
    half.setSource(CV, ...sine(330, 2))
    full.setSource(CV, ...sine(330, 2))
    const h = run(half, 0.5)
    const f = run(full, 0.5)
    expect(span(h.input)).toBeGreaterThan(3.9)
    expect(worstDiff(f.out, f.input)).toBeGreaterThan(0.5)
    const blend = h.input.map((x, i) => (x + f.out[i]) / 2)
    expect(worstDiff(h.out, blend)).toBeLessThan(1e-3)
  })

  it('passes the dry input while IN2 is above 1 V', async () => {
    const engine = await phaser({ feedback: 0.9, mix: 1 })
    engine.setSource(CV, ...sine(2000))
    engine.setSource(IN2, 'voltage', { volts: 1.1 })
    const dry = run(engine, 0.2)
    expect(span(dry.input)).toBeGreaterThan(9.9)
    expect(worstDiff(dry.out, dry.input)).toBeLessThan(1e-6)
    engine.setSource(IN2, 'voltage', { volts: 1 })
    const wet = run(engine, 0.2)
    expect(worstDiff(wet.out, wet.input)).toBeGreaterThan(1)
  })

  it('cycles the stage count with the button and shows it in the setting: 4, 6, 8, 4', async () => {
    const engine = await phaser()
    run(engine, BLOCK / SR)
    for (const want of [S6, S8, S4]) {
      engine.setControl(STAGES, 1)
      run(engine, BLOCK / SR)
      engine.setControl(STAGES, 0)
      run(engine, BLOCK / SR)
      expect(engine.settings()).toEqual([want, 8])
    }
  })

  it('sounds the stage count that the button picked, stepping on from the count that the setting picked', async () => {
    // From 6 stages, one press gives 8: the notches move to the 8-stage
    // places.
    const engine = await phaser({ rate: 0, feedback: 0.5, stages: S6 })
    play(engine, new Float32Array(BLOCK))
    engine.setControl(STAGES, 1)
    play(engine, new Float32Array(BLOCK))
    engine.setControl(STAGES, 0)
    expect(engine.settings()).toEqual([S8, 8])
    for (const f of notches(632, 8, SR)) expect(toneGainDb(engine, f), `notch ${f.toFixed(1)} Hz`).toBeLessThan(-40)
    // The 6-stage notches do not fall on 8-stage notches.
    expect(toneGainDb(engine, notches(632, 6, SR)[1])).toBeGreaterThan(-10)
  })

  it('ignores a stage count outside 0 to 2 and a depth outside 0 to 10', async () => {
    const engine = await phaser({ stages: S8, depth: 4 })
    for (const v of [-1, 3]) engine.setSetting(STAGES_SETTING, v)
    for (const v of [-1, 11]) engine.setSetting(DEPTH_SETTING, v)
    expect(engine.settings()).toEqual([S8, 4])
  })

  it('clears the stages and the loop and goes back to 4 stages and 80 % depth on reset', async () => {
    const engine = await phaser({ feedback: 1, mix: 1, stages: S8, depth: 3 })
    engine.setSource(CV, ...sine(440))
    const loud = run(engine, 0.2)
    expect(span(loud.out)).toBeGreaterThan(2)
    engine.wm.wm_reset()
    expect(engine.settings()).toEqual([S4, 8])
    // A stage or a loop that kept its state would ring on in silence.
    const out = play(engine, new Float32Array(2048))
    expect(out.every((v) => v === 0)).toBe(true)
  })

  it('puts a control back to its default on a NaN', async () => {
    // The rate and the mix have defaults above 0 (0.4 and 0.5). A NaN
    // clamped to 0 would give manual mode and a dry output. The NaNs come
    // before any audio, so both engines start from the same LFO phase. The
    // core also keeps a NaN depth or sweep position out of its allpass
    // coefficient, but the glue never passes it one, so no test here can
    // see that.
    const nan = await phaser({ rate: 1, feedback: 0.5, mix: 1 })
    for (const c of [RATE, MIX]) nan.wm.wm_set_control(c, NaN)
    const ref = await phaser({ rate: 0.4, feedback: 0.5, mix: 0.5 })
    nan.setSource(CV, ...sine(440))
    ref.setSource(CV, ...sine(440))
    const a = run(nan, 0.5)
    const b = run(ref, 0.5)
    expect(worstDiff(a.out, a.input)).toBeGreaterThan(0.5)
    expect(worstDiff(a.out, b.out)).toBe(0)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-comb'))('mod2-comb behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-comb')
  const [TUNE, FEEDBACK, MIX, MODE] = [0, 1, 2, 3]
  const [IN2, CV] = [0, 1]
  const [MODE_SETTING, QUANTIZE_SETTING, DAMP_SETTING] = [0, 1, 2]
  const [FB, FF, BOTH] = [0, 1, 2]
  // The hardware's rate, 150 MHz / 4096.
  const HW = 150e6 / 4096
  const noise = (level = 5) => ['audio', { wave: 3, pitch: 110, level, mode: 0 }]

  // The mappings, as the core's comments state them. With Quantize off the
  // tune is 20 * 100 ** knob Hz, and the feedback is linear from -0.998 to
  // +0.998.
  const tuneHz = (knob) => 20 * 100 ** knob
  const knobFor = (hz) => Math.log(hz / 20) / Math.log(100)
  const feedbackOf = (pot) => (pot - 0.5) * 2 * 0.998

  // damp is the Damping setting's step: 0 to 10, each 10 %.
  async function comb({ tune = 0.5, feedback = 1, mix = 1, mode = FB, quantize = 0, damp = 0, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(TUNE, tune)
    engine.setControl(FEEDBACK, feedback)
    engine.setControl(MIX, mix)
    engine.setSetting(MODE_SETTING, mode)
    engine.setSetting(QUANTIZE_SETTING, quantize)
    engine.setSetting(DAMP_SETTING, damp)
    return engine
  }

  // Play a signal of our own (volts) into the CV jack, past the bench
  // sources, with IN2 low unless `in2` gives it. Returns the output and the
  // LED after each block.
  function play(engine, xs, in2 = null) {
    const out = new Float32Array(xs.length)
    const lights = []
    for (let i = 0; i < xs.length; i += BLOCK) {
      const n = Math.min(BLOCK, xs.length - i)
      engine.inputs[CV].buf.fill(0)
      engine.inputs[CV].buf.set(xs.subarray(i, i + n))
      engine.inputs[IN2].buf.fill(0)
      if (in2) engine.inputs[IN2].buf.set(in2.subarray(i, i + n))
      engine.wm.wm_process(n)
      out.set(engine.outputs[0].buf.subarray(0, n), i)
      lights.push(engine.lights()[0])
    }
    out.lights = lights
    return out
  }

  // Press and release the Mode button. The bench holds a press for one
  // block of its own process(), so the press goes through it.
  function press(engine) {
    engine.setControl(MODE, 1)
    renderJacks(engine, BLOCK / SR)
    engine.setControl(MODE, 0)
    renderJacks(engine, BLOCK / SR)
  }

  // One click of `volts` at sample 0, then silence.
  function click(sampleRate, seconds, volts = 2.5) {
    const xs = new Float32Array(Math.round(seconds * sampleRate))
    xs[0] = volts
    return xs
  }

  const sineWave = (hz, seconds, sampleRate = SR, volts = 1) =>
    Float32Array.from(
      { length: Math.round(seconds * sampleRate) },
      (_, i) => volts * Math.sin((2 * Math.PI * hz * i) / sampleRate),
    )

  // The signal under a Hann window, so that a strong partial does not leak
  // onto its neighbors.
  const hann = (xs) => xs.map((v, i) => v * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (xs.length - 1))))

  // The frequency of the strongest partial within 60 cents of `hz`: a
  // 1-cent grid, then a 0.05-cent grid around its best point.
  function peakHz(xs, hz, sampleRate) {
    const w = hann(xs)
    let best = 0
    let bestP = -1
    for (const [from, to, step] of [
      [-60, 60, 1],
      [-1, 1, 0.05],
    ]) {
      const center = best
      for (let c = center + from; c <= center + to + 1e-9; c += step) {
        const p = powerAt(w, hz * 2 ** (c / 1200), sampleRate)
        if (p > bestP) {
          bestP = p
          best = c
        }
      }
    }
    return hz * 2 ** (best / 1200)
  }

  const cents = (hz, ref) => 1200 * Math.log2(hz / ref)

  // The ring that one click makes: the output from 3 periods after the
  // click, at least 40 periods or 0.5 s long.
  function ring(engine, fundHz, sampleRate) {
    const period = sampleRate / fundHz
    const out = play(engine, click(sampleRate, Math.max(0.5, 40 / fundHz) + 3 / fundHz))
    return out.subarray(Math.round(3 * period))
  }

  // Output power over input power at `freq`, in dB, for a sine of our own
  // after 0.3 s to settle.
  function toneGainDb(engine, freq, sampleRate = SR, volts = 1) {
    const xs = sineWave(freq, 0.8, sampleRate, volts)
    const out = play(engine, xs)
    const from = Math.round(0.3 * sampleRate)
    expect(span(xs.subarray(from))).toBeGreaterThan(1.9 * volts)
    return 10 * Math.log10(powerAt(out.subarray(from), freq, sampleRate) / powerAt(xs.subarray(from), freq, sampleRate))
  }

  // Power at `hz`, in dB, in windows of `win` seconds from `from` to `to`
  // seconds; returns the slope of a straight-line fit in dB per second.
  function decayRate(out, hz, sampleRate, from, to, win = 0.1) {
    const xs = []
    const ys = []
    const n = Math.round(win * sampleRate)
    for (let t = from; t + win <= to + 1e-9; t += win) {
      const a = Math.round(t * sampleRate)
      xs.push(t + win / 2)
      ys.push(10 * Math.log10(powerAt(hann(out.subarray(a, a + n)), hz, sampleRate)))
    }
    const mx = mean(xs)
    const my = mean(ys)
    let num = 0
    let den = 0
    xs.forEach((x, i) => {
      num += (x - mx) * (ys[i] - my)
      den += (x - mx) ** 2
    })
    return num / den
  }

  it('starts with the audio source on the CV jack, at Feedback, Quantize on and 30 % damping', async () => {
    const jack = desc.inputs.find((j) => j.index === CV)
    expect(initialSourceKind(jack)).toBe('audio')
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([FB, 1, 3])
  })

  // A click at full feedback rings at the tuned pitch. The damping low-pass
  // in the loop delays the ring; the core shortens the line by that delay.
  // Without that, full damping rang 17 cents flat at 20 Hz and 140 cents
  // flat at 200 Hz. Full damping kills a high note in a few periods, so it
  // has no pitch to measure there.
  for (const sampleRate of [SR, 44100]) {
    it(`rings at 20 * 100 ** knob Hz after a click, with no damping and with full damping, at ${sampleRate} Hz`, async () => {
      for (const [damp, knobs, tol] of [
        [0, [0, 0.25, 0.5, 0.75, 1], 3],
        [10, [0, 0.25, 0.5], 6],
      ]) {
        for (const knob of knobs) {
          const want = tuneHz(knob)
          const engine = await comb({ tune: knob, damp, sampleRate })
          const r = ring(engine, want, sampleRate)
          expect(span(r), `damp ${damp} knob ${knob}`).toBeGreaterThan(0.01)
          const c = cents(peakHz(r, want, sampleRate), want)
          expect(Math.abs(c), `damp ${damp} knob ${knob}: ${c.toFixed(2)} cents`).toBeLessThan(tol)
        }
      }
    })
  }

  it('rings an octave lower with negative feedback, with full damping too', async () => {
    for (const damp of [0, 10]) {
      for (const knob of [0.25, 0.5]) {
        const want = tuneHz(knob) / 2
        const engine = await comb({ tune: knob, feedback: 0, damp })
        const r = ring(engine, want, SR)
        expect(span(r)).toBeGreaterThan(0.01)
        const c = cents(peakHz(r, want, SR), want)
        expect(Math.abs(c), `damp ${damp} knob ${knob}: ${c.toFixed(2)} cents`).toBeLessThan(6)
      }
    }
  })

  it('snaps the tune to semitones above 20 Hz while Quantize is on', async () => {
    // Knob 0.51 is 210.9 Hz free: 41 semitones above 20 Hz, 211.9 Hz, is
    // the nearest.
    const want = 20 * 2 ** (41 / 12)
    const free = tuneHz(0.51)
    const on = ring(await comb({ tune: 0.51, quantize: 1 }), want, SR)
    expect(Math.abs(cents(peakHz(on, want, SR), want))).toBeLessThan(2)
    const off = ring(await comb({ tune: 0.51, quantize: 0 }), free, SR)
    expect(Math.abs(cents(peakHz(off, free, SR), free))).toBeLessThan(2)
  })

  it('rings every harmonic with positive feedback, and only the odd ones of half the pitch with negative', async () => {
    const f0 = 220
    const tune = knobFor(f0)
    const db = (r, hz) => 10 * Math.log10(powerAt(hann(r), hz, SR))
    const pos = ring(await comb({ tune }), f0, SR)
    const neg = ring(await comb({ tune, feedback: 0 }), f0 / 2, SR)
    expect(span(pos)).toBeGreaterThan(0.05)
    expect(span(neg)).toBeGreaterThan(0.05)
    // Positive: 220, 440, 660, 880 Hz all ring, and the odd multiples of
    // 110 Hz between them do not.
    const posHarm = [1, 2, 3, 4].map((k) => db(pos, k * f0))
    const posGaps = [1, 3, 5, 7].map((k) => db(pos, (k * f0) / 2))
    expect(Math.min(...posHarm) - Math.max(...posGaps)).toBeGreaterThan(30)
    // Negative: 110, 330, 550, 770 Hz ring, and 220, 440, 660 Hz do not.
    const negOdd = [1, 3, 5, 7].map((k) => db(neg, (k * f0) / 2))
    const negEven = [2, 4, 6].map((k) => db(neg, (k * f0) / 2))
    expect(Math.min(...negOdd) - Math.max(...negEven)).toBeGreaterThan(30)
  })

  for (const sampleRate of [SR, 44100]) {
    it(`gives each pass around the loop the feedback times the last, at ${sampleRate} Hz`, async () => {
      // The sum of the samples in one pass is the click times the loop's
      // gain at DC, which is the feedback: the damping low-pass and the
      // interpolation pass DC at a gain of 1. So the ring decays by the
      // feedback each period, and T60 is -3 / log10(|feedback|) periods. A
      // quiet click keeps the soft limiter in the loop out of the way.
      const f0 = 220
      const d = sampleRate / f0
      const pass = (out, k) =>
        out.subarray(Math.round((k - 0.5) * d), Math.round((k + 0.5) * d)).reduce((a, v) => a + v, 0)
      for (const pot of [0, 0.1, 0.25, 0.4, 0.6, 0.75, 0.9, 1]) {
        const fb = feedbackOf(pot)
        const engine = await comb({ tune: knobFor(f0), feedback: pot, sampleRate })
        const out = play(engine, click(sampleRate, 0.05, 0.5))
        const first = pass(out, 1)
        const second = pass(out, 2)
        expect(Math.abs(first), `pot ${pot}`).toBeGreaterThan(0.4 * Math.abs(fb))
        expect(Math.abs(first / 0.5 - fb), `pot ${pot}`).toBeLessThan(0.01 * Math.abs(fb) + 0.002)
        expect(Math.abs(second / first - fb), `pot ${pot}`).toBeLessThan(0.01 * Math.abs(fb) + 0.002)
      }
    })
  }

  it('gives no ring with the Feedback knob at its center, or while IN2 is above 1 V', async () => {
    const d = SR / 220
    const after = (out) => out.subarray(Math.round(0.5 * d)).reduce((m, v) => Math.max(m, Math.abs(v)), 0)
    const center = play(await comb({ tune: knobFor(220), feedback: 0.5 }), click(SR, 0.05))
    expect(center[0]).toBeGreaterThan(2)
    expect(after(center)).toBe(0)
    const open = play(await comb({ tune: knobFor(220) }), click(SR, 0.05))
    expect(after(open)).toBeGreaterThan(1)
    // The core smooths the feedback, so the gate takes hold at once but
    // the knob would glide.
    const kill = play(
      await comb({ tune: knobFor(220) }),
      click(SR, 0.05),
      new Float32Array(Math.round(0.05 * SR)).fill(1.1),
    )
    expect(kill[0]).toBeGreaterThan(2)
    expect(after(kill)).toBe(0)
  })

  // The hardware's sound is the reference. The firmware's loop low-pass had
  // the coefficient 2 pi fc dt, clamped at 0.99, at 36,621 Hz; at any rate
  // the core makes the cutoff in hertz that this coefficient gives at
  // 36,621 Hz. The clamp holds every cutoff above 5,770 Hz, so damping up to
  // 60 % (cutoffs from 14 kHz down to 5.8 kHz) gives the ring of no damping,
  // at every rate.
  it('gives the same ring at 0 to 60 % damping, and at 80 % shortens the high harmonics and barely the fundamental', async () => {
    // The 13th harmonic of 220 Hz and the fundamental, from 0.05 to 0.35 s
    // after a 5 V click. At 80 %, 3,040 Hz gave a coefficient of 0.52 at
    // 36,621 Hz: a cutoff of 4.3 kHz. That takes 1.5 dB per pass from the
    // 13th harmonic at 48 kHz (68 dB in 0.2 s) and 0.49 dB in 0.2 s from the
    // fundamental at any rate. The int16 line adds up to 0.6 dB at 96 kHz,
    // where the click is quieter.
    const f0 = 220
    async function drop(damp, sampleRate, k) {
      const r = play(await comb({ tune: knobFor(f0), damp, sampleRate }), click(sampleRate, 0.4, 5))
      const part = (a, b) => hann(r.subarray(Math.round(a * sampleRate), Math.round(b * sampleRate)))
      const early = powerAt(part(0.05, 0.15), k * f0, sampleRate)
      const late = powerAt(part(0.25, 0.35), k * f0, sampleRate)
      expect(early).toBeGreaterThan(0)
      return { db: 10 * Math.log10(early / late), r }
    }
    for (const sampleRate of [HW, SR, 96000]) {
      const none = await drop(0, sampleRate, 13)
      for (const damp of [3, 6]) {
        const same = await drop(damp, sampleRate, 13)
        expect(worstDiff(same.r, none.r), `${sampleRate} Hz, damp ${damp}`).toBe(0)
      }
      const high = (await drop(8, sampleRate, 13)).db - none.db
      const low = (await drop(8, sampleRate, 1)).db - (await drop(0, sampleRate, 1)).db
      expect(high, `${sampleRate} Hz`).toBeGreaterThan(15)
      expect(Math.abs(low), `${sampleRate} Hz`).toBeLessThan(1.5)
    }
  })

  it('decays the 13th harmonic at no damping as the hardware does, at 36,621 Hz and at 48 kHz', async () => {
    // A ring at 220 Hz, tuned to a whole number of samples per period so
    // that the line's interpolation takes almost nothing; no damping; a 5 V
    // click. The low-pass at no damping has the hardware's coefficient, 0.99
    // at 36,621 Hz, which is a cutoff of -ln(0.01) * 36,621 / (2 pi) =
    // 26.8 kHz; at 48 kHz that cutoff is a coefficient of 0.97. With the
    // feedback of 0.998 and the interpolation, the loop then takes 0.038 dB
    // per pass from the 13th harmonic (2.9 kHz) at 36,621 Hz and 0.054 dB at
    // 48 kHz: T60 7.1 s and 5.1 s (the int16 line moves these a little; 6.6 s
    // and 5.6 s measured). The cutoff does not give the same response at
    // both rates, as 26.8 kHz is above the Nyquist frequency of 48 kHz. The
    // rule before this one put the cutoff at 14 kHz at every rate: the
    // low-pass alone took 0.11 to 0.13 dB per pass, and the T60 was 2.7 s
    // at 36,621 Hz and 2.6 s at 48 kHz (measured).
    const t60 = {}
    for (const sampleRate of [HW, SR]) {
      const f0 = sampleRate / Math.round(sampleRate / 220)
      const out = play(await comb({ tune: knobFor(f0), sampleRate }), click(sampleRate, 2.2, 5))
      t60[sampleRate] = -60 / decayRate(out, 13 * f0, sampleRate, 0.1, 2.1)
    }
    const label = `T60 ${t60[HW].toFixed(2)} s at 36,621 Hz, ${t60[SR].toFixed(2)} s at 48 kHz`
    expect(t60[HW], label).toBeGreaterThan(5)
    expect(t60[SR], label).toBeGreaterThan(4)
    expect(t60[SR] / t60[HW], label).toBeGreaterThan(0.7)
    expect(t60[SR] / t60[HW], label).toBeLessThan(1)
  })

  it('stays bounded at full feedback of either sign, still moves after 10 s, and dies to exactly 0 V in silence', async () => {
    // The feedback stops at 0.998 and the soft limiter in the loop has a
    // gain of at most 1, so the comb never self-oscillates: with no input
    // the ring ends. The int16 line ends it at exactly 0.
    for (const pot of [0, 1]) {
      const engine = await comb({ tune: knobFor(220), feedback: pot })
      engine.setSource(CV, ...noise())
      const r = renderJacks(engine, 10)
      expect(span(r.ins[CV])).toBeGreaterThan(9)
      expect(r.outs[0].every(Number.isFinite)).toBe(true)
      expect(shareAbove(r.outs[0], 4.99), `pot ${pot}`).toBeLessThan(0.01)
      const tail = r.outs[0].subarray(r.outs[0].length - SR / 2)
      expect(span(tail), `pot ${pot}`).toBeGreaterThan(4)
      expect(Math.abs(mean(tail)), `pot ${pot}`).toBeLessThan(0.1)
      const quiet = play(engine, new Float32Array(12 * SR))
      expect(span(quiet.subarray(0, SR)), `pot ${pot}`).toBeGreaterThan(0.1)
      expect(
        quiet.slice(-BLOCK).every((v) => v === 0),
        `pot ${pot}`,
      ).toBe(true)
    }
  })

  it('stays silent from silence at full feedback', async () => {
    for (const pot of [0, 1]) {
      const out = play(await comb({ feedback: pot }), new Float32Array(2 * SR))
      expect(out.every((v) => v === 0)).toBe(true)
    }
  })

  for (const sampleRate of [SR, 44100]) {
    it(`cuts notches at odd multiples of half the pitch in Feedforward, at ${sampleRate} Hz`, async () => {
      // y = x + 0.998 x[n - d]: a notch where the delayed copy is half a
      // period late, and +6 dB where it is a whole period late. The read
      // used to come after the write, a sample short: at 2 kHz the notch sat
      // 73 cents sharp at 48 kHz.
      for (const knob of [0.5, 0.75, 1]) {
        const f0 = tuneHz(knob)
        const engine = await comb({ tune: knob, mode: FF, sampleRate })
        expect(toneGainDb(engine, f0 / 2, sampleRate), `knob ${knob}`).toBeLessThan(-25)
        expect(toneGainDb(engine, (3 * f0) / 2, sampleRate), `knob ${knob}`).toBeLessThan(-20)
        expect(toneGainDb(engine, f0, sampleRate), `knob ${knob}`).toBeGreaterThan(5)
      }
    })
  }

  it('keeps the Feedforward notch on the tuned note with negative feedback and damping', async () => {
    // With negative feedback the notch is at the tuned note. The Feedback
    // ring drops an octave there, and the damping compensation used that
    // lower note for every mode: the notch sat 13 cents sharp at 80% damping.
    // A notch on the note is as deep 30 cents below it as 30 cents above.
    const f0 = tuneHz(1)
    const engine = await comb({ tune: 1, feedback: 0, mode: FF, damp: 8 })
    const below = toneGainDb(engine, f0 * 2 ** (-30 / 1200), SR)
    const above = toneGainDb(engine, f0 * 2 ** (30 / 1200), SR)
    const on = toneGainDb(engine, f0, SR)
    expect(on).toBeLessThan(Math.min(below, above))
    // 0.35 dB apart with the notch on the note; 1.8 dB with the old rule.
    expect(Math.abs(below - above)).toBeLessThan(1)
  })

  it('passes noise at an even level in Both, the nested all-pass, where Feedback peaks by tens of dB', async () => {
    // A quiet input keeps the soft limiter out of the way. The damping
    // low-pass in the loop would make Both a notch comb, so damping is 0.
    const f0 = 220
    const freqs = []
    for (let f = 60; f < 8000; f *= 1.07) freqs.push(f)
    for (const f of [1, 2, 3, 5].map((k) => k * f0)) freqs.push(f, f * 1.5)
    async function spread(mode, pot) {
      const engine = await comb({ tune: knobFor(f0), feedback: pot, mode })
      engine.setSource(CV, ...noise(0.05))
      renderJacks(engine, 0.5)
      const r = renderJacks(engine, 4)
      expect(span(r.ins[CV])).toBeGreaterThan(0.09)
      const gains = freqs.map((f) => {
        let pin = 0
        let pout = 0
        for (let a = 0; a + 8192 <= r.ins[CV].length; a += 8192) {
          pin += powerAt(hann(r.ins[CV].subarray(a, a + 8192)), f, SR)
          pout += powerAt(hann(r.outs[0].subarray(a, a + 8192)), f, SR)
        }
        return 10 * Math.log10(pout / pin)
      })
      return [Math.min(...gains), Math.max(...gains)]
    }
    for (const pot of [0, 0.75, 1]) {
      const [lo, hi] = await spread(BOTH, pot)
      expect(lo, `pot ${pot}`).toBeGreaterThan(-3)
      expect(hi, `pot ${pot}`).toBeLessThan(3)
    }
    const [lo, hi] = await spread(FB, 1)
    expect(hi - lo).toBeGreaterThan(20)
  })

  it('passes the input with no change at mix 0', async () => {
    for (const mode of [FB, FF, BOTH]) {
      const engine = await comb({ mix: 0, mode })
      engine.setSource(CV, ...noise())
      const r = renderJacks(engine, 0.3)
      expect(span(r.ins[CV])).toBeGreaterThan(9)
      expect(worstDiff(r.outs[0], r.ins[CV]), `mode ${mode}`).toBeLessThan(1e-5)
    }
  })

  it('lights the LED with the ring, and puts it at exactly 0 after 10 s of silence', async () => {
    // The LED level must reach 0, not stop on a subnormal number. The
    // feedback, mix and damping smoothers snap the same way, but they do not
    // reach the output when they are near 0, so no test here can see them.
    const engine = await comb({ tune: knobFor(220) })
    const loud = play(engine, sineWave(220, 0.5, SR, 1))
    expect(loud.lights.at(-1)).toBeGreaterThan(0.9)
    play(engine, new Float32Array(BLOCK))
    runSilent(engine, 10)
    expect(engine.lights()[0]).toBe(0)
  })

  it('plays on after a NaN on the audio input in Feedforward and in Both', async () => {
    // The shared NaN test runs Feedback, the default mode. A NaN used to
    // reach the line as a full-scale int16 value and stay in the LED level
    // for good.
    for (const mode of [FF, BOTH]) {
      const engine = await comb({ tune: knobFor(220), feedback: 0.75, mode })
      engine.setSource(CV, 'voltage', { volts: NaN })
      const bad = renderJacks(engine, 0.1)
      expect(bad.outs[0].every(Number.isFinite)).toBe(true)
      expect(shareAbove(bad.outs[0], 4.9), `mode ${mode}`).toBe(0)
      engine.setSource(CV, 'audio', { wave: 2, pitch: 330, level: 2, mode: 0 })
      renderJacks(engine, 0.3)
      const r = renderJacks(engine, 0.3)
      expect(span(r.outs[0]), `mode ${mode}`).toBeGreaterThan(1)
      expect(shareAbove(r.outs[0], 4.9), `mode ${mode}`).toBe(0)
      expect(Number.isFinite(engine.lights()[0]), `mode ${mode}`).toBe(true)
    }
  })

  it('cycles the mode with the button and shows it in the setting: Feedback, Feedforward, Both, Feedback', async () => {
    const engine = await comb({ damp: 5 })
    // The button's trigger starts uninitialized: one block with it up first.
    renderJacks(engine, BLOCK / SR)
    for (const want of [FF, BOTH, FB]) {
      press(engine)
      expect(engine.settings()).toEqual([want, 0, 5])
    }
  })

  it('sounds the mode that the button picked, and steps on from the mode that the setting picked', async () => {
    // Negative feedback tuned to 400 Hz: at 400 Hz, Feedforward cuts a deep
    // notch, Feedback dips by 1 / (1 + 0.998), about -6 dB, and Both passes
    // it at 0 dB.
    const engine = await comb({ tune: knobFor(400), feedback: 0 })
    renderJacks(engine, BLOCK / SR)
    press(engine)
    expect(engine.settings()[0]).toBe(FF)
    expect(toneGainDb(engine, 400)).toBeLessThan(-25)
    engine.setSetting(MODE_SETTING, BOTH)
    press(engine)
    expect(engine.settings()[0]).toBe(FB)
    expect(Math.abs(toneGainDb(engine, 400, SR, 0.5) - 20 * Math.log10(1 / 1.998))).toBeLessThan(0.5)
  })

  it('ignores a mode outside 0 to 2 and a damping outside 0 to 10', async () => {
    const engine = await comb({ mode: BOTH, damp: 4 })
    for (const v of [-1, 3]) engine.setSetting(MODE_SETTING, v)
    for (const v of [-1, 11]) engine.setSetting(DAMP_SETTING, v)
    expect(engine.settings()).toEqual([BOTH, 0, 4])
  })

  it('clears the delay line and goes back to Feedback, Quantize on and 30 % damping on reset', async () => {
    const engine = await comb({ mode: FF, damp: 8 })
    engine.setSource(CV, ...noise())
    expect(span(renderJacks(engine, 0.2).outs[0])).toBeGreaterThan(2)
    engine.wm.wm_reset()
    expect(engine.settings()).toEqual([FB, 1, 3])
    // A line that kept its audio would ring on in silence.
    const out = play(engine, new Float32Array(4096))
    expect(out.every((v) => v === 0)).toBe(true)
  })

  it('puts a control back to its default on a NaN', async () => {
    // The tune and the mix have defaults above 0 (200 Hz and 0.5). A NaN
    // clamped to 0 would give 20 Hz and a dry output. The core also keeps a
    // NaN frequency out of the delay index, but the glue never passes it
    // one, so no test here can see that.
    const nan = await comb({ tune: 1, feedback: 1, mix: 1, quantize: 1, damp: 3 })
    for (const c of [TUNE, FEEDBACK, MIX]) nan.wm.wm_set_control(c, NaN)
    const ref = await comb({ tune: 0.5, feedback: 0.5, mix: 0.5, quantize: 1, damp: 3 })
    nan.setSource(CV, 'audio', { wave: 2, pitch: 330, level: 5, mode: 0 })
    ref.setSource(CV, 'audio', { wave: 2, pitch: 330, level: 5, mode: 0 })
    const a = renderJacks(nan, 0.5)
    const b = renderJacks(ref, 0.5)
    expect(span(a.ins[CV])).toBeGreaterThan(9)
    expect(worstDiff(a.outs[0], a.ins[CV])).toBeGreaterThan(0.5)
    expect(worstDiff(a.outs[0], b.outs[0])).toBe(0)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-freq-shifter'))('mod2-freq-shifter behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-freq-shifter')
  const [SHIFT, FEEDBACK, MIX, MODE] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const [RANGE, SIDEBAND] = [0, 1]
  const [R20, R200, R1000] = [0, 1, 2]
  const RANGE_HZ = [20, 200, 1000]
  const sine = (pitch = 1000, level = 1) => ['audio', { wave: 2, pitch, level, mode: 0 }]
  const saw = (pitch = 200, level = 1) => ['audio', { wave: 0, pitch, level, mode: 0 }]

  // sc::freqShifterShiftHz, as the core's comment states it: a dead band of
  // 0.02 each side of the center, then a signed square law out to the range.
  // knobFor() inverts it.
  function shiftHz(knob, rangeHz) {
    const v = Math.min(Math.max(knob, 0), 1) * 2 - 1
    if (Math.abs(v) < 0.02) return 0
    const s = (v > 0 ? v - 0.02 : v + 0.02) / 0.98
    return s * Math.abs(s) * rangeHz
  }
  function knobFor(hz, rangeHz) {
    if (hz === 0) return 0.5
    const s = Math.sign(hz) * Math.sqrt(Math.abs(hz) / rangeHz)
    return (s * 0.98 + Math.sign(hz) * 0.02 + 1) / 2
  }
  // sc::freqShifterFeedback: the knob times 0.98.
  const loopGain = (knob) => knob * 0.98

  // The wasm on the bench. run() returns the span it ran: the CV input, the
  // output and the LED after each block.
  async function shifter({
    shift = 0.5,
    feedback = 0,
    mix = 1,
    range = R1000,
    sideband = 0,
    presses = 0,
    source = sine(),
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    function run(seconds) {
      const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
      const r = { input: new Float32Array(blocks * BLOCK), out: new Float32Array(blocks * BLOCK), lights: [] }
      for (let b = 0; b < blocks; b++) {
        r.out.set(engine.process()[0].buf, b * BLOCK)
        r.input.set(engine.inputs[CV].buf, b * BLOCK)
        r.lights.push(engine.lights()[0])
      }
      return r
    }
    engine.setControl(SHIFT, shift)
    engine.setControl(FEEDBACK, feedback)
    engine.setControl(MIX, mix)
    engine.setSetting(RANGE, range)
    engine.setSetting(SIDEBAND, sideband)
    engine.setSource(CV, ...source)
    // Each press steps the range. The button's trigger must see the button
    // up for one block before the first press.
    run(BLOCK / sampleRate)
    for (let i = 0; i < presses; i++) {
      engine.setControl(MODE, 1)
      run(BLOCK / sampleRate)
      engine.setControl(MODE, 0)
      run(BLOCK / sampleRate)
    }
    // The core glides the shift to its target in about 0.1 s, and the
    // allpass network settles in less.
    run(0.3)
    return { engine, run }
  }

  // The amplitude of one frequency, in volts. A window of exactly one second
  // puts every whole-hertz frequency on a Goertzel bin, so a strong tone
  // does not leak into its neighbors.
  const second = (xs, sampleRate = SR) => xs.subarray(0, sampleRate)
  const amplitudeAt = (xs, freq, sampleRate = SR) => 2 * Math.sqrt(powerAt(second(xs, sampleRate), freq, sampleRate))
  const dB = (a, b) => 20 * Math.log10(a / b)
  const rms = (xs) => Math.sqrt(xs.reduce((a, v) => a + v * v, 0) / xs.length)

  it('starts with the audio source on the CV jack', () => {
    const jack = desc.inputs.find((j) => j.index === CV)
    expect(initialSourceKind(jack)).toBe('audio')
  })

  // The host measurements of the core put the unwanted sideband 47 dB or
  // more below the wanted one at 44.1 and 48 kHz, from 100 Hz to 10 kHz.
  // The bound leaves a margin. Before the Hilbert fix it was 17 dB at 1 kHz
  // and 4 dB at 5 kHz.
  for (const sampleRate of [SR, 44100]) {
    for (const hz of [100, -100]) {
      it(`moves a sine ${hz > 0 ? 'up' : 'down'} by 100 Hz and keeps the other sideband 40 dB down, at ${sampleRate} Hz`, async () => {
        for (const f of [200, 1000, 5000, 10000]) {
          const { run } = await shifter({ shift: knobFor(hz, 200), range: R200, source: sine(f), sampleRate })
          const r = run(1)
          const input = amplitudeAt(r.input, f, sampleRate)
          expect(input, `${f} Hz`).toBeGreaterThan(0.99)
          const wanted = amplitudeAt(r.out, f + hz, sampleRate)
          expect(Math.abs(wanted / input - 1), `${f} Hz`).toBeLessThan(0.03)
          expect(dB(amplitudeAt(r.out, f - hz, sampleRate), wanted), `${f} Hz`).toBeLessThan(-40)
          expect(dB(amplitudeAt(r.out, f, sampleRate), wanted), `${f} Hz`).toBeLessThan(-40)
        }
      })
    }
  }

  for (const knob of [0, 0.2, 0.4, 0.6, 0.8, 1]) {
    const hz = shiftHz(knob, 1000)
    it(`shifts by ${hz.toFixed(1)} Hz with the shift knob at ${knob} in the +/-1 kHz range`, async () => {
      const { run } = await shifter({ shift: knob, source: sine(2000) })
      const r = run(1)
      expect(amplitudeAt(r.input, 2000)).toBeGreaterThan(0.99)
      // The shift is not a whole number of hertz, so the tone falls between
      // bins: compare with the nearest bin and allow for the spread.
      const want = Math.round(2000 + hz)
      expect(amplitudeAt(r.out, want)).toBeGreaterThan(0.6)
      if (hz !== 0) expect(amplitudeAt(r.out, 2000)).toBeLessThan(0.05)
    })
  }

  // A shift under 1 Hz is too slow for a one-second window, but the LED
  // follows the carrier: count its turns.
  for (const knob of [0.55, 0.6]) {
    const hz = shiftHz(knob, 20)
    it(`turns the carrier at ${hz.toFixed(3)} Hz with the shift knob at ${knob} in the +/-20 Hz range`, async () => {
      const { run } = await shifter({ shift: knob, range: R20 })
      const lights = run(30).lights
      expect(Math.max(...lights) - Math.min(...lights)).toBeGreaterThan(0.9)
      expect(Math.abs(risingEdges(lights, 0.5).length - hz * 30)).toBeLessThanOrEqual(1)
    })
  }

  it('passes the input through at 0 Hz: the same level and no new frequencies', async () => {
    const at = (await shifter({ shift: 0.5, source: sine(440) })).run(1)
    const inBand = (await shifter({ shift: 0.505, source: sine(440) })).run(1)
    expect(amplitudeAt(at.input, 440)).toBeGreaterThan(0.99)
    expect(Math.abs(amplitudeAt(at.out, 440) / amplitudeAt(at.input, 440) - 1)).toBeLessThan(0.02)
    expect(Math.abs(rms(at.out) / rms(at.input) - 1)).toBeLessThan(0.02)
    expect(worstDiff(at.out, inBand.out)).toBeLessThan(1e-6)
  })

  for (const hz of [20, -20]) {
    it(`shifts by ${hz} Hz with the knob fully ${hz > 0 ? 'right' : 'left'} in the +/-20 Hz range`, async () => {
      const { run } = await shifter({ shift: hz > 0 ? 1 : 0, range: R20, source: sine(500) })
      const r = run(1)
      expect(amplitudeAt(r.input, 500)).toBeGreaterThan(0.99)
      expect(Math.abs(amplitudeAt(r.out, 500 + hz) - 1)).toBeLessThan(0.03)
      expect(amplitudeAt(r.out, 500 - hz)).toBeLessThan(0.01)
    })
  }

  it("keeps the spacing of a saw's partials in hertz: a shifter, not a pitch shifter", async () => {
    // A 200 Hz saw shifted up 50 Hz has partials at 250, 450 and 650 Hz,
    // still 200 Hz apart, each at the saw's 2 / (pi n) of its level. A pitch
    // shifter would put them at 250, 500 and 750 Hz.
    const { run } = await shifter({ shift: knobFor(50, 200), range: R200, source: saw(200) })
    const r = run(1)
    expect(amplitudeAt(r.input, 200)).toBeGreaterThan(0.6)
    for (const n of [1, 2, 3]) {
      const a = amplitudeAt(r.out, 200 * n + 50)
      expect(Math.abs(a / (2 / (Math.PI * n)) - 1), `partial ${n}`).toBeLessThan(0.05)
    }
    for (const f of [200, 400, 500, 750]) expect(amplitudeAt(r.out, f), `${f} Hz`).toBeLessThan(0.01)
  })

  it('flips the shift while IN1 is above 1 V, and not at 1 V', async () => {
    const { engine, run } = await shifter({ shift: knobFor(100, 200), range: R200 })
    engine.setSource(IN1, 'voltage', { volts: 1.1 })
    run(0.3)
    let r = run(1)
    expect(amplitudeAt(r.input, 1000)).toBeGreaterThan(0.99)
    expect(amplitudeAt(r.out, 900)).toBeGreaterThan(0.95)
    expect(amplitudeAt(r.out, 1100)).toBeLessThan(0.01)
    engine.setSource(IN1, 'voltage', { volts: 1 })
    run(0.3)
    r = run(1)
    expect(amplitudeAt(r.out, 1100)).toBeGreaterThan(0.95)
    expect(amplitudeAt(r.out, 900)).toBeLessThan(0.01)
  })

  // The Sideband setting s blends the up and the down outputs: (1 - s) of
  // the up one and s of the down one.
  for (const [step, up, down] of [
    [0, 1, 0],
    [1, 0.75, 0.25],
    [2, 0.5, 0.5],
    [3, 0.25, 0.75],
    [4, 0, 1],
  ]) {
    it(`gives ${up} of the input at +100 Hz and ${down} at -100 Hz with the Sideband setting at ${step * 25}%`, async () => {
      const { engine, run } = await shifter({ shift: knobFor(100, 200), range: R200, sideband: step })
      expect(engine.settings()).toEqual([R200, step])
      const r = run(1)
      expect(amplitudeAt(r.input, 1000)).toBeGreaterThan(0.99)
      expect(Math.abs(amplitudeAt(r.out, 1100) - up)).toBeLessThan(0.02)
      expect(Math.abs(amplitudeAt(r.out, 900) - down)).toBeLessThan(0.02)
    })
  }

  it('ignores a Range or Sideband setting outside its list', async () => {
    const { engine } = await shifter({ range: R200, sideband: 3 })
    for (const v of [-1, 3]) engine.setSetting(RANGE, v)
    for (const v of [-1, 5]) engine.setSetting(SIDEBAND, v)
    expect(engine.settings()).toEqual([R200, 3])
  })

  it('steps the range with the button, and the button and the setting share it', async () => {
    // From +/-1 kHz, one press wraps to +/-20 Hz: the knob fully right then
    // shifts by 20 Hz.
    const { engine, run } = await shifter({ shift: 1, presses: 1, source: sine(500) })
    expect(engine.settings()[RANGE]).toBe(R20)
    let r = run(1)
    expect(amplitudeAt(r.input, 500)).toBeGreaterThan(0.99)
    expect(amplitudeAt(r.out, 520)).toBeGreaterThan(0.95)
    // The setting picks +/-200 Hz; the next press goes on from there.
    engine.setSetting(RANGE, R200)
    engine.setControl(MODE, 1)
    run(BLOCK / SR)
    engine.setControl(MODE, 0)
    run(0.3)
    expect(engine.settings()[RANGE]).toBe(R1000)
    r = run(1)
    expect(amplitudeAt(r.out, 1500)).toBeGreaterThan(0.95)
  })

  it('goes back to +/-1 kHz and up on reset', async () => {
    const { engine, run } = await shifter({ shift: 1, range: R20, sideband: 4, source: sine(500) })
    engine.wm.wm_reset()
    expect(engine.settings()).toEqual([R1000, 0])
    run(0.3)
    const r = run(1)
    expect(amplitudeAt(r.out, 1500)).toBeGreaterThan(0.95)
  })

  it('gives copies at f + n * shift with feedback, each smaller by the loop gain', async () => {
    // A quiet input keeps the soft limiter in its linear part.
    for (const knob of [0.5, 0.75]) {
      const { run } = await shifter({ shift: knobFor(100, 200), range: R200, feedback: knob, source: sine(1000, 0.5) })
      run(0.5)
      const r = run(1)
      expect(amplitudeAt(r.input, 1000)).toBeGreaterThan(0.49)
      const copies = [1, 2, 3, 4].map((n) => amplitudeAt(r.out, 1000 + 100 * n))
      expect(copies[0]).toBeGreaterThan(0.45)
      for (let n = 1; n < copies.length; n++) {
        expect(Math.abs(copies[n] / copies[n - 1] / loopGain(knob) - 1), `knob ${knob} copy ${n + 1}`).toBeLessThan(0.1)
      }
    }
  })

  it('stays bounded at full feedback and still moves after 10 s', async () => {
    const { run } = await shifter({ shift: knobFor(200, 1000), feedback: 1, source: sine(440, 5) })
    run(10)
    const r = run(1)
    expect(span(r.input)).toBeGreaterThan(9.9)
    expect(r.out.every(Number.isFinite)).toBe(true)
    expect(span(r.out)).toBeGreaterThan(5)
    // The output clamp holds a NaN or a runaway at +/-5 V.
    expect(shareAbove(r.out, 4.99)).toBeLessThan(0.01)
  })

  // Near half the rate the Hilbert pair is not in quadrature, so a tone at
  // fs/2 - shift came back round the loop with a gain above 1, and full
  // feedback held it for good: 2.2 V RMS at 23.7 kHz with a 325 Hz shift at
  // 48 kHz. A zero at half the rate in the loop stops it.
  for (const [sampleRate, shifts] of [
    [SR, [300, 315, 325, 335]],
    [44100, [285, 295, 305]],
  ]) {
    it(`goes silent after the input stops at full feedback, with up shifts near ${shifts[0]} Hz at ${sampleRate} Hz`, async () => {
      for (const hz of shifts) {
        const { engine, run } = await shifter({ shift: knobFor(hz, 1000), feedback: 1, source: sine(440), sampleRate })
        const playing = run(1)
        expect(span(playing.input), `${hz} Hz`).toBeGreaterThan(1.9)
        expect(span(playing.out), `${hz} Hz`).toBeGreaterThan(1)
        engine.setSource(CV, 'off')
        run(2)
        expect(rms(run(1).out), `${hz} Hz`).toBeLessThan(1e-3)
      }
    })
  }

  it('passes the input with no change at mix 0', async () => {
    const { run } = await shifter({ shift: 0.9, feedback: 0.7, mix: 0, source: saw(200, 5) })
    const r = run(0.5)
    expect(span(r.input)).toBeGreaterThan(9.9)
    expect(worstDiff(r.out, r.input)).toBeLessThan(1e-5)
  })

  it('passes the dry input while IN2 is above 1 V, and not at 1 V', async () => {
    const { engine, run } = await shifter({ shift: 0.9, feedback: 0.7, source: saw(200, 5) })
    engine.setSource(IN2, 'voltage', { volts: 1.1 })
    let r = run(0.5)
    expect(span(r.input)).toBeGreaterThan(9.9)
    expect(worstDiff(r.out, r.input)).toBeLessThan(1e-5)
    engine.setSource(IN2, 'voltage', { volts: 1 })
    r = run(0.5)
    expect(worstDiff(r.out, r.input)).toBeGreaterThan(1)
  })

  it('blinks the LED with a 2 Hz shift', async () => {
    const { run } = await shifter({ shift: knobFor(2, 20), range: R20 })
    const r = run(2)
    expect(Math.min(...r.lights)).toBeLessThan(0.01)
    expect(Math.max(...r.lights)).toBeGreaterThan(0.99)
  })

  it('puts a control back to its default on a NaN', async () => {
    // Shift fully right (+1 kHz) and mix 0 (dry). The defaults are 0 Hz and
    // full mix: the output is then the input through the allpass network,
    // at the input's frequency but not equal to it. A NaN clamped to 0 would
    // give a dry output, and one clamped to 1 a tone at 2 kHz.
    const { engine, run } = await shifter({ shift: 1, mix: 0 })
    engine.wm.wm_set_control(SHIFT, NaN)
    engine.wm.wm_set_control(MIX, NaN)
    run(0.3)
    const r = run(1)
    expect(amplitudeAt(r.input, 1000)).toBeGreaterThan(0.99)
    expect(Math.abs(amplitudeAt(r.out, 1000) - 1)).toBeLessThan(0.02)
    expect(amplitudeAt(r.out, 2000)).toBeLessThan(0.01)
    expect(worstDiff(r.out, r.input)).toBeGreaterThan(0.1)
  })

  // The last block in this file runs every effect at its defaults. This one
  // puts a NaN into each range and sideband with feedback, where a NaN that
  // got into the allpass states would circulate.
  it('plays on after a NaN on the input in each range and sideband, with feedback', async () => {
    for (const range of [R20, R200, R1000]) {
      for (const sideband of [0, 2, 4]) {
        const label = `range ${RANGE_HZ[range]} Hz, sideband ${sideband}`
        const { engine, run } = await shifter({ shift: 0.8, feedback: 0.9, range, sideband, source: sine(440, 5) })
        engine.setSource(CV, 'voltage', { volts: NaN })
        const bad = run(0.1)
        expect(bad.out.every(Number.isFinite), label).toBe(true)
        expect(shareAbove(bad.out.subarray(bad.out.length / 2), 4.9), label).toBeLessThan(0.01)
        engine.setSource(CV, ...sine(440, 5))
        run(0.5)
        const r = run(0.5)
        expect(span(r.input), label).toBeGreaterThan(9.9)
        expect(span(r.out), label).toBeGreaterThan(1)
        expect(shareAbove(r.out, 4.99), label).toBeLessThan(0.01)
      }
    }
  })

  // The core also snaps each allpass state, smoother and the feedback DC
  // blocker to 0 in silence, so that none of them sits in the subnormal
  // range. With steady controls that changes no output sample, so no test
  // here can see it; the host measurement found all 32 allpass states
  // subnormal after 60 s of silence before the fix, and none after.
})

describe.runIf(modules.some((m) => m.slug === 'mod2-karplus'))('mod2-karplus behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-karplus')
  const [PITCH, DAMP, MIX, MODE] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const [MODE_SETTING, COLOUR_SETTING] = [0, 1]
  const [PLUCK, BOW, DRONE] = [0, 1, 2]

  // The hardware's rate, 150 MHz / 4096.
  const HW = 150e6 / 4096

  // The pitch knob, as the core's comments state it: A1 (55 Hz) at 0, 48
  // semitones up to A5 (880 Hz) at 1.
  const knobFor = (semis) => semis / 48
  const noteHz = (semis) => 55 * 2 ** (semis / 12)

  async function karplus({ semis = 24, damp = 0.5, mix = 1, mode = PLUCK, colour = 5, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(PITCH, knobFor(semis))
    engine.setControl(DAMP, damp)
    engine.setControl(MIX, mix)
    engine.setSetting(MODE_SETTING, mode)
    engine.setSetting(COLOUR_SETTING, colour)
    return engine
  }

  // Play signals of our own (volts) into the jacks, past the bench sources:
  // `jacks` maps an input index to an array, and a missing jack stays at 0 V.
  // Returns the output and the LED after each block.
  function play(engine, length, jacks = {}) {
    const out = new Float32Array(length)
    const lights = []
    for (let i = 0; i < length; i += BLOCK) {
      const n = Math.min(BLOCK, length - i)
      for (const j of [IN1, IN2, CV]) {
        engine.inputs[j].buf.fill(0)
        if (jacks[j]) engine.inputs[j].buf.set(jacks[j].subarray(i, i + n))
      }
      engine.wm.wm_process(n)
      out.set(engine.outputs[0].buf.subarray(0, n), i)
      lights.push(engine.lights()[0])
    }
    out.lights = lights
    return out
  }

  // A 1 ms, 10 V pulse on IN1 at each of `at` (sample indices), in an array
  // of `length` samples.
  function pulses(length, at, sampleRate = SR) {
    const xs = new Float32Array(length)
    for (const a of at) xs.fill(10, a, a + Math.round(0.001 * sampleRate))
    return xs
  }

  // One pluck: one block at 0 V first (the trigger starts uninitialized, as
  // in Rack), then a pulse. Returns the output from the pulse on.
  function pluck(engine, seconds, sampleRate = SR, jacks = {}) {
    play(engine, BLOCK)
    const length = Math.round(seconds * sampleRate)
    return play(engine, length, { [IN1]: pulses(length, [0], sampleRate), ...jacks })
  }

  const sineWave = (hz, seconds, sampleRate = SR, volts = 1) =>
    Float32Array.from(
      { length: Math.round(seconds * sampleRate) },
      (_, i) => volts * Math.sin((2 * Math.PI * hz * i) / sampleRate),
    )

  const hann = (xs) => xs.map((v, i) => v * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (xs.length - 1))))
  const cents = (hz, ref) => 1200 * Math.log2(hz / ref)
  const peakAbs = (xs) => xs.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
  const rms = (xs) => Math.sqrt(xs.reduce((a, v) => a + v * v, 0) / xs.length)
  const largestStep = (xs) => {
    let m = 0
    for (let i = 1; i < xs.length; i++) m = Math.max(m, Math.abs(xs[i] - xs[i - 1]))
    return m
  }

  // The frequency of the strongest partial within 60 cents of `hz`: a
  // 1-cent grid, then a 0.05-cent grid around its best point.
  function peakHz(xs, hz, sampleRate) {
    const w = hann(xs)
    let best = 0
    let bestP = -1
    for (const [from, to, step] of [
      [-60, 60, 1],
      [-1, 1, 0.05],
    ]) {
      const center = best
      for (let c = center + from; c <= center + to + 1e-9; c += step) {
        const p = powerAt(w, hz * 2 ** (c / 1200), sampleRate)
        if (p > bestP) {
          bestP = p
          best = c
        }
      }
    }
    return hz * 2 ** (best / 1200)
  }

  // The ring after one pluck, from 3 periods after it (past the noise
  // burst) to the end of the last period that is no more than 40 dB below
  // the 4th, and at most max(0.5 s, 120 periods) long. A low note needs the
  // long window: in 40 periods (0.73 s at A1), the peak of a bright A1 sat
  // 4 cents off the note.
  function ring(out, hz, sampleRate) {
    const period = sampleRate / hz
    const energy = (k) => {
      let e = 0
      for (let i = Math.round(k * period); i < Math.round((k + 1) * period); i++) e += out[i] * out[i]
      return e
    }
    const first = energy(3)
    const last = Math.min(Math.floor(out.length / period), 3 + Math.ceil(Math.max(0.5 * hz, 120)))
    let end = 4
    while (end < last && energy(end) > first * 1e-4) end++
    return out.subarray(Math.round(3 * period), Math.round(end * period))
  }

  // Power at `hz`, in dB, in windows of `win` seconds from `from` to `to`
  // seconds; returns the slope of a straight-line fit in dB per second.
  function decayRate(out, hz, sampleRate, from, to, win = 0.1) {
    const xs = []
    const ys = []
    const n = Math.round(win * sampleRate)
    for (let t = from; t + win <= to + 1e-9; t += win) {
      const a = Math.round(t * sampleRate)
      xs.push(t + win / 2)
      ys.push(10 * Math.log10(powerAt(out.subarray(a, a + n), hz, sampleRate)))
    }
    const mx = mean(xs)
    const my = mean(ys)
    let num = 0
    let den = 0
    xs.forEach((x, i) => {
      num += (x - mx) * (ys[i] - my)
      den += (x - mx) ** 2
    })
    return num / den
  }

  it('starts with a clock on IN1 and the audio jack off, at Pluck and 50 % color, and plucks on the first beat', async () => {
    expect(initialSourceKind(desc.inputs[IN1])).toBe('clock')
    expect(initialSourceKind(desc.inputs[CV])).toBe('off')
    expect(desc.inputs[CV].kind).toBe('audio')
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([PLUCK, 5])
    for (const j of desc.inputs) engine.setSource(j.index, initialSourceKind(j))
    // The clock is high at sample 0, and the trigger starts uninitialized, so
    // the first pluck comes on the second beat, 0.5 s in at 120 BPM.
    const { outs } = renderAll(engine, 1)
    const out = outs[0]
    expect(peakAbs(out.subarray(0, SR / 2 - BLOCK))).toBe(0)
    expect(span(out.subarray(SR / 2, SR))).toBeGreaterThan(1)
  })

  // The loop is the line plus the delay of the damping low-pass, less the
  // lead of the DC blocker. The core corrects the line for both. Before, A1
  // rang 55 cents sharp and A5 at 90 % damping 80 cents flat at 36,621 Hz,
  // the hardware's rate.
  for (const sampleRate of [HW, 44100, SR, 96000]) {
    it(`rings within 1.5 cents of the note from A1 to A5 at 0, 50 % and 90 % damping, at ${sampleRate} Hz`, async () => {
      for (const damp of [0, 0.5, 0.9]) {
        for (const semis of [0, 12, 24, 36, 48]) {
          const want = noteHz(semis)
          const engine = await karplus({ semis, damp, colour: 10, sampleRate })
          const r = ring(pluck(engine, Math.max(0.6, 125 / want), sampleRate), want, sampleRate)
          const label = `damp ${damp}, A${1 + semis / 12}`
          expect(span(r), label).toBeGreaterThan(0.05)
          const c = cents(peakHz(r, want, sampleRate), want)
          expect(Math.abs(c), `${label}: ${c.toFixed(2)} cents`).toBeLessThan(1.5)
        }
      }
    })
  }

  it('rings within 0.75 cents of D#5 and F#5 at 90 % damping, where the ring decays fast', async () => {
    // A fast decay moves the ring's pitch: the core takes the low-pass delay
    // on the circle of the decay, not on the unit circle. Taken on the unit
    // circle, these notes rang 1 to 2 cents flat.
    for (const sampleRate of [SR, 44100]) {
      for (const semis of [42, 45]) {
        const want = noteHz(semis)
        const engine = await karplus({ semis, damp: 0.9, colour: 10, sampleRate })
        const r = ring(pluck(engine, 0.6, sampleRate), want, sampleRate)
        expect(span(r)).toBeGreaterThan(0.05)
        const c = cents(peakHz(r, want, sampleRate), want)
        expect(Math.abs(c), `${sampleRate} Hz, ${semis} semitones: ${c.toFixed(2)} cents`).toBeLessThan(0.75)
      }
    }
  })

  it('decays at the same rate at 36,621 Hz, 44.1, 48 and 96 kHz', async () => {
    // The DC blocker in the loop sets the decay of a low note with little
    // damping. Its corner used to be a fixed alpha, so it moved with the
    // rate: the fundamental of A1 rang for 6.0 s (T60) at 36,621 Hz and 2.0 s
    // at 96 kHz, a ratio of 3. Now the corner is set in hertz, and the
    // blocker has the hardware's gain above its corner at every rate. The
    // fastest and the slowest decay here are at most 1.19 apart (A1, 36,621
    // Hz against 48 kHz): the int16 line's truncation, which sets much of a
    // quiet low note's decay, does not act the same at every rate. A corner
    // that moves with the rate again gives a ratio near 3.
    const rates = []
    for (const sampleRate of [HW, 44100, SR, 96000]) {
      for (const semis of [0, 12, 24]) {
        const engine = await karplus({ semis, damp: 0, colour: 10, sampleRate })
        const out = pluck(engine, 1.6, sampleRate)
        expect(span(out.subarray(Math.round(1.4 * sampleRate))), `${sampleRate} Hz`).toBeGreaterThan(0.01)
        rates.push({ sampleRate, semis, rate: decayRate(out, noteHz(semis), sampleRate, 0.1, 1.5) })
      }
    }
    for (const semis of [0, 12, 24]) {
      const r = rates.filter((x) => x.semis === semis).map((x) => x.rate)
      expect(Math.max(...r), `A${1 + semis / 12}: ${r.map((x) => x.toFixed(1))}`).toBeLessThan(0)
      expect(Math.min(...r) / Math.max(...r), `A${1 + semis / 12}: ${r.map((x) => x.toFixed(1))}`).toBeLessThan(1.35)
    }
  })

  it('rings A3 at no damping as long as the hardware does, at 36,621 Hz and at 48 kHz', async () => {
    // The hardware's sound is the reference. At no damping the loop has the
    // first firmware's filters: the low-pass coefficient 0.99 at 36,621 Hz
    // (the same cutoff in hertz at any rate), and the DC blocker's gain of
    // 2 / (1 + 0.998) = 1.001 above its corner at every rate. With the
    // feedback of 0.9997, the loop's linear gain at A3 is within 0.001 of
    // 1, so the int16 line's truncation sets most of the decay: the
    // fundamental's T60 is 18.1 s at 36,621 Hz and 18.0 s at 48 kHz
    // (measured, 0.2 to 3 s after the pluck). The rule before this one gave
    // the blocker a gain of 1 and put the cutoffs in hertz as they read:
    // the loop took 0.013 dB more per pass at A3, and the T60 was 8.5 s at
    // 36,621 Hz and 8.3 s at 48 kHz (measured).
    const t60 = {}
    for (const sampleRate of [HW, SR]) {
      const out = pluck(await karplus({ semis: 24, damp: 0, colour: 10, sampleRate }), 3.2, sampleRate)
      t60[sampleRate] = -60 / decayRate(out, noteHz(24), sampleRate, 0.2, 3.0)
    }
    const label = `T60 ${t60[HW].toFixed(2)} s at 36,621 Hz, ${t60[SR].toFixed(2)} s at 48 kHz`
    expect(t60[HW], label).toBeGreaterThan(14)
    expect(t60[SR], label).toBeGreaterThan(14)
    expect(Math.abs(Math.log(t60[SR] / t60[HW])), label).toBeLessThan(Math.log(1.1))
  })

  it('shortens the ring with damping, the high harmonics most', async () => {
    const f0 = noteHz(24)
    async function rates(damp) {
      const out = pluck(await karplus({ semis: 24, damp, colour: 10 }), 0.6)
      return [1, 4].map((k) => decayRate(out, k * f0, SR, 0.02, 0.12, 0.02))
    }
    const [low1, low4] = await rates(0.2)
    const [high1, high4] = await rates(0.8)
    // Rates are negative, in dB per second.
    expect(low1).toBeLessThan(0)
    expect(high1).toBeLessThan(low1 - 10)
    expect(high4 - low4).toBeLessThan(high1 - low1 - 20)
  })

  it('stops the string while IN2 is above 1 V', async () => {
    for (const semis of [12, 24]) {
      const length = Math.round(1.2 * SR)
      const gate = new Float32Array(length).fill(5, Math.round(0.3 * SR))
      const open = pluck(await karplus({ semis, damp: 0.2 }), 1.2)
      const muted = pluck(await karplus({ semis, damp: 0.2 }), 1.2, SR, { [IN2]: gate })
      const tail = (xs) => xs.subarray(Math.round(1.1 * SR))
      expect(span(muted.subarray(0, Math.round(0.3 * SR)))).toBeGreaterThan(1)
      expect(span(tail(open)), `A${1 + semis / 12}`).toBeGreaterThan(0.1)
      expect(peakAbs(tail(muted)), `A${1 + semis / 12}`).toBe(0)
    }
  })

  it('decays a pluck to exactly 0 V in Pluck and in Drone, Drone ringing longer at full damping', async () => {
    // Drone's feedback is near 1, but the loop's filters take more than that
    // from each pass, so the string does not sustain on its own.
    const stop = (xs) => {
      let i = xs.length - 1
      while (i > 0 && xs[i] === 0) i--
      return i / SR
    }
    const outs = {}
    for (const mode of [PLUCK, DRONE]) {
      outs[mode] = pluck(await karplus({ semis: 24, damp: 1, mode }), 3)
      expect(span(outs[mode].subarray(0, SR / 10)), `mode ${mode}`).toBeGreaterThan(1)
      expect(
        outs[mode].slice(-SR / 2).every((v) => v === 0),
        `mode ${mode}`,
      ).toBe(true)
    }
    expect(stop(outs[DRONE])).toBeGreaterThan(1.2 * stop(outs[PLUCK]))
  })

  it('sings in Bow while audio drives it, louder than in Pluck, and stays bounded and still moving after 10 s', async () => {
    const levels = {}
    for (const mode of [PLUCK, BOW, DRONE]) {
      const engine = await karplus({ semis: 24, damp: 0, mode })
      engine.setSource(CV, 'audio', { wave: 0, pitch: 110, level: 5, mode: 0 })
      const r = renderJacks(engine, 10)
      expect(span(r.ins[CV])).toBeGreaterThan(9.9)
      const out = r.outs[0]
      expect(out.every(Number.isFinite)).toBe(true)
      expect(shareAbove(out, 4.99), `mode ${mode}`).toBe(0)
      const tail = out.subarray(out.length - SR / 2)
      expect(span(tail), `mode ${mode}`).toBeGreaterThan(2)
      expect(Math.abs(mean(tail)), `mode ${mode}`).toBeLessThan(0.1)
      levels[mode] = rms(tail)
      // Silence on the jack lets the string die out, to exactly 0 V.
      const quiet = play(engine, 10 * SR)
      expect(
        quiet.slice(-BLOCK).every((v) => v === 0),
        `mode ${mode}`,
      ).toBe(true)
    }
    expect(levels[BOW]).toBeGreaterThan(1.2 * levels[PLUCK])
  })

  it('rings at the tuned pitch from noise on the CV jack, with no trigger', async () => {
    // Noise of our own, from a fixed seed: the bench's noise source differs
    // on each run.
    let seed = 1
    const noise = Float32Array.from({ length: Math.round(1.5 * SR) }, () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return 5 * ((2 * seed) / 2 ** 32 - 1)
    })
    const f0 = noteHz(24)
    const engine = await karplus({ semis: 24, damp: 0.2 })
    const out = play(engine, noise.length, { [CV]: noise }).subarray(SR / 2)
    expect(span(out)).toBeGreaterThan(1)
    const db = (hz) => 10 * Math.log10(powerAt(hann(out), hz, SR))
    // The fundamental stands 23.5 dB above the point between it and the 2nd
    // harmonic, and the 2nd harmonic 23.8 dB above the next such point. The
    // second limit was 20 dB once, 0.9 dB below the gap that a darker
    // string gave; 12 dB still tells a ringing 2nd harmonic from noise.
    expect(db(f0) - db(1.5 * f0)).toBeGreaterThan(20)
    expect(db(2 * f0) - db(2.5 * f0)).toBeGreaterThan(12)
  })

  it('stays bounded when plucks come every 50 ms', async () => {
    const length = 5 * SR
    const at = []
    for (let a = 0; a < length; a += SR / 20) at.push(a)
    const engine = await karplus({ semis: 24, damp: 0 })
    play(engine, BLOCK)
    const out = play(engine, length, { [IN1]: pulses(length, at) })
    expect(shareAbove(out, 4.99)).toBe(0)
    const early = rms(out.subarray(SR, 2 * SR))
    const late = rms(out.subarray(4 * SR))
    expect(early).toBeGreaterThan(0.2)
    expect(late).toBeLessThan(1.5 * early)
  })

  it('passes the excitation at mix 0: 0.15 of the input in Pluck and Drone, 0.5 in Bow', async () => {
    const xs = sineWave(330, 0.3, SR, 4)
    for (const [mode, gain] of [
      [PLUCK, 0.15],
      [BOW, 0.5],
      [DRONE, 0.15],
    ]) {
      const out = play(await karplus({ mix: 0, mode }), xs.length, { [CV]: xs })
      expect(
        worstDiff(
          out,
          xs.map((v) => v * gain),
        ),
        `mode ${mode}`,
      ).toBeLessThan(1e-5)
    }
  })

  it('glides from wet to dry with no click when the mix jumps', async () => {
    // The core smooths the mix. A jump from 1 to 0 while the string rings
    // and a sine plays would otherwise step the output by the difference.
    const engine = await karplus({ semis: 12, damp: 0, mode: BOW })
    const xs = sineWave(330, 1, SR, 4)
    const before = play(engine, SR / 2, { [CV]: xs.subarray(0, SR / 2) })
    expect(span(before)).toBeGreaterThan(1)
    engine.setControl(MIX, 0)
    const after = play(engine, SR / 2, { [CV]: xs.subarray(SR / 2) })
    // The wet signal and the dry signal differ by volts at the jump.
    expect(Math.abs(before.at(-1) - 0.5 * xs[SR / 2 - 1])).toBeGreaterThan(0.5)
    expect(largestStep(after.subarray(0, SR / 20))).toBeLessThan(1.5 * largestStep(before.subarray(SR / 4)))
  })

  it('snaps to the knob pitch at the start, so a pluck in the first block does not glide', async () => {
    // The core starts its pitch smoother at the knob on the first sample.
    // Started at its 220 Hz default, it was still at 692 Hz 10 ms in.
    const want = noteHz(48)
    const engine = await karplus({ semis: 48, damp: 0, colour: 10 })
    const length = Math.round(0.05 * SR)
    const out = play(engine, length, { [IN1]: pulses(length, [1]) })
    const early = out.subarray(Math.round(0.004 * SR), Math.round(0.024 * SR))
    expect(span(early)).toBeGreaterThan(0.5)
    const c = cents(peakHz(early, want, SR), want)
    expect(Math.abs(c), `${c.toFixed(2)} cents`).toBeLessThan(10)
  })

  it('lights the LED with the string, and puts it at exactly 0 after the ring dies', async () => {
    const engine = await karplus({ semis: 24, damp: 0.2 })
    const out = pluck(engine, 0.2)
    expect(out.lights.at(-1)).toBeGreaterThan(0.05)
    runSilent(engine, 30)
    expect(engine.lights()[0]).toBe(0)
  })

  it('cycles the mode with the button and shows it in the setting: Pluck, Bow, Drone, Pluck', async () => {
    const engine = await karplus({ colour: 3 })
    // The button's trigger starts uninitialized: one block with it up first.
    renderJacks(engine, BLOCK / SR)
    for (const want of [BOW, DRONE, PLUCK]) {
      engine.setControl(MODE, 1)
      renderJacks(engine, BLOCK / SR)
      engine.setControl(MODE, 0)
      renderJacks(engine, BLOCK / SR)
      expect(engine.settings()).toEqual([want, 3])
    }
  })

  // The shared NaN test below picks effects by an audio input that starts
  // with the audio source. This one starts with its CV jack off, so it gets
  // its own test, in every mode, and one for IN1 and IN2.
  it('plays on after a NaN, an infinity or a huge voltage on any jack, in every mode', async () => {
    for (const mode of [PLUCK, BOW, DRONE]) {
      for (const jack of [IN1, IN2, CV]) {
        for (const volts of [NaN, Infinity, 1e30]) {
          const label = `mode ${mode}, jack ${jack}, ${volts} V`
          const engine = await karplus({ semis: 24, damp: 0.2, mode })
          engine.setSource(CV, 'audio', { wave: 2, pitch: 330, level: 2, mode: 0 })
          engine.setSource(IN1, 'clock')
          renderJacks(engine, 0.6)
          engine.setSource(jack, 'voltage', { volts })
          const bad = renderJacks(engine, 0.1).outs[0]
          expect(bad.every(Number.isFinite), label).toBe(true)
          // The output clamp turns a NaN into +5 V, so a module that passed
          // the NaN on would sit at the clamp.
          expect(shareAbove(bad, 4.9), label).toBeLessThan(0.01)
          engine.setSource(jack, jack === CV ? 'audio' : 'clock', { wave: 2, pitch: 330, level: 2, mode: 0 })
          renderJacks(engine, 0.6)
          const r = renderJacks(engine, 0.5)
          expect(span(r.outs[0]), label).toBeGreaterThan(1)
          expect(shareAbove(r.outs[0], 4.9), label).toBe(0)
          expect(Number.isFinite(engine.lights()[0]), label).toBe(true)
        }
      }
    }
  })

  it('puts a NaN pitch knob back to its default, A3', async () => {
    const want = noteHz(24)
    const engine = await karplus({ semis: 0, damp: 0, colour: 10 })
    engine.setControl(PITCH, NaN)
    const r = ring(pluck(engine, 0.6), want, SR)
    expect(span(r)).toBeGreaterThan(0.05)
    expect(Math.abs(cents(peakHz(r, want, SR), want))).toBeLessThan(3)
  })

  // The core also snaps its damping, color and mix smoothers to their
  // targets, so that none of them sits in the subnormal range when its
  // target is 0. That changes no output sample, so no test here can see it;
  // the host measurement found all three subnormal after 60 s at 0 before
  // the fix, and none after.
})

describe.runIf(modules.some((m) => m.slug === 'mod2-reverb'))('mod2-reverb behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-reverb')
  const [SIZE, DECAY, MIX, MODE] = [0, 1, 2, 3]
  const [IN2, CV] = [0, 1]
  const [MODE_SETTING, DAMP_SETTING] = [0, 1]
  const [HALL, PLATE] = [0, 1]

  // The control laws, as the core's comments state them. Size scales the
  // tank delays by 0.35 + 0.65 * knob, Plate by 0.55 more, and the Hall
  // pre-delay (80 ms at the top) by the same size. Decay is the gain g =
  // 0.30 + 0.68 * knob, applied twice in each branch of the tank.
  const sizeOf = (knob) => 0.35 + 0.65 * knob
  const gainOf = (knob) => 0.3 + 0.68 * knob
  // Line times in seconds, from ReverbCore.h.
  const PRE = 0.08
  const [DD1L, D1L, DD2L, D2L] = [0.022579, 0.149625, 0.060481, 0.124999]
  const [DD1R, D1R, DD2R, D2R] = [0.030509, 0.141695, 0.089244, 0.10628]
  // The earliest wet sample: the diffusers pass part of their input at
  // once, and the output taps sit at the ends of the first tank delays. The
  // shorter one, D1R, comes first. The pre-delay and D1R are each written
  // before they are read, so each is one sample short. Plate has no
  // pre-delay.
  const firstArrival = (knob, mode, sampleRate) =>
    mode === HALL
      ? PRE * sizeOf(knob) + D1R * sizeOf(knob) - 2 / sampleRate
      : D1R * sizeOf(knob) * 0.55 - 1 / sampleRate
  // The mean time of one pass through one branch. An all-pass delays its
  // energy by its own length on average, so each counts in full. The first
  // all-pass of each branch runs at 97 % of its length.
  function branchSeconds(knob, mode) {
    const t = sizeOf(knob) * (mode === PLATE ? 0.55 : 1)
    const left = 0.97 * DD1L + t * D1L + DD2L + t * D2L
    const right = 0.97 * DD1R + t * D1R + DD2R + t * D2R
    return (left + right) / 2
  }
  // Each pass through a branch scales the signal by g^2 (no damping).
  const rt60Of = (sizeKnob, decayKnob, mode) =>
    (60 * branchSeconds(sizeKnob, mode)) / (-40 * Math.log10(gainOf(decayKnob)))

  // damp is the Damping setting's step: 0 to 10, each 10 %.
  async function reverb({ size = 0.6, decay = 0.6, mix = 1, mode = HALL, damp = 0, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(SIZE, size)
    engine.setControl(DECAY, decay)
    engine.setControl(MIX, mix)
    engine.setSetting(MODE_SETTING, mode)
    engine.setSetting(DAMP_SETTING, damp)
    return engine
  }

  // Play a signal of our own (volts) into the CV jack, past the bench
  // sources, with IN2 low unless `in2` gives it. Returns the output and the
  // LED after each block.
  function play(engine, xs, in2 = null) {
    const out = new Float32Array(xs.length)
    const lights = []
    for (let i = 0; i < xs.length; i += BLOCK) {
      const n = Math.min(BLOCK, xs.length - i)
      engine.inputs[CV].buf.fill(0)
      engine.inputs[CV].buf.set(xs.subarray(i, i + n))
      engine.inputs[IN2].buf.fill(0)
      if (in2) engine.inputs[IN2].buf.set(in2.subarray(i, i + n))
      engine.wm.wm_process(n)
      out.set(engine.outputs[0].buf.subarray(0, n), i)
      lights.push(engine.lights()[0])
    }
    out.lights = lights
    return out
  }

  // Press and release the Mode button. The bench holds a press for one
  // block of its own process(), so the press goes through it.
  function press(engine) {
    engine.setControl(MODE, 1)
    renderJacks(engine, BLOCK / SR)
    engine.setControl(MODE, 0)
    renderJacks(engine, BLOCK / SR)
  }

  // Seeded white noise, uniform in +/-volts (the bench noise uses
  // Math.random).
  function seededNoise(seconds, sampleRate, volts) {
    let s = 12345
    return Float32Array.from({ length: Math.round(seconds * sampleRate) }, () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0
      return volts * ((s / 2 ** 32) * 2 - 1)
    })
  }

  // A burst of noise, then silence: the tail is everything after the burst.
  function burstTail(engine, sampleRate, tailSeconds, volts = 2.5, burstSeconds = 0.3) {
    const burst = seededNoise(burstSeconds, sampleRate, volts)
    const xs = new Float32Array(Math.round((burstSeconds + tailSeconds) * sampleRate))
    xs.set(burst)
    return play(engine, xs).subarray(burst.length)
  }

  // RT60 from the Schroeder energy decay curve, fitted from -5 dB to -25 dB.
  function rt60(xs, sampleRate) {
    const e = new Float64Array(xs.length + 1)
    for (let i = xs.length - 1; i >= 0; i--) e[i] = e[i + 1] + xs[i] * xs[i]
    let i5 = -1
    for (let i = 0; i < xs.length; i++) {
      const db = 10 * Math.log10(e[i] / e[0])
      if (i5 < 0 && db <= -5) i5 = i
      if (db <= -25) return (3 * (i - i5)) / sampleRate
    }
    return Infinity
  }

  // The signal under a Hann window.
  const hann = (xs) => xs.map((v, i) => v * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (xs.length - 1))))

  // RT60 of one band, from the drop of its power between two stretches of
  // the tail, 1 s apart. Each stretch is five windows of 0.1 s, and the
  // power is the mean over 24 frequencies spread evenly in pitch.
  function bandRt60(tail, sampleRate, lo, hi) {
    const freqs = Array.from({ length: 24 }, (_, k) => lo * (hi / lo) ** ((k + 0.5) / 24))
    const n = Math.round(0.1 * sampleRate)
    const power = (start) => {
      let p = 0
      for (let w = 0; w < 5; w++) {
        const a = Math.round((start + 0.1 * w) * sampleRate)
        const seg = hann(tail.subarray(a, a + n))
        for (const f of freqs) p += powerAt(seg, f, sampleRate)
      }
      return p
    }
    const dbPerSecond = 10 * Math.log10(power(1.1) / power(0.1))
    return -60 / dbPerSecond
  }

  it('starts with the audio source on the CV jack, at Hall and 50 % damping, and IN2 off', async () => {
    expect(initialSourceKind(desc.inputs.find((j) => j.index === CV))).toBe('audio')
    expect(desc.inputs.find((j) => j.index === IN2).defaultSource).toBeUndefined()
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([HALL, 5])
  })

  // The delays are set in seconds, so the first wet sample comes at the
  // same time at every rate. 192 kHz with Size at the top also reads the
  // longest pre-delay and tank delay from the largest buffer.
  for (const sampleRate of [SR, 44100, 96000, 192000]) {
    it(`starts the wet signal after the pre-delay and the first tank delay, in each mode, at ${sampleRate} Hz`, async () => {
      for (const mode of [HALL, PLATE]) {
        for (const size of [0, 0.6, 1]) {
          const engine = await reverb({ size, mode, sampleRate })
          const xs = new Float32Array(Math.round(0.3 * sampleRate))
          xs[0] = 5
          const out = play(engine, xs)
          const first = out.findIndex((v) => Math.abs(v) > 1e-4)
          expect(first, `mode ${mode} size ${size}`).toBeGreaterThan(0)
          const want = firstArrival(size, mode, sampleRate)
          expect(Math.abs(first / sampleRate - want), `mode ${mode} size ${size}`).toBeLessThan(1.5 / sampleRate)
        }
      }
    })
  }

  // RT60 from a loud noise burst, against 60 * T / (-40 log10 g). The int16
  // lines truncate toward zero on each write and the interpolation takes
  // some treble on each pass, so the tail runs a little short of the law,
  // most of all at the top of Decay.
  for (const sampleRate of [SR, 44100]) {
    it(`decays as the Decay law says in each mode, at ${sampleRate} Hz`, async () => {
      for (const mode of [HALL, PLATE]) {
        for (const [decay, lo, hi] of [
          [0, 0.8, 1.15],
          [0.5, 0.8, 1.15],
          [1, 0.7, 1.05],
        ]) {
          const want = rt60Of(0.6, decay, mode)
          const engine = await reverb({ decay, mode, sampleRate })
          const tail = burstTail(engine, sampleRate, decay === 1 ? 30 : 6)
          expect(span(tail.subarray(0, sampleRate / 10))).toBeGreaterThan(0.5)
          const got = rt60(tail, sampleRate)
          expect(
            got / want,
            `mode ${mode} decay ${decay}: ${got.toFixed(2)} s, law ${want.toFixed(2)} s`,
          ).toBeGreaterThan(lo)
          expect(got / want, `mode ${mode} decay ${decay}: ${got.toFixed(2)} s, law ${want.toFixed(2)} s`).toBeLessThan(
            hi,
          )
        }
      }
    })
  }

  it('makes a longer tail with a larger Size, and a shorter one in Plate', async () => {
    const hall0 = rt60(burstTail(await reverb({ size: 0, decay: 0.5 }), SR, 6), SR)
    const hall1 = rt60(burstTail(await reverb({ size: 1, decay: 0.5 }), SR, 6), SR)
    const plate1 = rt60(burstTail(await reverb({ size: 1, decay: 0.5, mode: PLATE }), SR, 6), SR)
    // The law gives 1.39 s, 2.33 s and 1.61 s.
    expect(hall1 / hall0).toBeGreaterThan(1.4)
    expect(hall1 / plate1).toBeGreaterThan(1.2)
  })

  // The damping one-pole keeps the cutoff it has on the hardware, in hertz,
  // at every rate. The core used to apply the hardware's coefficient per
  // sample at any rate, so the cutoff rose with the rate: at full damping
  // the 1-2 kHz band rang 2.0 s at 48 kHz and 3.0 s at 96 kHz.
  it('darkens the tail with damping by the same amount at 44.1, 48 and 96 kHz', async () => {
    const mids = []
    for (const sampleRate of [44100, SR, 96000]) {
      const full = burstTail(await reverb({ decay: 0.75, damp: 10, sampleRate }), sampleRate, 1.8)
      const none = burstTail(await reverb({ decay: 0.75, damp: 0, sampleRate }), sampleRate, 1.8)
      const mid = bandRt60(full, sampleRate, 1000, 2000)
      mids.push(mid)
      // Full damping is a 614 Hz cutoff: it cuts the 3-4.5 kHz tail to less
      // than half of its length with no damping (1.0 s against 3.5 to 4.5 s).
      expect(
        bandRt60(full, sampleRate, 3000, 4500) / bandRt60(none, sampleRate, 3000, 4500),
        `${sampleRate} Hz`,
      ).toBeLessThan(0.5)
    }
    // Measured 1.73 s, 1.73 s and 1.69 s.
    expect(Math.max(...mids) / Math.min(...mids), mids.map((v) => v.toFixed(2)).join(' ')).toBeLessThan(1.2)
  })

  it('stays bounded at the top of Decay and Size under full-scale noise, still moves after 10 s, and ends at exactly 0 V', async () => {
    // The gain stops at 0.98, so the tank never grows without bound; the
    // int16 lines also clamp at full scale. With no input the tail ends,
    // and the int16 truncation ends it at exactly 0 (45 s after 60 s of
    // full-scale noise in Hall, 31 s in Plate).
    for (const mode of [HALL, PLATE]) {
      const engine = await reverb({ size: 1, decay: 1, mode })
      const loud = play(engine, seededNoise(10, SR, 5))
      expect(loud.every(Number.isFinite)).toBe(true)
      const tail = loud.subarray(loud.length - SR / 2)
      expect(span(tail), `mode ${mode}`).toBeGreaterThan(4)
      expect(Math.abs(mean(tail)), `mode ${mode}`).toBeLessThan(0.6)
      const quiet = play(engine, new Float32Array(60 * SR))
      expect(span(quiet.subarray(0, SR)), `mode ${mode}`).toBeGreaterThan(1)
      expect(
        quiet.slice(-BLOCK).every((v) => v === 0),
        `mode ${mode}`,
      ).toBe(true)
    }
  })

  it('holds the tail while IN2 is above 1 V, and lets no new input into it', async () => {
    // Decay 0 dies by 60 dB in about 0.7 s. Frozen, the gain is exactly 1
    // and the damping is off; only the int16 truncation drains the tail.
    for (const mode of [HALL, PLATE]) {
      const engine = await reverb({ decay: 0, mode })
      const burst = seededNoise(1, SR, 2.5)
      play(engine, burst)
      const gate = new Float32Array(3 * SR).fill(1.1)
      const held = play(engine, new Float32Array(3 * SR), gate)
      const rms = (xs) => Math.sqrt(mean(xs.map((v) => v * v)))
      const early = rms(held.subarray(0, SR / 2))
      const late = rms(held.subarray(held.length - SR / 2))
      expect(early, `mode ${mode}`).toBeGreaterThan(0.1)
      expect(late / early, `mode ${mode}`).toBeGreaterThan(0.5)
      const free = play(engine, new Float32Array(3 * SR))
      expect(rms(free.subarray(free.length - SR / 2)) / early, `mode ${mode}`).toBeLessThan(1e-3)
    }
    // An empty tank, frozen, stays empty while noise plays into it.
    const engine = await reverb({ decay: 1 })
    const out = play(engine, seededNoise(1, SR, 5), new Float32Array(SR).fill(1.1))
    expect(out.every((v) => v === 0)).toBe(true)
  })

  it('passes the input with no change at mix 0, and only the late wet signal at mix 1', async () => {
    for (const mode of [HALL, PLATE]) {
      const dry = await reverb({ mix: 0, mode })
      dry.setSource(CV, 'audio', { wave: 3, pitch: 110, level: 5, mode: 0 })
      const r = renderJacks(dry, 0.3)
      expect(span(r.ins[CV])).toBeGreaterThan(9)
      expect(worstDiff(r.outs[0], r.ins[CV]), `mode ${mode}`).toBeLessThan(1e-5)
    }
    // out = in + (wet - in) * mix, and the wet signal starts 164 ms late, so
    // a click comes out at (1 - mix) of its size and then nothing.
    for (const mix of [1, 0.4]) {
      const xs = new Float32Array(SR / 10)
      xs[0] = 2.5
      const out = play(await reverb({ mix }), xs)
      expect(Math.abs(out[0] - 2.5 * (1 - mix)), `mix ${mix}`).toBeLessThan(1e-4)
      expect(
        out.subarray(1).every((v) => v === 0),
        `mix ${mix}`,
      ).toBe(true)
    }
  })

  it('lights the LED with the tail, and puts it at exactly 0 after the tail ends', async () => {
    // The LED level must reach 0, not stop on a subnormal number. The core
    // used to leave it at about 2.7e-42. The size, decay, damping and mix
    // smoothers snap the same way, but near 0 they do not reach the output,
    // so no test here can see them.
    const engine = await reverb({ decay: 0 })
    const loud = play(engine, seededNoise(1, SR, 2.5))
    expect(loud.lights.at(-1)).toBeGreaterThan(0.2)
    play(engine, new Float32Array(BLOCK))
    runSilent(engine, 15)
    expect(engine.lights()[0]).toBe(0)
  })

  it('plays on after a NaN on the audio input in Plate', async () => {
    // The shared NaN test runs Hall, the default mode.
    const engine = await reverb({ mode: PLATE, mix: 0.5 })
    engine.setSource(CV, 'voltage', { volts: NaN })
    const bad = renderJacks(engine, 0.1)
    expect(bad.outs[0].every(Number.isFinite)).toBe(true)
    expect(shareAbove(bad.outs[0], 4.9)).toBe(0)
    engine.setSource(CV, 'audio', { wave: 2, pitch: 330, level: 2, mode: 0 })
    renderJacks(engine, 0.3)
    const r = renderJacks(engine, 0.3)
    expect(span(r.outs[0])).toBeGreaterThan(1)
    expect(shareAbove(r.outs[0], 4.9)).toBe(0)
    expect(Number.isFinite(engine.lights()[0])).toBe(true)
  })

  it('steps the mode with the button and shows it in the setting: Plate, Hall', async () => {
    const engine = await reverb({ damp: 3 })
    // The button's trigger starts uninitialized: one block with it up first.
    renderJacks(engine, BLOCK / SR)
    for (const want of [PLATE, HALL]) {
      press(engine)
      expect(engine.settings()).toEqual([want, 3])
    }
  })

  it('sounds the mode that the button picked, and steps on from the mode that the setting picked', async () => {
    // The first wet sample tells the mode apart: 164 ms in Hall, 58 ms in
    // Plate at the default Size.
    const arrival = (engine) => {
      const xs = new Float32Array(SR / 4)
      xs[0] = 5
      return play(engine, xs).findIndex((v) => Math.abs(v) > 1e-4) / SR
    }
    // The presses run the bench, so its audio source must be off: 0 V.
    const engine = await reverb()
    engine.setSource(CV, 'voltage', { volts: 0 })
    renderJacks(engine, BLOCK / SR)
    press(engine)
    expect(engine.settings()[0]).toBe(PLATE)
    expect(Math.abs(arrival(engine) - firstArrival(0.6, PLATE, SR))).toBeLessThan(1.5 / SR)
    // wm_reset() clears the tank and goes back to Hall; the setting then
    // picks Plate, and the button steps on from there.
    engine.wm.wm_reset()
    engine.setSetting(MODE_SETTING, PLATE)
    renderJacks(engine, BLOCK / SR)
    press(engine)
    expect(engine.settings()[0]).toBe(HALL)
    expect(Math.abs(arrival(engine) - firstArrival(0.6, HALL, SR))).toBeLessThan(1.5 / SR)
  })

  it('ignores a mode outside 0 to 1 and a damping outside 0 to 10', async () => {
    const engine = await reverb({ mode: PLATE, damp: 4 })
    for (const v of [-1, 2]) engine.setSetting(MODE_SETTING, v)
    for (const v of [-1, 11]) engine.setSetting(DAMP_SETTING, v)
    expect(engine.settings()).toEqual([PLATE, 4])
  })

  it('clears the tank and goes back to Hall and 50 % damping on reset', async () => {
    const engine = await reverb({ mode: PLATE, damp: 8 })
    engine.setSource(CV, 'audio', { wave: 3, pitch: 110, level: 5, mode: 0 })
    expect(span(renderJacks(engine, 0.3).outs[0])).toBeGreaterThan(1)
    engine.wm.wm_reset()
    expect(engine.settings()).toEqual([HALL, 5])
    // A tank that kept its audio would ring on in silence.
    const out = play(engine, new Float32Array(SR / 2))
    expect(out.every((v) => v === 0)).toBe(true)
  })

  it('puts a control back to its default on a NaN', async () => {
    // Size, decay and mix have defaults above 0 (0.6, 0.6 and 0.4). A NaN
    // clamped to 0 would give a smaller room, a short tail and a dry output.
    // The core also keeps a NaN parameter out of its smoothers, but the glue
    // never passes it one, so no test here can see that.
    const nan = await reverb({ size: 1, decay: 1, mix: 1 })
    for (const c of [SIZE, DECAY, MIX]) nan.wm.wm_set_control(c, NaN)
    const ref = await reverb({ size: 0.6, decay: 0.6, mix: 0.4 })
    const ref2 = await reverb({ size: 0, decay: 0, mix: 0 })
    const xs = seededNoise(0.5, SR, 2.5)
    const a = play(nan, xs)
    const b = play(ref, xs)
    const c = play(ref2, xs)
    expect(worstDiff(a, xs)).toBeGreaterThan(0.5)
    expect(worstDiff(a, b)).toBe(0)
    expect(worstDiff(a, c)).toBeGreaterThan(0.5)
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-delay'))('mod2-delay behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-delay')
  const [TIME, FEEDBACK, MIX, MODE] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const MODE_SETTING = 0
  const [CLEAN, DIRTY] = [0, 1]

  // The control laws, as the core's comments state them: the time is
  // 10 ms * 500 ** knob, the feedback 1.1 * knob, and with a clock on IN1 the
  // knob picks one of eight ratios of the clock period, in eighths of its
  // travel.
  const timeSec = (knob) => 0.01 * 500 ** knob
  const knobForTime = (sec) => Math.log(sec / 0.01) / Math.log(500)
  const feedbackOf = (knob) => 1.1 * knob
  const RATIOS = [1 / 4, 1 / 3, 1 / 2, 2 / 3, 3 / 4, 1, 3 / 2, 2]
  const knobForRatio = (i) => (i + 0.5) / 8

  async function delay({ time = 0.5, feedback = 0, mix = 1, mode = CLEAN, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(TIME, time)
    engine.setControl(FEEDBACK, feedback)
    engine.setControl(MIX, mix)
    engine.setSetting(MODE_SETTING, mode)
    return engine
  }

  // Play signals of our own (volts) into the jacks, past the bench sources:
  // `cv` into the audio jack, `in1` and `in2` (or 0 V) into IN1 and IN2.
  // Returns the output, with the LED after each block.
  function play(engine, cv, { in1 = null, in2 = null } = {}) {
    const out = new Float32Array(cv.length)
    const lights = []
    for (let i = 0; i < cv.length; i += BLOCK) {
      const n = Math.min(BLOCK, cv.length - i)
      for (const [j, xs] of [
        [CV, cv],
        [IN1, in1],
        [IN2, in2],
      ]) {
        engine.inputs[j].buf.fill(0)
        if (xs) engine.inputs[j].buf.set(xs.subarray(i, i + n))
      }
      engine.wm.wm_process(n)
      out.set(engine.outputs[0].buf.subarray(0, n), i)
      lights.push(engine.lights()[0])
    }
    out.lights = lights
    return out
  }

  // Press and release the colour button through the bench, which holds a
  // press for one block of its own process().
  function press(engine) {
    engine.setControl(MODE, 1)
    renderJacks(engine, BLOCK / SR)
    engine.setControl(MODE, 0)
    renderJacks(engine, BLOCK / SR)
  }

  const silence = (seconds, sampleRate = SR) => new Float32Array(Math.round(seconds * sampleRate))

  // A pulse of `volts` for `width` samples at sample `at`, then silence.
  function pulse(seconds, { at = 0, volts = 2.5, width = 1, sampleRate = SR } = {}) {
    const xs = silence(seconds, sampleRate)
    xs.fill(volts, at, at + width)
    return xs
  }

  const sineWave = (hz, seconds, { sampleRate = SR, volts = 1, from = 0, to = Infinity } = {}) =>
    Float32Array.from({ length: Math.round(seconds * sampleRate) }, (_, i) => {
      const t = i / sampleRate
      return t >= from && t < to ? volts * Math.sin(2 * Math.PI * hz * t) : 0
    })

  // Seeded noise (no Math.random): a 32-bit LCG, +/-volts.
  function noise(seconds, { volts = 1.5, sampleRate = SR, to = Infinity } = {}) {
    let s = 12345
    return Float32Array.from({ length: Math.round(seconds * sampleRate) }, (_, i) => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0
      return i / sampleRate < to ? volts * (s / 2 ** 31 - 1) : 0
    })
  }

  const peakIndex = (xs, from = 0) => {
    let best = from
    for (let i = from; i < xs.length; i++) if (Math.abs(xs[i]) > Math.abs(xs[best])) best = i
    return best
  }
  const peak = (xs) => xs.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
  const largestStep = (xs) => {
    let m = 0
    for (let i = 1; i < xs.length; i++) m = Math.max(m, Math.abs(xs[i] - xs[i - 1]))
    return m
  }

  it('starts with the audio source on the CV jack, IN1 and IN2 off, and Clean repeats', async () => {
    expect(desc.inputs.map(initialSourceKind)).toEqual(['off', 'off', 'audio'])
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([CLEAN])
  })

  // One click in, one echo out: with no feedback and full mix, the output's
  // only peak is the echo, at 10 ms * 500 ** knob.
  for (const sampleRate of [SR, 44100]) {
    it(`echoes a click after 10 ms * 500 ** knob, at ${sampleRate} Hz`, async () => {
      for (const knob of [0, 0.25, 0.5, 0.75]) {
        const want = timeSec(knob) * sampleRate
        const engine = await delay({ time: knob, sampleRate })
        const out = play(engine, pulse(timeSec(knob) + 0.1, { sampleRate }))
        expect(peak(out), `knob ${knob}`).toBeGreaterThan(1)
        expect(Math.abs(peakIndex(out) - want), `knob ${knob}`).toBeLessThan(2)
      }
    })
  }

  // The longest time needs the whole buffer, which the glue sizes for 5 s at
  // the page's rate.
  for (const sampleRate of [96000, 192000]) {
    it(`echoes a click after 5 s with the knob fully clockwise, at ${sampleRate} Hz`, async () => {
      const engine = await delay({ time: 1, sampleRate })
      const out = play(engine, pulse(5.05, { sampleRate }))
      expect(peak(out)).toBeGreaterThan(1)
      expect(Math.abs(peakIndex(out) - 5 * sampleRate)).toBeLessThan(3)
    })
  }

  it('passes only the dry input at mix 0, and only the echo at mix 1', async () => {
    const xs = sineWave(440, 0.5, { volts: 4 })
    const dry = play(await delay({ mix: 0, feedback: 0.5 }), xs)
    expect(span(xs)).toBeGreaterThan(7.9)
    expect(worstDiff(dry, xs)).toBeLessThan(1e-5)
    // Before the first echo (223.6 ms at the middle of the knob) the wet
    // output is silent.
    const wet = play(await delay({ mix: 1 }), xs)
    expect(peak(wet.subarray(0, Math.round(0.2 * SR)))).toBe(0)
    expect(span(wet.subarray(Math.round(0.25 * SR)))).toBeGreaterThan(5)
  })

  // Each pass multiplies a small repeat by the feedback, 1.1 * knob, in both
  // colours. The click is 0.25 V, where the saturators are linear; 2 ms long,
  // so the Dirty low-pass passes most of its level.
  it('multiplies each repeat by 1.1 * the feedback knob, Clean and Dirty', async () => {
    for (const mode of [CLEAN, DIRTY]) {
      for (const knob of [0.2, 0.5, 0.8]) {
        const t = timeSec(0.25)
        const n = Math.round(t * SR)
        const engine = await delay({ time: 0.25, feedback: knob, mode })
        const out = play(engine, pulse(3.5 * t, { volts: 0.25, width: 96 }))
        const pass = (k) => peak(out.subarray(k * n - 50, k * n + 150))
        expect(pass(1), `mode ${mode} knob ${knob}`).toBeGreaterThan(0.2)
        const g = pass(2) / pass(1)
        // Dirty's low-pass takes a little off a 2 ms pulse.
        expect(g, `mode ${mode} knob ${knob}`).toBeGreaterThan(feedbackOf(knob) * (mode === DIRTY ? 0.95 : 0.97))
        expect(g, `mode ${mode} knob ${knob}`).toBeLessThan(feedbackOf(knob) * 1.03)
      }
    }
  })

  // The Dirty low-pass is set so that it sounds as on the hardware at
  // 36,621 Hz: its pole sits at 3265.5 Hz at every rate, so a pass of a
  // small 2.5 kHz tone loses the same share at 48 kHz and 96 kHz. A one-pole
  // y += a (x - y), a = 1 - exp(-2 pi 3265.5 / fs), passes
  // a / |1 - (1 - a) e^(-jw)| at w = 2 pi f / fs. The delay is 50 ms, a whole
  // number of samples at both rates, so the read adds no filter of its own.
  it('darkens each Dirty pass by the same one-pole at 48 kHz and at 96 kHz', async () => {
    const ratios = []
    for (const sampleRate of [SR, 96000]) {
      const knob = 0.5
      const t = 0.05
      const n = Math.round(t * sampleRate)
      const engine = await delay({ time: knobForTime(t), feedback: knob, mode: DIRTY, sampleRate })
      const out = play(engine, sineWave(2500, 3 * t, { sampleRate, volts: 0.25, to: 0.04 }))
      const win = (k) => out.subarray(k * n + Math.round(0.01 * sampleRate), k * n + Math.round(0.03 * sampleRate))
      const g = Math.sqrt(powerAt(win(2), 2500, sampleRate) / powerAt(win(1), 2500, sampleRate)) / feedbackOf(knob)
      const a = 1 - Math.exp((-2 * Math.PI * 3265.5) / sampleRate)
      const w = (2 * Math.PI * 2500) / sampleRate
      const want = a / Math.hypot(1 - (1 - a) * Math.cos(w), (1 - a) * Math.sin(w))
      expect(peak(win(1)), `${sampleRate} Hz`).toBeGreaterThan(0.2)
      expect(Math.abs(g - want), `${sampleRate} Hz: ${g.toFixed(4)} against ${want.toFixed(4)}`).toBeLessThan(0.01)
      ratios.push(g)
    }
    expect(Math.abs(ratios[0] - ratios[1])).toBeLessThan(0.01)
  })

  // Below 100 % (91 % of the knob) the repeats decay to the last int16 step
  // and then stop at exactly 0 V, in both colours.
  it('ends the repeats at exactly 0 V below 100 % feedback, Clean and Dirty', async () => {
    for (const mode of [CLEAN, DIRTY]) {
      const engine = await delay({ time: 0, feedback: 0.85, mode })
      const out = play(engine, noise(6, { to: 0.1 }))
      expect(span(out.subarray(0, Math.round(0.2 * SR))), `mode ${mode}`).toBeGreaterThan(1)
      expect(peak(out.subarray(Math.round(5 * SR))), `mode ${mode}`).toBe(0)
    }
  })

  // Above 100 % a repeat grows until the soft saturation holds it at a
  // steady level: peaks of 0.53 of full scale (2.66 V) Clean and 0.39
  // (1.93 V) Dirty, at full feedback. It never stops and never clips.
  for (const sampleRate of [SR, 44100]) {
    it(`self-oscillates at a steady level for 10 s at full feedback, at ${sampleRate} Hz`, async () => {
      for (const [mode, lo, hi] of [
        [CLEAN, 2.2, 3.2],
        [DIRTY, 1.5, 2.4],
      ]) {
        const engine = await delay({ time: knobForTime(0.3), feedback: 1, mode, sampleRate })
        const out = play(engine, noise(10, { sampleRate, to: 0.1 }))
        const last = out.subarray(Math.round(9 * sampleRate))
        expect(peak(last), `mode ${mode}`).toBeGreaterThan(lo)
        expect(peak(last), `mode ${mode}`).toBeLessThan(hi)
        expect(span(last), `mode ${mode}`).toBeGreaterThan(2 * lo * 0.9)
        expect(Math.abs(mean(last)), `mode ${mode}`).toBeLessThan(0.3)
      }
    })
  }

  // Hold: the line repeats every round(time * fs) samples, with no change,
  // and the input stays out. Here the hold starts during a 2 kHz burst, and
  // a loud 300 Hz tone plays into the CV jack all through the hold; at full
  // mix none of it may reach the output. The time is 223.6 ms, 10733.13
  // samples: a fractional read, which a float rewrite would low-pass on every
  // pass.
  for (const mode of [CLEAN, DIRTY]) {
    it(`repeats the held audio with no change and keeps the input out, ${mode === DIRTY ? 'Dirty' : 'Clean'}`, async () => {
      const engine = await delay({ time: 0.5, feedback: 0.5, mode })
      const seconds = 12
      const cv = sineWave(2000, seconds, { volts: 3, to: 0.5 })
      const tone = sineWave(300, seconds, { volts: 4, from: 0.5 })
      for (let i = 0; i < cv.length; i++) cv[i] += tone[i]
      const in2 = silence(seconds)
      in2.fill(5, Math.round(0.45 * SR))
      const out = play(engine, cv, { in2 })
      const loop = Math.round(timeSec(0.5) * SR)
      const a = Math.round(1 * SR)
      const k = Math.floor((10 * SR) / loop)
      const first = out.subarray(a, a + loop)
      expect(span(first)).toBeGreaterThan(4)
      expect(worstDiff(first, out.subarray(a + k * loop, a + (k + 1) * loop))).toBeLessThan(1e-6)
      // No 300 Hz in the held loop.
      expect(powerAt(first, 300, SR) / powerAt(first, 2000, SR)).toBeLessThan(1e-3)
    })
  }

  it('does not click when the hold gate goes high or low', async () => {
    const engine = await delay({ time: 0.5, feedback: 0.5, mix: 0.5 })
    const seconds = 4
    const cv = sineWave(220, seconds, { volts: 2.5 })
    const in2 = silence(seconds)
    in2.fill(5, Math.round(1.5 * SR), Math.round(3 * SR))
    const out = play(engine, cv, { in2 })
    const own = largestStep(out.subarray(Math.round(1 * SR), Math.round(1.4 * SR)))
    expect(own).toBeGreaterThan(0.03)
    for (const at of [1.5, 3]) {
      const edge = largestStep(out.subarray(Math.round(at * SR) - 4, Math.round(at * SR) + 4))
      expect(edge, `at ${at} s`).toBeLessThan(1.5 * own)
    }
    // The held repeat goes on after the gate falls, and decays.
    expect(span(out.subarray(Math.round(3.1 * SR)))).toBeGreaterThan(1)
  })

  // A time change crossfades from the old read head to the new one in a
  // 35 ms raised cosine. Here the old head reads silence and the new one a
  // 2 kHz tone, so the output rises along (1 - cos(pi x)) / 2: from 10 % to
  // 90 % in 59 % of the fade, 20.6 ms.
  for (const sampleRate of [SR, 96000]) {
    it(`crossfades to a new time in 35 ms, with no click, at ${sampleRate} Hz`, async () => {
      const engine = await delay({ time: 0.5, sampleRate })
      const seconds = 1.6
      // Tone for 1 s, then silence. At 1.25 s the old head (223.6 ms) reads
      // silence and the new one (1.057 s) reads the tone.
      const cv = sineWave(2000, seconds, { sampleRate, volts: 4, to: 1 })
      const change = Math.round(1.25 * sampleRate)
      const before = play(engine, cv.subarray(0, change))
      engine.setControl(TIME, 0.75)
      const after = play(engine, cv.subarray(change))
      expect(peak(before.subarray(Math.round(1.24 * sampleRate)))).toBe(0)
      // The envelope: the peak in each 0.5 ms (one cycle of the tone).
      const cyc = Math.round(sampleRate / 2000)
      const env = []
      for (let i = 0; i + cyc <= Math.round(0.06 * sampleRate); i += cyc) env.push(peak(after.subarray(i, i + cyc)))
      const full = Math.max(...env)
      expect(full).toBeGreaterThan(3)
      const t10 = env.findIndex((v) => v > 0.1 * full) * 0.5
      const t90 = env.findIndex((v) => v > 0.9 * full) * 0.5
      expect(t90 - t10).toBeGreaterThan(18)
      expect(t90 - t10).toBeLessThan(23.5)
      // The fade starts within one block of the change: the raised cosine
      // reaches 10 % at 20.5 % of the fade, 7.2 ms.
      expect(t10).toBeLessThan(10.5)
      // No step larger than the tone's own.
      expect(largestStep(after)).toBeLessThan(1.1 * largestStep(before))
    })
  }

  it('does not click when the time knob jumps on a steady tone', async () => {
    const engine = await delay({ time: 0.5, feedback: 0.5 })
    const cv = sineWave(220, 3, { volts: 4 })
    const a = play(engine, cv.subarray(0, SR))
    engine.setControl(TIME, 0.62)
    const b = play(engine, cv.subarray(SR, 2 * SR))
    engine.setControl(TIME, 0.4)
    const c = play(engine, cv.subarray(2 * SR))
    const own = largestStep(a.subarray(Math.round(0.5 * SR)))
    expect(own).toBeGreaterThan(0.05)
    expect(largestStep(b)).toBeLessThan(1.2 * own)
    expect(largestStep(c)).toBeLessThan(1.2 * own)
  })

  // With the bench clock at 120 BPM (a 0.5 s period) on IN1, the time is a
  // ratio of 0.5 s, picked in eighths of the knob.
  for (const sampleRate of [SR, 44100]) {
    it(`locks the time to ratios of the bench clock at 120 BPM, at ${sampleRate} Hz`, async () => {
      for (const i of [0, 2, 5, 7]) {
        const engine = await delay({ time: knobForRatio(i), sampleRate })
        engine.setBpm(120)
        engine.setSource(IN1, 'clock')
        engine.setSource(CV, 'off')
        // The jack is high at sample 0, which is no edge. The edges at 0.5 s
        // and 1 s measure the period.
        renderJacks(engine, 1.2)
        // A click of our own, with the clock going on IN1.
        const want = 0.5 * RATIOS[i] * sampleRate
        const n = Math.round(0.5 * RATIOS[i] * sampleRate + 0.1 * sampleRate)
        const out = new Float32Array(n)
        for (let s = 0; s < n; s += BLOCK) {
          const m = Math.min(BLOCK, n - s)
          for (const { jack, buf } of engine.inputs) engine.sources.get(jack.index).fill(buf, m, engine.transport)
          engine.inputs[CV].buf.fill(0)
          if (s === 0) engine.inputs[CV].buf[0] = 2.5
          engine.wm.wm_process(m)
          engine.transport.advance(m)
          out.set(engine.outputs[0].buf.subarray(0, m), s)
        }
        expect(peak(out), `ratio ${RATIOS[i]}`).toBeGreaterThan(1)
        expect(Math.abs(peakIndex(out) - want), `ratio ${RATIOS[i]}`).toBeLessThan(3)
      }
    })
  }

  // The firmware's clock rules, with clock pulses of our own on IN1: the
  // first edge alone sets no time; the time follows the clock until four
  // periods pass with no edge; a period of 5 s or more is not a clock; and
  // the time stops at 5 s when a ratio of a slow clock asks for more.
  it('follows the firmware clock rules: first edge, a clock that stops, a slow clock', async () => {
    // Echo time, in seconds, of a click at sample `at` after the pulses.
    async function echoAfter(edges, at, knob) {
      const engine = await delay({ time: knob })
      const seconds = at + 5.2
      const in1 = silence(seconds)
      for (const e of edges) in1.fill(5, Math.round(e * SR), Math.round(e * SR) + 480)
      const out = play(engine, pulse(seconds, { at: Math.round(at * SR) }), { in1 })
      // The first echo. (A later time change can read the click again.)
      const first = out.findIndex((v, i) => i > at * SR + 1 && Math.abs(v) > 1)
      expect(first).toBeGreaterThan(0)
      return (first - at * SR) / SR
    }
    const k1 = knobForRatio(5) // ratio 1
    // One edge at 1.3 s: no period yet, so the knob's own time.
    expect(Math.abs((await echoAfter([1.3], 1.5, k1)) - timeSec(k1))).toBeLessThan(1e-3)
    // Edges 0.4 s apart: the time is 0.4 s while the last edge is younger
    // than 1.6 s ...
    expect(Math.abs((await echoAfter([0.2, 0.6, 1.0], 2.0, k1)) - 0.4)).toBeLessThan(1e-3)
    // ... and the knob's again once it is older.
    expect(Math.abs((await echoAfter([0.2, 0.6, 1.0], 2.8, k1)) - timeSec(k1))).toBeLessThan(1e-3)
    // Edges 3 s apart at ratio 2 ask for 6 s: the time stops at 5 s. (The
    // clock also lapses 5 s after its last edge, so it goes on.)
    expect(Math.abs((await echoAfter([0.1, 3.1, 6.1], 3.3, knobForRatio(7))) - 5)).toBeLessThan(1e-3)
    // Edges 5.5 s apart are not a clock.
    expect(Math.abs((await echoAfter([0.1, 5.6], 5.8, k1)) - timeSec(k1))).toBeLessThan(1e-3)
  })

  it('shares the colour between the button and the Repeat setting', async () => {
    const engine = await delay()
    engine.process()
    press(engine)
    expect(engine.settings()).toEqual([DIRTY])
    press(engine)
    expect(engine.settings()).toEqual([CLEAN])
    engine.setSetting(MODE_SETTING, DIRTY)
    press(engine)
    expect(engine.settings()).toEqual([CLEAN])
  })

  // Dirty repeats lose their highs: the second echo of an 8 kHz burst keeps
  // almost all its level Clean (the read is a whole number of samples at
  // 50 ms) and loses most of it Dirty.
  it('darkens the Dirty repeats and not the Clean ones', async () => {
    const loss = {}
    for (const mode of [CLEAN, DIRTY]) {
      const t = 0.05
      const n = Math.round(t * SR)
      const engine = await delay({ time: knobForTime(t), feedback: 0.8, mode })
      const out = play(engine, sineWave(8000, 3 * t, { volts: 0.1, to: 0.04 }))
      const win = (k) => out.subarray(k * n + 480, k * n + 1440)
      expect(peak(win(1))).toBeGreaterThan(0.08)
      loss[mode] = Math.sqrt(powerAt(win(2), 8000, SR) / powerAt(win(1), 8000, SR)) / feedbackOf(0.8)
    }
    expect(loss[CLEAN]).toBeGreaterThan(0.95)
    expect(loss[DIRTY]).toBeLessThan(0.5)
  })

  it('blinks the LED once per delay time', async () => {
    const engine = await delay({ time: 0.5 })
    const out = play(engine, silence(4.5))
    const blinks = risingEdges(out.lights, 0.5).length
    // 4.5 s / 223.6 ms = 20.1 blinks.
    expect(blinks).toBeGreaterThanOrEqual(19)
    expect(blinks).toBeLessThanOrEqual(21)
  })

  // A NaN control goes back to its default: the time to the middle of the
  // knob (223.6 ms, not the 10 ms of 0), the feedback to 0.4 (a gain of 0.44).
  it('puts a NaN time or feedback back to its default', async () => {
    const engine = await delay({ time: 0, feedback: 0 })
    engine.setControl(TIME, NaN)
    engine.setControl(FEEDBACK, NaN)
    const n = Math.round(timeSec(0.5) * SR)
    const out = play(engine, pulse(2.5 * timeSec(0.5), { volts: 0.25, width: 8 }))
    expect(Math.abs(peakIndex(out) - n)).toBeLessThan(3)
    const g = peak(out.subarray(2 * n - 50, 2 * n + 50)) / peak(out.subarray(n - 50, n + 50))
    expect(Math.abs(g - feedbackOf(0.4))).toBeLessThan(0.03)
  })

  // A NaN on IN1 or IN2 is no edge and no gate; a NaN on the audio jack is
  // silence, in Dirty (with its low-pass) and during a hold too.
  it('plays on after a NaN on each input, in each colour and during a hold', async () => {
    for (const mode of [CLEAN, DIRTY]) {
      for (const [jack, holding] of [
        [IN1, false],
        [IN2, false],
        [CV, false],
        [CV, true],
      ]) {
        const label = `mode ${mode} jack ${jack} hold ${holding}`
        const engine = await delay({ time: 0.3, feedback: 0.6, mix: 0.5, mode })
        const cv = sineWave(440, 2, { volts: 4 })
        const in1 = silence(2)
        const in2 = silence(2)
        if (holding) in2.fill(5, 0, SR)
        ;({ [IN1]: in1, [IN2]: in2, [CV]: cv })[jack].fill(NaN, Math.round(0.5 * SR), Math.round(0.6 * SR))
        const out = play(engine, cv, { in1, in2 })
        expect(out.every(Number.isFinite), label).toBe(true)
        const tail = out.subarray(Math.round(1.5 * SR))
        expect(span(tail), label).toBeGreaterThan(1)
        expect(shareAbove(tail, 4.99), label).toBeLessThan(0.01)
      }
    }
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-glitch-delay'))('mod2-glitch-delay behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-glitch-delay')
  const [TIME, CHAOS, MIX, PALETTE] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const [PALETTE_SETTING, FEEDBACK_SETTING, DET_SETTING] = [0, 1, 2]
  const [SKIPS, REVERSE, STUTTER, ALL] = [0, 1, 2, 3]
  const saw = (level = 4) => ['audio', { wave: 0, pitch: 110, level, mode: 0 }]

  // The control laws, as the core's mappers state them. The delay time, which
  // is also the chunk length, runs from 20 ms to 4 s on an exponential curve.
  // The feedback setting's step is a tenth of the Rack slider, and the loop
  // gain is 0.98 times the slider. With the deterministic loop off, a chunk
  // glitches with a chance of 0.9 * chaos, and the palette's weights then
  // pick the kind (core table kGlitchPaletteWeights, rows: skip, reverse,
  // stutter, tape cut).
  const timeSec = (knob) => 0.02 * 200 ** knob
  const loopGain = (step) => (0.98 * step) / 10
  const WEIGHTS = {
    [SKIPS]: [0.7, 0, 0, 0.3],
    [REVERSE]: [0.15, 0.8, 0, 0.05],
    [STUTTER]: [0.05, 0, 0.7, 0.25],
    [ALL]: [0.3, 0.25, 0.25, 0.2],
  }

  // feedback is the Feedback setting's step: 0 to 10, each 10 %.
  async function glitch({
    time = 0.3,
    chaos = 0,
    mix = 1,
    palette = ALL,
    feedback = 0,
    det = 0,
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(TIME, time)
    engine.setControl(CHAOS, chaos)
    engine.setControl(MIX, mix)
    engine.setSetting(PALETTE_SETTING, palette)
    engine.setSetting(FEEDBACK_SETTING, feedback)
    engine.setSetting(DET_SETTING, det)
    return engine
  }

  // Play a signal of our own (volts) into the CV jack, past the bench
  // sources. `in1` and `in2` give IN1 and IN2 (an array, or one voltage for
  // the whole run); they are low otherwise. Returns the output, with the LED
  // after each block as `.lights`.
  function play(engine, xs, { in1 = 0, in2 = 0 } = {}) {
    const out = new Float32Array(xs.length)
    const lights = []
    const fillJack = (jack, v, i, n) => {
      const buf = engine.inputs[jack].buf
      if (typeof v === 'number') buf.fill(v)
      else {
        buf.fill(0)
        buf.set(v.subarray(i, i + n))
      }
    }
    for (let i = 0; i < xs.length; i += BLOCK) {
      const n = Math.min(BLOCK, xs.length - i)
      engine.inputs[CV].buf.fill(0)
      engine.inputs[CV].buf.set(xs.subarray(i, i + n))
      fillJack(IN1, in1, i, n)
      fillJack(IN2, in2, i, n)
      engine.wm.wm_process(n)
      out.set(engine.outputs[0].buf.subarray(0, n), i)
      lights.push(engine.lights()[0])
    }
    out.lights = lights
    return out
  }

  // Run the bench sources for `seconds`: the CV input, the output and the
  // LED after each block.
  function run(engine, seconds) {
    const blocks = Math.ceil((seconds * engine.transport.sampleRate) / BLOCK)
    const r = { input: new Float32Array(blocks * BLOCK), out: new Float32Array(blocks * BLOCK), lights: [] }
    for (let b = 0; b < blocks; b++) {
      r.out.set(engine.process()[0].buf, b * BLOCK)
      r.input.set(engine.inputs[CV].buf, b * BLOCK)
      r.lights.push(engine.lights()[0])
    }
    return r
  }

  // The blocks where the LED starts a flash. A glitch sets it to full and it
  // then falls to 0 in 50 ms, so it rises only when a new glitch starts.
  function flashBlocks(lights) {
    const at = []
    for (let b = 0; b < lights.length; b++) if (lights[b] > (b ? lights[b - 1] : 0) + 0.1) at.push(b)
    return at
  }

  // The taps one click made: the centroid of each run of samples above
  // `level` volts, in ms after sample `start`. A tap between two samples
  // splits the click over both, so the centroid is the fractional delay.
  function tapsAfter(out, start, sampleRate, level = 0.01) {
    const taps = []
    let i = start
    while (i < out.length) {
      if (out[i] > level) {
        let s = 0
        let w = 0
        while (i < out.length && out[i] > level) {
          s += (i - start) * out[i]
          w += out[i]
          i++
        }
        taps.push(((s / w) * 1000) / sampleRate)
      } else i++
    }
    return taps
  }

  // A rising ramp from -1.5 V to +1.5 V that starts again every second. The
  // output then shows where the read head is and how fast it moves: the
  // ramp's slope out of a plain read, minus the slope out of a reversed one.
  // Small, so the soft clip on the write stays out of the way.
  function ramp(sampleRate, seconds) {
    const xs = new Float32Array(Math.round(seconds * sampleRate))
    for (let i = 0; i < xs.length; i++) xs[i] = 3 * ((i / sampleRate) % 1) - 1.5
    return xs
  }

  // Share of 1 ms windows of the output whose slope, against the ramp's own
  // slope, falls near each read speed: 1, -1, 0.5, 2. A window with a jump in
  // it (a crossfade, a skip, the ramp starting again) counts for none.
  function readSpeeds(out, sampleRate) {
    const w = Math.round(sampleRate / 1000)
    const own = (3 / sampleRate) * w
    const near = { 1: 0, '-1': 0, 0.5: 0, 2: 0 }
    let total = 0
    for (let i = 0; i + w < out.length; i += w) {
      let jump = false
      for (let k = i + 1; k <= i + w; k++) if (Math.abs(out[k] - out[k - 1]) > 0.02) jump = true
      total++
      if (jump) continue
      const r = (out[i + w] - out[i]) / own
      for (const v of [1, -1, 0.5, 2]) if (Math.abs(r - v) < 0.15 * Math.abs(v)) near[v]++
    }
    for (const v in near) near[v] /= total
    return near
  }

  it('starts with the audio source on the CV jack, IN1 and IN2 off, at All, 40 % feedback and the loop on', async () => {
    expect(desc.inputs.map(initialSourceKind)).toEqual(['off', 'off', 'audio'])
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([ALL, 4, 1])
    // A fresh page plays the bench audio (its default: a plucked 110 Hz saw)
    // through 166 ms chunks with some glitches: the output moves and is not
    // the input.
    engine.setSource(CV, 'audio', { wave: 0, pitch: 110, level: 5, mode: 1 })
    const r = run(engine, 3)
    expect(span(r.input)).toBeGreaterThan(5)
    expect(span(r.out)).toBeGreaterThan(2)
    expect(worstDiff(r.out, r.input)).toBeGreaterThan(1)
  })

  // At chaos 0 it is a plain delay. The core reads the line before it writes
  // the new sample, so the tap is the whole delay time, not one sample short.
  for (const sampleRate of [SR, 44100]) {
    it(`puts a click out at 0.02 * 200 ** knob s with chaos 0, at ${sampleRate} Hz`, async () => {
      for (const knob of [0, 0.2, 0.4, 0.6, 0.8]) {
        const engine = await glitch({ time: knob, sampleRate })
        const xs = new Float32Array(Math.round((timeSec(knob) + 0.05) * sampleRate))
        xs[0] = 0.5
        const taps = tapsAfter(play(engine, xs), 0, sampleRate)
        expect(taps.length, `knob ${knob}`).toBe(1)
        expect(Math.abs(taps[0] - timeSec(knob) * 1000), `knob ${knob}`).toBeLessThan(0.01)
      }
    })
  }

  it('holds the whole 4 s in its buffer at 192 kHz', async () => {
    const sampleRate = 192000
    const engine = await glitch({ time: 1, sampleRate })
    const xs = new Float32Array(Math.round(4.05 * sampleRate))
    xs[0] = 0.5
    const taps = tapsAfter(play(engine, xs), 0, sampleRate)
    expect(taps.length).toBe(1)
    expect(Math.abs(taps[0] - 4000)).toBeLessThan(0.01)
  })

  for (const sampleRate of [SR, 44100]) {
    it(`repeats a click with each repeat 0.98 * step / 10 times the last, at ${sampleRate} Hz`, async () => {
      // 20 ms is a whole number of samples at both rates, so each repeat
      // lands on one sample plus the spread of the loop's low-pass; the sum
      // of 9 samples holds it. The soft clip on the write takes 0.3 % off a
      // 0.5 V click.
      const d = Math.round(0.02 * sampleRate)
      const tap = (out, c) => out.subarray(c - 4, c + 5).reduce((a, v) => a + v, 0)
      for (const step of [2, 5, 8, 10]) {
        const engine = await glitch({ time: 0, feedback: step, sampleRate })
        const xs = new Float32Array(4 * d + 10)
        xs[0] = 0.5
        const out = play(engine, xs)
        const [e1, e2, e3] = [tap(out, d), tap(out, 2 * d), tap(out, 3 * d)]
        expect(e1, `step ${step}`).toBeGreaterThan(0.49)
        expect(Math.abs(e2 / e1 - loopGain(step)), `step ${step}`).toBeLessThan(0.02 * loopGain(step))
        // The int16 line truncates each sample: a small third repeat is up
        // to 0.005 off.
        expect(Math.abs(e3 / e2 - loopGain(step)), `step ${step}`).toBeLessThan(0.02 * loopGain(step) + 0.005)
      }
    })
  }

  // The loop low-pass keeps the hardware's response at every rate. On the
  // hardware (36,621 Hz) its pole sits near 26.8 kHz, so a 10 kHz repeat
  // loses 0.2 dB at 48 kHz and 44.1 kHz. Before the fix the same code made
  // a 6 kHz low-pass at these rates: 1.3 to 1.8 dB lost on each repeat.
  for (const sampleRate of [SR, 44100]) {
    it(`keeps 10 kHz in the repeats, at ${sampleRate} Hz`, async () => {
      const d = Math.round(0.02 * sampleRate)
      const rms = (xs) => Math.sqrt(xs.reduce((a, v) => a + v * v, 0) / xs.length)
      const engine = await glitch({ time: 0, feedback: 10, sampleRate })
      const xs = new Float32Array(4 * d)
      for (let i = 0; i < d / 2; i++) xs[i] = 0.5 * Math.sin((2 * Math.PI * 10000 * i) / sampleRate)
      const out = play(engine, xs)
      const e1 = rms(out.subarray(d + 20, d + d / 2 - 20))
      const e2 = rms(out.subarray(2 * d + 20, 2 * d + d / 2 - 20))
      expect(e1).toBeGreaterThan(0.3)
      const lossDb = 20 * Math.log10(e2 / e1 / loopGain(10))
      expect(lossDb).toBeGreaterThan(-0.5)
      expect(lossDb).toBeLessThan(0.05)
    })
  }

  it('stays bounded and keeps moving for 10 s at 100 % feedback and full chaos', async () => {
    for (const palette of [SKIPS, REVERSE, STUTTER, ALL]) {
      const engine = await glitch({ chaos: 1, feedback: 10, palette })
      engine.setSource(CV, ...saw(4))
      const r = run(engine, 10)
      const last = r.out.subarray(r.out.length - SR)
      expect(span(r.input.subarray(r.input.length - SR))).toBeGreaterThan(7.9)
      expect(last.every(Number.isFinite), `palette ${palette}`).toBe(true)
      // The soft clip on the write holds the loop under full scale: with a
      // 0.8 input and a loop gain of 0.98, softSat settles near 0.965, 4.83 V.
      expect(Math.max(...last.map(Math.abs)), `palette ${palette}`).toBeLessThan(4.9)
      expect(span(last), `palette ${palette}`).toBeGreaterThan(4)
    }
  })

  it('is a plain delay at chaos 0: the LED never flashes, in each palette', async () => {
    for (const palette of [SKIPS, REVERSE, STUTTER, ALL]) {
      for (const det of [0, 1]) {
        const engine = await glitch({ chaos: 0, palette, det })
        const out = play(engine, ramp(SR, 10))
        expect(
          out.lights.every((l) => l === 0),
          `palette ${palette} det ${det}`,
        ).toBe(true)
        const speeds = readSpeeds(out.subarray(SR), SR)
        expect(speeds[1], `palette ${palette} det ${det}`).toBeGreaterThan(0.95)
      }
    }
  })

  // 60 s of 98 ms chunks is 612 chunks. A share near 0.45 then has a
  // standard deviation of 0.02, so 0.08 is four of them.
  it('glitches a share of 0.9 * chaos of the chunks with the deterministic loop off', async () => {
    const chunks = 60 / timeSec(0.3)
    for (const chaos of [0.25, 0.5, 1]) {
      const engine = await glitch({ chaos })
      const out = play(engine, new Float32Array(60 * SR))
      const share = flashBlocks(out.lights).length / chunks
      expect(Math.abs(share - 0.9 * chaos), `chaos ${chaos}`).toBeLessThan(0.08)
    }
  })

  // The chunk is the delay time in seconds, counted in samples: each chunk
  // lasts the same at any rate. A phase summed from dt in float drifted by up
  // to 0.5 % (6.8 ms on a 4 s chunk at 48 kHz, 19 ms at 192 kHz).
  for (const [sampleRate, knob] of [
    [SR, 1],
    [192000, 1],
    [SR, 0.3],
    [44100, 0.3],
  ]) {
    it(`makes each chunk ${Math.round(timeSec(knob) * 1000)} ms long at ${sampleRate} Hz (IN2 high: every boundary glitches)`, async () => {
      const engine = await glitch({ time: knob, sampleRate })
      const seconds = 4.5 * timeSec(knob)
      const out = play(engine, new Float32Array(Math.round(seconds * sampleRate)), { in2: 5 })
      const at = flashBlocks(out.lights)
      expect(at.length).toBe(4)
      const blockMs = (BLOCK / sampleRate) * 1000
      for (let k = 1; k < at.length; k++) {
        // The LED shows a flash at the end of the block it starts in: one
        // block of jitter each.
        expect(Math.abs((at[k] - at[k - 1]) * blockMs - timeSec(knob) * 1000)).toBeLessThan(blockMs + 0.01)
      }
      // The first boundary is one chunk after the start.
      expect(Math.abs((at[0] + 1) * blockMs - timeSec(knob) * 1000)).toBeLessThan(blockMs + 0.01)
      expect(Math.abs(((at[3] - at[0]) * blockMs) / 3 - timeSec(knob) * 1000)).toBeLessThan(blockMs / 2)
    })
  }

  it('makes every chunk boundary a glitch while IN2 is high, and none at chaos 0 while it is low', async () => {
    const engine = await glitch({ time: 0.3 })
    const half = 20 * SR
    const in2 = new Float32Array(2 * half)
    in2.fill(5, 0, half)
    const out = play(engine, new Float32Array(2 * half), { in2 })
    const at = flashBlocks(out.lights)
    const halfBlock = half / BLOCK
    const chunks = 20 / timeSec(0.3)
    expect(Math.abs(at.filter((b) => b < halfBlock).length - chunks)).toBeLessThan(1.5)
    expect(at.filter((b) => b >= halfBlock).length).toBe(0)
  })

  it('repeats its glitch pattern every 16 chunks with the deterministic loop on, and not with it off', async () => {
    const L = timeSec(0.3)
    for (const det of [1, 0]) {
      const engine = await glitch({ chaos: 0.6, det })
      const out = play(engine, new Float32Array(Math.round(64 * L * SR + BLOCK)))
      const blockSec = BLOCK / SR
      // Chunk number of each flash: the k-th boundary is at k chunks.
      const chunksHit = flashBlocks(out.lights).map((b) => Math.round(((b + 1) * blockSec) / L))
      const loops = [0, 1, 2, 3].map((n) =>
        chunksHit.filter((c) => c > n * 16 && c <= (n + 1) * 16).map((c) => c - n * 16),
      )
      expect(loops[0].length, `det ${det}`).toBeGreaterThan(3)
      const same = loops.every((l) => JSON.stringify(l) === JSON.stringify(loops[0]))
      expect(same, `det ${det}`).toBe(det === 1)
    }
  })

  // wm_reset() reseeds the glitch generator, so a test can count on one
  // fixed glitch sequence.
  it('gives the same output after a reset, and on a second load', async () => {
    const xs = ramp(SR, 3)
    const engine = await glitch({ chaos: 1, feedback: 5 })
    const a = play(engine, xs)
    engine.wm.wm_reset()
    engine.setSetting(DET_SETTING, 0)
    engine.setSetting(FEEDBACK_SETTING, 5)
    const b = play(engine, xs)
    const c = play(await glitch({ chaos: 1, feedback: 5 }), xs)
    expect(span(a)).toBeGreaterThan(2)
    expect(flashBlocks(a.lights).length).toBeGreaterThan(10)
    expect(worstDiff(a, c)).toBe(0)
    expect(worstDiff(a, b)).toBe(0)
  })

  // Each palette's weights times 0.9 give the share of chunks of each kind.
  // A reversed chunk reads the ramp backwards (speed -1), a tape cut at half
  // or double speed, and the rest at speed 1. Crossfades and jumps take a few
  // % of the windows, so the bounds are wide; 306 chunks give a standard
  // deviation of at most 0.03.
  it('plays each glitch kind in the share its palette weights give', async () => {
    for (const palette of [SKIPS, REVERSE, STUTTER, ALL]) {
      const engine = await glitch({ chaos: 1, palette })
      const speeds = readSpeeds(play(engine, ramp(SR, 30)).subarray(SR), SR)
      const [, rev, , tape] = WEIGHTS[palette].map((w) => 0.9 * w)
      expect(Math.abs(speeds[-1] - rev), `palette ${palette} reverse`).toBeLessThan(0.1)
      expect(Math.abs(speeds[0.5] - tape / 2), `palette ${palette} half speed`).toBeLessThan(0.06)
      expect(Math.abs(speeds[2] - tape / 2), `palette ${palette} double speed`).toBeLessThan(0.06)
      expect(speeds[1] + speeds[-1] + speeds[0.5] + speeds[2], `palette ${palette}`).toBeGreaterThan(0.8)
    }
  })

  // A stutter chunk after a stutter chunk plays the same audio again: the
  // output equals itself one chunk earlier. With the ramp, any other chunk
  // differs from the one before by 3 V/s times the chunk, 0.29 V. A chunk
  // repeats when it and the one before are both stutters: (0.9 * 0.7)^2 of
  // the chunks in the Stutter palette, (0.9 * 0.25)^2 in All.
  it('repeats a chunk in place on consecutive stutters', async () => {
    const L = Math.round(timeSec(0.3) * SR)
    for (const [palette, want] of [
      [STUTTER, (0.9 * 0.7) ** 2],
      [ALL, (0.9 * 0.25) ** 2],
      [SKIPS, 0],
    ]) {
      const engine = await glitch({ chaos: 1, palette })
      const out = play(engine, ramp(SR, 30))
      let same = 0
      let total = 0
      for (let i = SR; i < out.length; i++) {
        total++
        if (Math.abs(out[i] - out[i - L]) < 0.01 && Math.abs(out[i] - out[i - 1]) < 0.02) same++
      }
      expect(Math.abs(same / total - want), `palette ${palette}`).toBeLessThan(0.1)
    }
  })

  it('takes the chunk length from a 120 BPM clock on IN1, and goes back to the knob when it stops', async () => {
    // Knob 0.5 picks a ratio of 2/3 of the 0.5 s period: 333 ms chunks. The
    // knob alone gives 283 ms. IN2 high makes every boundary flash.
    const engine = await glitch({ time: 0.5 })
    engine.setSource(IN2, 'voltage', { volts: 5 })
    engine.setSource(IN1, 'clock')
    const blockMs = (BLOCK / SR) * 1000
    const intervals = (lights) => {
      const at = flashBlocks(lights)
      return at.slice(1).map((b, k) => (b - at[k]) * blockMs)
    }
    // The first period is known at the second edge, 1 s in.
    run(engine, 1.5)
    const clocked = intervals(run(engine, 4).lights)
    expect(clocked.length).toBeGreaterThan(9)
    for (const ms of clocked) expect(Math.abs(ms - 333.33)).toBeLessThan(blockMs + 0.01)
    // Clock off: four periods (2 s) later the knob's 283 ms is back.
    engine.setSource(IN1, 'off')
    run(engine, 2.5)
    const free = intervals(run(engine, 3).lights)
    for (const ms of free) expect(Math.abs(ms - timeSec(0.5) * 1000)).toBeLessThan(blockMs + 0.01)
    // Other ratios of the same clock: 1/4 at knob 0 and 2 at knob 1.
    for (const [knob, ms] of [
      [0, 125],
      [1, 1000],
    ]) {
      const e = await glitch({ time: knob })
      e.setSource(IN2, 'voltage', { volts: 5 })
      e.setSource(IN1, 'clock')
      run(e, 1.5)
      const got = intervals(run(e, 5).lights)
      expect(got.length).toBeGreaterThan(2)
      for (const g of got) expect(Math.abs(g - ms), `knob ${knob}`).toBeLessThan(blockMs + 0.01)
    }
  })

  it('steps the palette setting with the button', async () => {
    const { engine } = await load(desc)
    const press = () => {
      engine.setControl(PALETTE, 1)
      engine.process()
      engine.setControl(PALETTE, 0)
      engine.process()
    }
    expect(engine.settings()[PALETTE_SETTING]).toBe(ALL)
    // The button's trigger starts uninitialized: run a block first, as a
    // page does before a reader can press anything.
    engine.process()
    press()
    expect(engine.settings()[PALETTE_SETTING]).toBe(SKIPS)
    press()
    expect(engine.settings()[PALETTE_SETTING]).toBe(REVERSE)
    engine.setSetting(PALETTE_SETTING, STUTTER)
    press()
    expect(engine.settings()[PALETTE_SETTING]).toBe(ALL)
  })

  it('passes the input at mix 0 and half the echo at mix 0.5', async () => {
    const engine = await glitch({ chaos: 1, mix: 0 })
    engine.setSource(CV, ...saw(4))
    const r = run(engine, 2)
    expect(span(r.input)).toBeGreaterThan(7.9)
    expect(worstDiff(r.out, r.input)).toBeLessThan(1e-5)
    const half = await glitch({ time: 0, mix: 0.5 })
    const xs = new Float32Array(Math.round(0.03 * SR))
    xs[0] = 0.5
    const out = play(half, xs)
    expect(Math.abs(out[0] - 0.25)).toBeLessThan(1e-4)
    expect(Math.abs(out[960] - 0.25)).toBeLessThan(1e-3)
  })

  it('ends at exactly 0 V after the input stops', async () => {
    for (const chaos of [0, 0.4, 1]) {
      const engine = await glitch({ chaos, feedback: 4 })
      engine.setSource(CV, ...saw(4))
      run(engine, 1)
      engine.setSource(CV, 'off')
      run(engine, 10)
      const tail = run(engine, 1).out
      expect(
        tail.every((v) => v === 0),
        `chaos ${chaos}`,
      ).toBe(true)
    }
  })

  it('plays on after a NaN on IN1 or IN2, in each palette', async () => {
    for (const jack of [IN1, IN2]) {
      for (const palette of [SKIPS, REVERSE, STUTTER, ALL]) {
        const engine = await glitch({ chaos: 0.6, palette, feedback: 5 })
        engine.setSource(CV, ...saw(4))
        engine.setSource(IN1, 'clock')
        run(engine, 1.5)
        engine.setSource(jack, 'voltage', { volts: NaN })
        const bad = run(engine, 0.5)
        expect(bad.out.every(Number.isFinite), `jack ${jack} palette ${palette}`).toBe(true)
        engine.setSource(jack, jack === IN1 ? 'clock' : 'off')
        run(engine, 1)
        const r = run(engine, 1)
        expect(span(r.out), `jack ${jack} palette ${palette}`).toBeGreaterThan(2)
        expect(shareAbove(r.out, 4.99), `jack ${jack} palette ${palette}`).toBeLessThan(0.01)
      }
    }
  })

  it('puts a NaN control back to its default: 0.4 on the time knob is a 166 ms delay', async () => {
    const engine = await glitch({ time: 0 })
    engine.setControl(TIME, NaN)
    const xs = new Float32Array(Math.round(0.25 * SR))
    xs[0] = 0.5
    const taps = tapsAfter(play(engine, xs), 0, SR)
    expect(taps.length).toBe(1)
    expect(Math.abs(taps[0] - timeSec(0.4) * 1000)).toBeLessThan(0.01)
  })

  // The core also snaps its smoothers to their targets, so that none of them
  // sits in the subnormal range after a control goes to 0. With steady
  // controls that changes no output sample, so no test here can see it; the
  // host measurement found the feedback, mix and chaos smoothers at 2e-43
  // after 60 s of silence before the fix, and at 0 after. A stutter repeat
  // now moves its anchor by the whole samples since the last boundary, not
  // by the fractional chunk length: with the chunk counted in samples the two
  // differ by less than one sample, so no test here can see that either.
  // The core's NaN guards on its controls are also out of reach: the glue
  // puts a NaN control back to its default before the core sees it.
})

describe.runIf(modules.some((m) => m.slug === 'mod2-granular'))('mod2-granular behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-granular')
  const [SIZE, TEXTURE, MIX, MODE] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const [MODE_SETTING, PITCH_SETTING] = [0, 1]
  const [SMOOTH, PERC, REVERSE] = [0, 1, 2]
  const PITCHES = [-12, -7, 0, 7, 12]

  // The laws, as the core's comments state them. A grain lasts
  // 0.010 * 25 ** knob seconds, floor(seconds * rate) samples. At zero
  // texture there is no spray and no jitter: a grain starts one grain length
  // plus a 4-sample guard behind the write head, and at unity pitch it keeps
  // that distance, so it plays the input that much later. Grains arrive at
  // random, 0.4 + 7.6 * texture ** 2 of them per grain length, so at zero
  // texture a Poisson process keeps a grain sounding 1 - exp(-0.4) of the
  // time.
  const sizeSec = (knob) => 0.01 * 25 ** knob
  const lifeOf = (knob, sampleRate) => Math.floor(sizeSec(knob) * sampleRate)
  const grainsPerLength = (texture) => 0.4 + 7.6 * texture ** 2

  async function granular({ size = 1, texture = 0, mix = 1, mode = SMOOTH, pitch = 2, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(SIZE, size)
    engine.setControl(TEXTURE, texture)
    engine.setControl(MIX, mix)
    engine.setSetting(MODE_SETTING, mode)
    engine.setSetting(PITCH_SETTING, pitch)
    return engine
  }

  // Play signals of our own (volts) into the jacks, past the bench sources:
  // `cv` on the CV jack, and `freeze` or `trig` on IN2 or IN1 if given.
  // Returns the output and the LED after each block.
  function play(engine, cv, { freeze = null, trig = null } = {}) {
    const out = new Float32Array(cv.length)
    const lights = []
    for (let i = 0; i < cv.length; i += BLOCK) {
      const n = Math.min(BLOCK, cv.length - i)
      for (const [jack, xs] of [
        [CV, cv],
        [IN2, freeze],
        [IN1, trig],
      ]) {
        engine.inputs[jack].buf.fill(0)
        if (xs) engine.inputs[jack].buf.set(xs.subarray(i, i + n))
      }
      engine.wm.wm_process(n)
      out.set(engine.outputs[0].buf.subarray(0, n), i)
      lights.push(engine.lights()[0])
    }
    out.lights = lights
    return out
  }

  const seconds = (s, sampleRate = SR) => Math.round(s * sampleRate)
  const sineWave = (hz, s, sampleRate = SR, volts = 2.5) =>
    Float32Array.from(
      { length: seconds(s, sampleRate) },
      (_, i) => volts * Math.sin((2 * Math.PI * hz * i) / sampleRate),
    )
  const steady = (volts, s, sampleRate = SR) => new Float32Array(seconds(s, sampleRate)).fill(volts)
  const concat = (...parts) => {
    const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0))
    let at = 0
    for (const p of parts) {
      out.set(p, at)
      at += p.length
    }
    return out
  }
  // Seeded noise, +/- `volts`: the bench noise source uses Math.random.
  function seededNoise(s, volts = 2.5, sampleRate = SR) {
    const r = xorshift32(GLUE_SEED)
    return Float32Array.from({ length: seconds(s, sampleRate) }, () => volts * ((r() >>> 8) / 2 ** 23 - 1))
  }
  const rms = (xs) => Math.sqrt(xs.reduce((a, v) => a + v * v, 0) / xs.length)

  // Runs of samples that are not 0 V, as [start, end) pairs. Runs less
  // than `merge` samples apart count as one.
  function nonzeroRuns(xs, merge = 0) {
    const runs = []
    let start = -1
    for (let i = 0; i <= xs.length; i++) {
      const on = i < xs.length && xs[i] !== 0
      if (on && start < 0) start = i
      if (!on && start >= 0) {
        const last = runs[runs.length - 1]
        if (last && start - last[1] < merge) last[1] = i
        else runs.push([start, i])
        start = -1
      }
    }
    return runs
  }

  // Grains that sound alone: runs at least `gap` samples after the run
  // before, and as long as one grain (its first sample has a window of 0,
  // so a grain of `life` samples makes a run of life - 1). The mix rounds
  // a wet value below 2e-9 of the dry input to 0 V, which can break the
  // faint tail of a Perc grain, so runs 100 samples apart merge.
  function loneGrains(xs, life, gap) {
    const runs = nonzeroRuns(xs, 100)
    return runs.filter(([s, e], k) => k > 0 && s - runs[k - 1][1] >= gap && Math.abs(e - s - (life - 1)) <= 2)
  }

  const hann = (xs) => xs.map((v, i) => v * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (xs.length - 1))))
  const cents = (hz, ref) => 1200 * Math.log2(hz / ref)

  // The frequency of the strongest partial within 60 cents of `hz`: a
  // 1-cent grid, then a 0.05-cent grid around its best point.
  function peakHz(xs, hz, sampleRate) {
    const w = hann(xs)
    let best = 0
    let bestP = -1
    for (const [from, to, step] of [
      [-60, 60, 1],
      [-1, 1, 0.05],
    ]) {
      const center = best
      for (let c = center + from; c <= center + to + 1e-9; c += step) {
        const p = powerAt(w, hz * 2 ** (c / 1200), sampleRate)
        if (p > bestP) {
          bestP = p
          best = c
        }
      }
    }
    return hz * 2 ** (best / 1200)
  }

  // Power of a signal within 60 cents of `hz`, on a 2-cent grid, and the
  // share of it more than 15 cents from `hz`.
  function band(xs, hz, sampleRate) {
    const w = hann(xs)
    let total = 0
    let off = 0
    for (let c = -60; c <= 60; c += 2) {
      const p = powerAt(w, hz * 2 ** (c / 1200), sampleRate)
      total += p
      if (Math.abs(c) > 15) off += p
    }
    return { power: total, offShare: off / total }
  }

  // Clicks of `volts` every `period` seconds: returns the clicks and their
  // sample indices.
  function clicks(s, period, sampleRate, volts = 2.5) {
    const xs = new Float32Array(seconds(s, sampleRate))
    const at = []
    for (let i = seconds(period, sampleRate); i < xs.length; i += seconds(period, sampleRate)) {
      xs[i] = volts
      at.push(i)
    }
    return { xs, at }
  }

  // The delays of every echo of a click train: for each output sample that
  // is not 0 V, the samples since the click before it.
  function echoDelays(engine, sampleRate, s = 30, period = 0.3) {
    const { xs, at } = clicks(s, period, sampleRate)
    const out = play(engine, xs)
    const delays = []
    let k = -1
    for (let i = 0; i < out.length; i++) {
      while (k + 1 < at.length && at[k + 1] <= i) k++
      if (out[i] !== 0 && k >= 0) delays.push(i - at[k])
    }
    return delays
  }

  it('starts with the audio source on the CV jack, IN1 and IN2 off, Smooth and 0 semitones', async () => {
    expect(initialSourceKind(desc.inputs[CV])).toBe('audio')
    expect(initialSourceKind(desc.inputs[IN1])).toBe('off')
    expect(initialSourceKind(desc.inputs[IN2])).toBe('off')
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([SMOOTH, 2])
    // A fresh page plays: the audio source alone makes grains.
    engine.setSource(CV, initialSourceKind(desc.inputs[CV]))
    const out = render(engine, 2)
    expect(out.every(Number.isFinite)).toBe(true)
    expect(span(out.subarray(seconds(1)))).toBeGreaterThan(2)
  })

  // At zero texture a grain plays each click once, one grain length plus
  // the guard later. That ties the grain length to the size knob in
  // seconds at every rate.
  for (const sampleRate of [SR, 44100, 96000]) {
    it(`plays the input one grain length (0.010 * 25 ** knob s) late at zero texture, at ${sampleRate} Hz`, async () => {
      for (const knob of [0.5, 1]) {
        const delays = echoDelays(await granular({ size: knob, sampleRate }), sampleRate)
        // About a third of the 99 clicks fall inside a grain.
        expect(delays.length, `knob ${knob}`).toBeGreaterThan(10)
        const want = lifeOf(knob, sampleRate) + 4
        for (const d of delays) expect(Math.abs(d - want), `knob ${knob}`).toBeLessThanOrEqual(2)
      }
    })
  }

  it('puts a NaN size back to its default (31 ms), not to 10 ms', async () => {
    const engine = await granular({ size: 1 })
    engine.wm.wm_set_control(SIZE, NaN)
    const delays = echoDelays(engine, SR)
    expect(delays.length).toBeGreaterThan(10)
    const want = lifeOf(0.35, SR) + 4
    for (const d of delays) expect(Math.abs(d - want)).toBeLessThanOrEqual(2)
  })

  // A steady input shows the window itself: 0.25 V of DC, scaled by the
  // window. Smooth is a Hann window, 0 at both ends; Perc is the same window
  // times exp(-4 t / length), which peaks at 0.20 a third of the way in.
  it('shapes a lone grain with a Hann window, and a Perc grain with a Hann window times exp(-4 t)', async () => {
    for (const [mode, knob] of [
      [SMOOTH, 1],
      [SMOOTH, 0],
      [PERC, 1],
    ]) {
      const life = lifeOf(knob, SR)
      const out = play(await granular({ size: knob, mode }), steady(0.25, 30))
      const lone = loneGrains(out, life, seconds(0.05))
      expect(lone.length, `mode ${mode} knob ${knob}`).toBeGreaterThan(3)
      for (const [s, e] of lone) {
        let worst = 0
        let peak = 0
        let peakAt = 0
        for (let i = s; i < e; i++) {
          const t = (i - s + 1) / life
          const want = 0.25 * (0.5 - 0.5 * Math.cos(2 * Math.PI * t)) * (mode === PERC ? Math.exp(-4 * t) : 1)
          worst = Math.max(worst, Math.abs(out[i] - want))
          if (out[i] > peak) {
            peak = out[i]
            peakAt = t
          }
        }
        // softSat bends 0.05 of full scale by 0.07 %.
        expect(worst, `mode ${mode} knob ${knob}`).toBeLessThan(0.0025)
        expect(out[e - 1], `mode ${mode} knob ${knob}`).toBeLessThan(0.005)
        if (mode === PERC) {
          expect(peak / 0.25).toBeCloseTo(0.198, 2)
          expect(peakAt).toBeGreaterThan(0.29)
          expect(peakAt).toBeLessThan(0.35)
        } else {
          expect(peak).toBeGreaterThan(0.249)
        }
      }
    }
  })

  // A rising ramp, 0.25 V/s (small, so softSat stays straight): a forward
  // grain reads it rising, a reverse grain reads it falling. Divide by the
  // Hann window and compare the level a quarter and three quarters of the
  // way in: 0.25 V/s over 125 ms is 0.031 V.
  it('reads the buffer backwards in Reverse', async () => {
    const life = lifeOf(1, SR)
    const ramp = Float32Array.from({ length: seconds(20) }, (_, i) => -0.5 + ((i / SR) % 4) / 4)
    for (const [mode, sign] of [
      [SMOOTH, 1],
      [REVERSE, -1],
    ]) {
      const out = play(await granular({ size: 1, mode }), ramp)
      const lone = loneGrains(out, life, seconds(0.05))
      expect(lone.length, `mode ${mode}`).toBeGreaterThan(2)
      const rises = lone.map(([s]) => {
        const at = (t) => out[s - 1 + Math.round(t * life)] / (0.5 - 0.5 * Math.cos(2 * Math.PI * t))
        return at(0.75) - at(0.25)
      })
      rises.sort((a, b) => a - b)
      const median = rises[Math.floor(rises.length / 2)]
      expect(sign * median, `mode ${mode}`).toBeGreaterThan(0.025)
      expect(sign * median, `mode ${mode}`).toBeLessThan(0.037)
    }
  })

  // A frozen 2 kHz sine, read at zero texture (no jitter): every grain
  // plays at 2 kHz * 2 ** (semitones / 12). The read head holds an integer
  // index and a fraction. One float index rounded its step to 1/64 of a
  // sample above index 131,072 (1/16 above 524,288 at 192 kHz), and the
  // fifth down played 11.5 cents sharp at 48 kHz and 44.1 kHz and 51 cents
  // sharp at 192 kHz. Four seconds of recording put the write head above
  // those indices.
  for (const [sampleRate, pitches] of [
    [SR, [0, 1, 2, 3, 4]],
    [44100, [1, 3]],
    [192000, [1, 3]],
  ]) {
    it(`plays each grain pitch within 4 cents of its law, at ${sampleRate} Hz`, async () => {
      const f0 = 2000
      for (const step of pitches) {
        const engine = await granular({ size: 1, pitch: step, sampleRate })
        const cv = concat(sineWave(f0, 4, sampleRate), new Float32Array(seconds(2.5, sampleRate)))
        const freeze = concat(new Float32Array(seconds(4, sampleRate)), steady(5, 2.5, sampleRate))
        const out = play(engine, cv, { freeze }).subarray(seconds(4.5, sampleRate))
        expect(span(out), `step ${step}`).toBeGreaterThan(0.5)
        const want = f0 * 2 ** (PITCHES[step] / 12)
        // The grains sit near `want`, not a semitone away from it.
        const near = band(out, want, sampleRate).power
        expect(near, `step ${step}`).toBeGreaterThan(30 * band(out, want * 2 ** (1 / 12), sampleRate).power)
        const c = cents(peakHz(out, want, sampleRate), want)
        expect(Math.abs(c), `${PITCHES[step]} st: ${c.toFixed(2)} cents`).toBeLessThan(4)
      }
    })
  }

  // Texture adds pitch jitter: with probability texture / 2 a grain jumps
  // an octave or a fifth (each of the four jumps an eighth of the grains at
  // full texture), and every grain is detuned by up to texture / 2
  // semitones. At zero texture every grain sits on the frozen 2 kHz.
  it('jitters grain pitches by octaves, fifths and up to 50 cents at full texture, and not at zero', async () => {
    const f0 = 2000
    const result = {}
    for (const texture of [0, 1]) {
      const engine = await granular({ size: 1, texture })
      const cv = concat(sineWave(f0, 2), new Float32Array(seconds(4)))
      const freeze = concat(new Float32Array(seconds(2)), steady(5, 4))
      const out = play(engine, cv, { freeze }).subarray(seconds(2.5))
      expect(span(out)).toBeGreaterThan(0.5)
      const center = band(out, f0, SR)
      const octave = band(out, 2 * f0, SR)
      result[texture] = { octaveDb: 10 * Math.log10(octave.power / center.power), offShare: center.offShare }
    }
    // An eighth of the grains an octave up against half on the center:
    // about -6 dB.
    expect(result[1].octaveDb).toBeGreaterThan(-15)
    expect(result[1].octaveDb).toBeLessThan(0)
    expect(result[0].octaveDb).toBeLessThan(-40)
    // Detune spread evenly over +/-50 cents puts most of the band more than
    // 15 cents off the center; without detune, almost none.
    expect(result[1].offShare).toBeGreaterThan(0.4)
    expect(result[0].offShare).toBeLessThan(0.05)
  })

  // Steady DC: the output is 0 V exactly while no grain sounds. With
  // Poisson arrivals of n grains per grain length, a grain sounds
  // 1 - exp(-n) of the time, and lone runs start n * exp(-n) times per
  // grain length.
  for (const sampleRate of [SR, 96000]) {
    it(`spawns 0.4 + 7.6 * texture ** 2 grains per grain length, at ${sampleRate} Hz`, async () => {
      for (const texture of [0, 0.25, 0.5]) {
        const n = grainsPerLength(texture)
        const out = play(await granular({ size: 0, texture, sampleRate }), steady(0.25, 20, sampleRate))
        const busy = out.filter((v) => v !== 0).length / out.length
        expect(busy, `texture ${texture}`).toBeGreaterThan(0.85 * (1 - Math.exp(-n)))
        expect(busy, `texture ${texture}`).toBeLessThan(Math.min(1, 1.15 * (1 - Math.exp(-n))))
        if (texture === 0) {
          const perSecond = nonzeroRuns(out).length / 20
          const want = (n / sizeSec(0)) * Math.exp(-n)
          expect(perSecond).toBeGreaterThan(0.85 * want)
          expect(perSecond).toBeLessThan(1.15 * want)
        }
      }
    })
  }

  // Texture also sprays the start up to 0.5 s further back. At zero texture
  // every echo of a click comes one grain length late; at full texture most
  // come later.
  it('sprays grains up to 0.5 s back at full texture', async () => {
    const want = lifeOf(0.5, SR) + 4
    const late = (delays) => delays.filter((d) => d > want + seconds(0.02)).length / delays.length
    const still = echoDelays(await granular({ size: 0.5, texture: 0 }), SR, 40, 1)
    const sprayed = echoDelays(await granular({ size: 0.5, texture: 1 }), SR, 40, 1)
    expect(still.length).toBeGreaterThan(4)
    expect(sprayed.length).toBeGreaterThan(100)
    expect(late(still)).toBe(0)
    expect(late(sprayed)).toBeGreaterThan(0.6)
    // 0.5 s of spray, plus a 50 ms grain that may read four times as fast:
    // under 0.8 s, inside the 1 s between clicks.
    expect(sprayed.reduce((m, d) => Math.max(m, d), 0)).toBeLessThan(seconds(0.8))
  })

  // The sum of the grains is divided by the square root of their number,
  // so the level hardly follows the texture: without that, 6.9 grains at
  // full texture against 0.4 at zero would be 12 dB louder. Perc grains are
  // about 14 dB quieter than Smooth ones: the Perc window peaks at 0.20.
  it('keeps the wet level within 8 dB from zero to full texture, unclipped, and Perc about 14 dB below', async () => {
    for (const [name, xs] of [
      ['noise', seededNoise(12)],
      ['sine', sineWave(220, 12)],
    ]) {
      const level = {}
      for (const [mode, texture] of [
        [SMOOTH, 0],
        [SMOOTH, 0.5],
        [SMOOTH, 1],
        [PERC, 1],
      ]) {
        const out = play(await granular({ size: 0.65, texture, mode }), xs).subarray(seconds(2))
        expect(out.every(Number.isFinite)).toBe(true)
        const peak = out.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
        expect(peak, `${name} mode ${mode} texture ${texture}`).toBeLessThan(4.9)
        level[`${mode}/${texture}`] = rms(out) / rms(xs)
      }
      const db = (a, b) => 20 * Math.log10(a / b)
      expect(level['0/0'], name).toBeGreaterThan(0.2)
      expect(db(level['0/1'], level['0/0']), name).toBeGreaterThan(0)
      expect(db(level['0/1'], level['0/0']), name).toBeLessThan(8)
      expect(db(level['0/0.5'], level['0/0']), name).toBeLessThan(8)
      expect(db(level['1/1'], level['0/1']), name).toBeGreaterThan(-20)
      expect(db(level['1/1'], level['0/1']), name).toBeLessThan(-9)
    }
  })

  it('passes the input unchanged at mix 0 and only grains at mix 1', async () => {
    const xs = sineWave(330, 1)
    const dry = play(await granular({ mix: 0 }), xs)
    expect(span(xs)).toBeGreaterThan(4)
    expect(worstDiff(dry, xs)).toBeLessThan(1e-5)
    // Steady 0.25 V: at mix 1 the output is 0 V between grains, so none of
    // the input leaks through.
    const wet = play(await granular({ mix: 1 }), steady(0.25, 5))
    expect(wet.some((v) => v === 0)).toBe(true)
    expect(wet.some((v) => v > 0.2)).toBe(true)
  })

  // The grains read at most 1.77 s back (0.5 s of spray plus a 250 ms
  // reverse grain at four times the speed). So 2 s after the input stops,
  // every grain reads silence and the output is exactly 0 V.
  it('ends at exactly 0 V 2 s after the input stops, even at the longest reach', async () => {
    const engine = await granular({ size: 1, texture: 1, mode: REVERSE, pitch: 4 })
    const out = play(engine, concat(seededNoise(3), new Float32Array(seconds(5))))
    expect(span(out.subarray(seconds(3), seconds(3.5)))).toBeGreaterThan(0.1)
    expect(out.subarray(seconds(5)).every((v) => v === 0)).toBe(true)
  })

  it('holds the recording while IN2 is high, and records again when it falls', async () => {
    const [f1, f2] = [1000, 1500]
    const engine = await granular({ size: 1 })
    const cv = concat(sineWave(f1, 2), sineWave(f2, 6))
    const freeze = concat(new Float32Array(seconds(2)), steady(5, 3), new Float32Array(seconds(3)))
    const out = play(engine, cv, { freeze })
    const held = out.subarray(seconds(3), seconds(5))
    const after = out.subarray(seconds(7), seconds(8))
    expect(span(held)).toBeGreaterThan(0.5)
    expect(span(after)).toBeGreaterThan(0.5)
    expect(powerAt(held, f1, SR)).toBeGreaterThan(100 * powerAt(held, f2, SR))
    expect(powerAt(after, f2, SR)).toBeGreaterThan(100 * powerAt(after, f1, SR))
  })

  // The bench clock at 120 BPM, 99 % wide, holds the recording except for
  // 5 ms each half second. Silence that follows plays on from the held
  // audio; with IN2 off, the output ends at 0 V.
  it('keeps playing held audio with the bench clock at 120 BPM on IN2', async () => {
    const tail = {}
    for (const clocked of [false, true]) {
      const engine = await granular({ size: 1, texture: 0.5 })
      engine.setSource(CV, 'audio', { wave: 2, pitch: 440, level: 5, mode: 0 })
      render(engine, 2)
      if (clocked) engine.setSource(IN2, 'clock', { width: 99 })
      engine.setSource(CV, 'off')
      render(engine, 2.5)
      tail[clocked] = render(engine, 1)
    }
    expect(tail[false].every((v) => v === 0)).toBe(true)
    expect(span(tail[true])).toBeGreaterThan(0.5)
  })

  // Each rising edge on IN1 starts a grain of one grain length: with the
  // bench clock at 120 BPM and steady DC in, the output is never 0 V for
  // the 250 ms after an edge. Stochastic grains (0.4 per grain length)
  // cover only a third of the time, so without the trigger such a run
  // after every edge does not happen. The LED flashes at each new grain.
  it('starts a grain at each clock edge on IN1, at 120 BPM', async () => {
    const engine = await granular({ size: 1 })
    const life = lifeOf(1, SR)
    engine.setSource(CV, 'voltage', { volts: 0.25 })
    engine.setSource(IN1, 'clock')
    const blocks = Math.ceil(seconds(6) / BLOCK)
    const out = new Float32Array(blocks * BLOCK)
    const clock = new Float32Array(blocks * BLOCK)
    const lights = []
    for (let b = 0; b < blocks; b++) {
      out.set(engine.process()[0].buf, b * BLOCK)
      clock.set(engine.inputs[IN1].buf, b * BLOCK)
      lights.push(engine.lights()[0])
    }
    // The first edge is at 0.5 s: the clock is high at sample 0, and a
    // trigger that starts high gives no edge.
    const edges = risingEdges(clock)
    expect(edges.length).toBe(11)
    for (const e of edges) {
      expect(out.subarray(e + 1, e + life - 1).every((v) => v !== 0)).toBe(true)
      // ledFlash is 1 at the spawn and loses 1/e in 13 ms (12 Hz).
      expect(lights[Math.floor(e / BLOCK)]).toBeGreaterThan(0.7)
    }
  })

  // Press and release the Character button: one block down, one up.
  function pressMode(engine) {
    engine.setControl(MODE, 1)
    render(engine, BLOCK / SR)
    engine.setControl(MODE, 0)
    render(engine, BLOCK / SR)
  }

  it('steps the character with the button, and the setting and the button share it', async () => {
    const engine = await granular()
    // A Rack BooleanTrigger starts high, so the button needs one block up
    // before its first press.
    render(engine, BLOCK / SR)
    for (const want of [PERC, REVERSE, SMOOTH]) {
      pressMode(engine)
      expect(engine.settings()[MODE_SETTING]).toBe(want)
    }
    engine.setSetting(MODE_SETTING, REVERSE)
    pressMode(engine)
    expect(engine.settings()[MODE_SETTING]).toBe(SMOOTH)
  })

  it('plays on after a NaN on IN1 or IN2, in each character', async () => {
    for (const mode of [SMOOTH, PERC, REVERSE]) {
      for (const jack of [IN1, IN2]) {
        const engine = await granular({ mode, texture: 0.5, mix: 1 })
        engine.setSource(CV, 'audio', { wave: 2, pitch: 440, level: 5, mode: 0 })
        render(engine, 1)
        engine.setSource(jack, 'voltage', { volts: NaN })
        const bad = render(engine, 0.2)
        expect(bad.every(Number.isFinite), `mode ${mode} jack ${jack}`).toBe(true)
        engine.setSource(jack, 'off')
        const out = render(engine, 1)
        expect(out.every(Number.isFinite), `mode ${mode} jack ${jack}`).toBe(true)
        expect(span(out), `mode ${mode} jack ${jack}`).toBeGreaterThan(mode === PERC ? 0.2 : 1)
        expect(shareAbove(out, 4.9), `mode ${mode} jack ${jack}`).toBe(0)
      }
    }
  })

  // Not seen from the output: the core now snaps its smoothers to their
  // targets, so a texture, mix or pitch back at 0 no longer leaves them in
  // the subnormal range (the host measurement found all three at about
  // 2e-43 after 60 s), and it clamps NaN parameters, which the glue never
  // sends.
})

describe.runIf(modules.some((m) => m.slug === 'mod2-stutter'))('mod2-stutter behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-stutter')
  const [LENGTH, BEHAV, MIX, MODE] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const [MODE_SETTING, PROB_SETTING] = [0, 1]
  const [STRAIGHT, DECAY, UP, DOWN] = [0, 1, 2, 3]

  // The laws, as the core's comments state them. With no clock the length
  // is 0.02 * 50 ** knob seconds. With a clock the knob picks one of eight
  // ratios of the period, and a length above 1.3 s is cut to 1.3 s. The
  // slice is that length rounded to whole samples.
  const freeSec = (knob) => 0.02 * 50 ** knob
  const RATIOS = [1 / 8, 1 / 4, 1 / 3, 1 / 2, 2 / 3, 1, 2, 4]
  const knobForRatio = (r) => (RATIOS.indexOf(r) + 0.5) / 8
  const BUFFER_SEC = 1.3
  // The engage fade is a one-pole with a 4 ms time constant that snaps to 1
  // within 1e-4: after 9.2 time constants, 37 ms. Copies are compared from
  // 40 ms in, and 4 ms clear of the grain window at the slice end.
  const SETTLE_SEC = 0.04
  const EDGE_SEC = 0.004
  // int16 storage: a 5 V sample comes back within about 3e-4 V.
  const COPY_TOL = 1e-3

  async function stutter({ length = 0.4, behav = 0.5, mix = 1, mode = STRAIGHT, prob = 0, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(LENGTH, length)
    engine.setControl(BEHAV, behav)
    engine.setControl(MIX, mix)
    engine.setSetting(MODE_SETTING, mode)
    engine.setSetting(PROB_SETTING, prob)
    return engine
  }

  // Play signals of our own into the jacks, past the bench sources. Each of
  // cv, in1 and in2 is a function of the sample index (volts), or null for
  // 0 V. Returns the output, the CV input and the LED after each block.
  function play(engine, seconds, { cv = null, in1 = null, in2 = null } = {}) {
    const sr = engine.transport.sampleRate
    const len = Math.round(seconds * sr)
    const out = new Float32Array(len)
    const input = new Float32Array(len)
    const lights = []
    const start = engine.played ?? 0
    for (let i = 0; i < len; i += BLOCK) {
      const n = Math.min(BLOCK, len - i)
      for (let k = 0; k < n; k++) {
        const t = start + i + k
        engine.inputs[CV].buf[k] = cv ? cv(t) : 0
        engine.inputs[IN1].buf[k] = in1 ? in1(t) : 0
        engine.inputs[IN2].buf[k] = in2 ? in2(t) : 0
      }
      input.set(engine.inputs[CV].buf.subarray(0, n), i)
      engine.wm.wm_process(n)
      out.set(engine.outputs[0].buf.subarray(0, n), i)
      lights.push(engine.lights()[0])
    }
    engine.played = start + len
    return { out, input, lights }
  }

  // A clock of 1 ms pulses, one every `period` samples, from sample `from`.
  const pulses =
    (period, from = 0, until = Infinity) =>
    (t) =>
      t >= from && t < until && (t - from) % period < 48 ? 10 : 0
  // A gate that is high from sample `on` to sample `off`.
  const gate =
    (on, off = Infinity) =>
    (t) =>
      t >= on && t < off ? 10 : 0
  // A linear chirp from 50 Hz to 8 kHz over 4 s, 4 V peak: no two slices
  // of it are alike, so a copy from the wrong place does not match.
  const chirp = (sr) => (t) => 4 * Math.sin(2 * Math.PI * (50 * (t / sr) + 0.5 * (7950 / 4) * (t / sr) ** 2))
  const sine =
    (hz, sr, volts = 4) =>
    (t) =>
      volts * Math.sin((2 * Math.PI * hz * t) / sr)

  // The worst difference between out[from + i] and input[from + i - lag]
  // for i in 0 .. n.
  function copyError(out, input, from, n, lag) {
    let worst = 0
    for (let i = from; i < from + n; i++) worst = Math.max(worst, Math.abs(out[i] - input[i - lag]))
    return worst
  }

  // The largest one-sample step from a to b.
  function maxStep(xs, a, b) {
    let m = 0
    for (let i = Math.max(1, a); i < b; i++) m = Math.max(m, Math.abs(xs[i] - xs[i - 1]))
    return m
  }

  // With a steady input, the grain window is exactly 0 on the first sample
  // of each repeat, so the output is exactly 0 there. The slice can end one
  // sample before its division and start again for that sample, so a run
  // of zeros counts once, at its last sample.
  function zeros(out, from, to = out.length) {
    const z = []
    for (let i = from; i < to; i++) {
      if (out[i] !== 0) continue
      if (z.length && z[z.length - 1] === i - 1) z[z.length - 1] = i
      else z.push(i)
    }
    return z
  }

  it('starts with the clock on IN1 and IN2 and audio on the CV jack, at Straight and 100 %', async () => {
    const kinds = desc.inputs.map((j) => initialSourceKind(j))
    expect(kinds).toEqual(['clock', 'clock', 'audio'])
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([STRAIGHT, 0])
  })

  // A fresh page: the bench clock (120 BPM, 50 % width) on IN1 and IN2 and
  // the plucked audio source on the CV jack. The gate rises on each beat
  // and stays high for half a beat. From the third beat the clock period is
  // known (24,000 samples), and the default length knob (0.4) picks half
  // of it: 0.25 s. So the first half of each beat replays the half beat
  // before it, sample for sample, and the second half is dry. This guards
  // the gate: a gate taken from the trigger's rising edge alone engaged for
  // one sample and the stutter made no sound.
  it('replays the half beat before each beat on a fresh page at 120 BPM', async () => {
    const { engine } = await load(desc)
    for (const j of desc.inputs) engine.setSource(j.index, initialSourceKind(j))
    const { outs, ins } = renderJacks(engine, 4.2)
    const out = outs[0]
    const input = ins[CV]
    expect(span(input)).toBeGreaterThan(4)
    const beats = risingEdges(ins[IN2]).filter((b) => b >= 3 * 24000 - 10 && b + 24000 <= out.length)
    expect(beats.length).toBeGreaterThanOrEqual(2)
    const L = 12000
    const from = Math.round(SETTLE_SEC * SR)
    const edge = Math.round(EDGE_SEC * SR)
    for (const b of beats) {
      expect(copyError(out, input, b + from, L - from - edge, L), `beat at ${b}`).toBeLessThan(COPY_TOL)
      // The dry input differs from the half beat before it.
      expect(copyError(out, input, b + from, L - from - edge, 0)).toBeGreaterThan(0.5)
      // Second half of the beat: dry again, once the fade-out is over.
      expect(copyError(out, input, b + L + from, L - from - edge, 0)).toBeLessThan(1e-5)
    }
  })

  // The repeats keep the clock's grid. Clock: one pulse every half second
  // (24,000 samples at 48 kHz, 48,000 at 96 kHz). The default knob picks
  // half the period, so with the gate held high for 30 s a repeat starts
  // every quarter second, within one sample. With a steady 1 V input the
  // output is exactly 0 on the first sample of each repeat. The core's old
  // seconds timer drifted 88 samples over 30 s at 48 kHz, and a clock count
  // that left out the edge sample made each period one sample short (30
  // samples over 30 s). The LED flashes on each repeat and goes dark
  // between them.
  for (const sampleRate of [SR, 96000]) {
    it(`starts a repeat every half clock period for 30 s with no drift, at ${sampleRate} Hz`, async () => {
      const engine = await stutter({ sampleRate })
      const P = sampleRate / 2
      const E = 3 * P
      const { out, lights } = play(engine, 33.5, { cv: () => 1, in1: pulses(P), in2: gate(E) })
      // The first sample of the first repeat still has the dry input under
      // the engage fade, so the search starts one sample later.
      const z = zeros(out, E + 1)
      expect(z.length).toBeGreaterThan(100)
      for (let k = 0; k < z.length; k++) {
        expect(Math.abs(z[k] - (E + ((k + 1) * P) / 2)), `repeat ${k + 1}`).toBeLessThanOrEqual(1)
      }
      // Between the seams the steady 1 V comes back at full level.
      expect(out[E + P / 4 + P / 8]).toBeCloseTo(1, 3)
      const late = lights.slice(Math.ceil((E + P) / BLOCK))
      expect(Math.max(...late)).toBeGreaterThan(0.9)
      expect(Math.min(...late)).toBeLessThan(0.1)
    })
  }

  // With no clock, the knob sets the length: 0.02 * 50 ** knob seconds,
  // rounded to whole samples. Each repeat is the slice before the gate,
  // sample for sample. A fractional slice length made every repeat an
  // interpolated copy: 1 V off on this chirp.
  for (const sampleRate of [SR, 44100]) {
    it(`repeats the slice before the gate sample for sample, 0.02 * 50 ** knob s long, at ${sampleRate} Hz`, async () => {
      for (const knob of [0.2, 0.5, 0.77, 1]) {
        const engine = await stutter({ length: knob, sampleRate })
        const E = Math.round(1.5 * sampleRate)
        const L = Math.round(freeSec(knob) * sampleRate)
        const { out, input } = play(engine, 1.5 + 3.5 * freeSec(knob) + 0.1, { cv: chirp(sampleRate), in2: gate(E) })
        expect(span(input)).toBeGreaterThan(7)
        const from = Math.round(SETTLE_SEC * sampleRate)
        const edge = Math.round(EDGE_SEC * sampleRate)
        // First repeat: lag L. Second and third: the same slice again.
        expect(copyError(out, input, E + from, L - from - edge, L), `knob ${knob}`).toBeLessThan(COPY_TOL)
        // Repeat k starts within a sample of k * the length in samples.
        for (const k of [1, 2]) {
          const s = Math.round(E + k * freeSec(knob) * sampleRate)
          const errs = [s - 1, s, s + 1].map((b) => copyError(out, input, b + edge, L - 2 * edge, b - E + L))
          expect(Math.min(...errs), `knob ${knob} repeat ${k + 1}`).toBeLessThan(COPY_TOL)
        }
      }
    })
  }

  // With a clock, each knob step picks its ratio of the period. A clock of
  // 0.6 s at 192 kHz and the ratio 2 make a 1.2 s slice: 230,400 samples,
  // nearly all of the buffer. The ratio 4 asks for 2.4 s, which the module
  // cuts to 1.3 s.
  it('picks each clock ratio, and cuts a length above 1.3 s, at 48 kHz and 192 kHz', async () => {
    for (const [sampleRate, periodSec, ratios] of [
      [SR, 0.5, RATIOS],
      [192000, 0.6, [2, 4]],
    ]) {
      for (const r of ratios) {
        const engine = await stutter({ length: knobForRatio(r), sampleRate })
        const P = Math.round(periodSec * sampleRate)
        const E = 3 * P
        const L = Math.round(Math.min(r * periodSec, BUFFER_SEC) * sampleRate)
        const { out, input } = play(engine, E / sampleRate + Math.min(r * periodSec, BUFFER_SEC) + 0.01, {
          cv: chirp(sampleRate),
          in1: pulses(P),
          in2: gate(E),
        })
        const from = Math.round(SETTLE_SEC * sampleRate)
        const edge = Math.round(EDGE_SEC * sampleRate)
        expect(copyError(out, input, E + from, L - from - edge, L), `${sampleRate} Hz ratio ${r}`).toBeLessThan(
          COPY_TOL,
        )
      }
    }
  })

  // The firmware's clock rule: the first tick only starts the count; the
  // clock is lost when its last tick is four periods old; a period of 1.3 s
  // or more is not a clock. In each case the length falls back to the free
  // length of the knob (0.4: 95.7 ms).
  it('uses the free length with one tick, after the clock stops and with a clock slower than 1.3 s', async () => {
    const freeL = Math.round(freeSec(0.4) * SR)
    // The stopped clock ticks at 1, 2, 3 and 4 periods; it is lost at 8,
    // and the gate comes 0.2 s later, when the length has settled.
    const cases = [
      ['one tick', pulses(24000, 100, 101), SR],
      ['stopped clock', pulses(24000, 0, 24000 * 4 + 1), 8 * 24000 + 9600],
      ['1.4 s clock', pulses(Math.round(1.4 * SR)), Math.round(3.5 * SR)],
    ]
    for (const [name, in1, E] of cases) {
      const engine = await stutter()
      const { out, input } = play(engine, E / SR + 0.15, { cv: chirp(SR), in1, in2: gate(E) })
      const from = Math.round(SETTLE_SEC * SR)
      expect(copyError(out, input, E + from, freeL - from - 200, freeL), name).toBeLessThan(COPY_TOL)
    }
    // Control: with the clock still running, the same gate gives the clock
    // length (half the period).
    const engine = await stutter()
    const E = 8 * 24000 + 100
    const { out, input } = play(engine, E / SR + 0.3, { cv: chirp(SR), in1: pulses(24000), in2: gate(E) })
    expect(copyError(out, input, E + 2000, 12000 - 2400, 12000)).toBeLessThan(COPY_TOL)
  })

  // A release in mid-slice fades the repeat out over the engage fade (a
  // one-pole, 4 ms time constant) while the dry input fades in. The slice
  // here is not a whole number of periods of the 100 Hz sine, so the
  // repeat and the dry input differ at the release. Before the fix the
  // output jumped there by 3.2 V.
  it('fades out on a release in mid-slice, in every flavour, with no click', async () => {
    for (const mode of [STRAIGHT, DECAY, UP, DOWN]) {
      const engine = await stutter({ length: 0.45, behav: 1, mode })
      const E = SR
      const R = E + Math.round(0.43 * SR)
      const { out } = play(engine, 2, { cv: sine(100, SR), in2: gate(E, R) })
      const own = (4 * 2 * Math.PI * 100) / SR
      // Decay at full travel is down to 1/8 (0.5 V) by the release.
      expect(span(out.subarray(R - 2000, R))).toBeGreaterThan(0.9)
      // The repeat and the dry input really differ at the release.
      let differ = 0
      for (let i = R - 50; i < R; i++) differ = Math.max(differ, Math.abs(out[i] - sine(100, SR)(i)))
      expect(differ, `mode ${mode}`).toBeGreaterThan(0.5)
      expect(maxStep(out, R - 2, R + 3000), `mode ${mode}`).toBeLessThan(2 * own)
      expect(maxStep(out, E - 2, E + 3000), `mode ${mode}`).toBeLessThan(2 * own)
    }
  })

  // A release at the end of the slice: the grain window is at 0 there, so
  // the output is the dry input under the engage fade-out alone,
  // in * (1 - (1 - dt / 4 ms) ** (k + 1)) at k samples after the release.
  // Before the fix the slice started again under the fade-out and played
  // its first 20 ms or so a second time, at up to half level.
  it('plays only the fading dry input after a release at the slice end', async () => {
    const engine = await stutter({ length: 0.5 })
    const E = SR
    const L = Math.round(freeSec(0.5) * SR)
    const R = E + L
    const { out, input } = play(engine, 1.5, { cv: chirp(SR), in2: gate(E, R) })
    const step = 1 / SR / 0.004
    let worst = 0
    for (let k = 0; k < 2000; k++) {
      const want = input[R + k] * (1 - (1 - step) ** (k + 1))
      worst = Math.max(worst, Math.abs(out[R + k] - want))
    }
    expect(span(input.subarray(R, R + 2000))).toBeGreaterThan(7)
    expect(worst).toBeLessThan(COPY_TOL)
  })

  // A release 0.3 ms before a division ends, in the pitch flavours: the
  // read is in mid-slice there, and only the division term of the grain
  // window has closed it. That term must stay during the fade-out. Before
  // the fix it went away with the gate, the window opened again, and the
  // output stepped by 3.6 V.
  it('does not click on a release just before a division ends, in pitch up and pitch down', async () => {
    for (const mode of [UP, DOWN]) {
      const engine = await stutter({ length: 0.67, behav: 1, mode })
      const E = SR
      const divLen = freeSec(0.67) * SR
      const R = E + Math.ceil(3 * divLen) - Math.round(0.0003 * SR)
      const { out } = play(engine, 2, { cv: sine(100, SR), in2: gate(E, R) })
      expect(span(out.subarray(R - 3000, R - 300)), `mode ${mode}`).toBeGreaterThan(5)
      // The third repeat plays up to 1.12 ** 2 faster.
      const own = (4 * 2 * Math.PI * 100 * 1.12 ** 2) / SR
      expect(maxStep(out, R - 300, R + 3000), `mode ${mode}`).toBeLessThan(1.5 * own)
    }
  })

  // A flavour change with the gate held: the next repeat starts with the
  // rate and gain of the new flavour. Before the fix, Straight after eight
  // full Decay repeats stayed at 0.05 (-26 dB) until the gate dropped. The
  // change comes at a division boundary, where the window is closed, so it
  // does not click.
  it('drops the old decay at the next repeat after a flavour change', async () => {
    const engine = await stutter({ length: 0.67, behav: 1, mode: DECAY })
    const E = SR
    const L = Math.round(freeSec(0.67) * SR)
    const M = Math.round(E + 8.5 * freeSec(0.67) * SR)
    const first = play(engine, M / SR, { cv: sine(500, SR), in2: gate(E) })
    engine.setSetting(MODE_SETTING, STRAIGHT)
    const after = play(engine, 3 * freeSec(0.67), { cv: sine(500, SR), in2: gate(E) })
    const rms = (xs, a) => Math.sqrt(mean(xs.subarray(a + L / 4, a + (3 * L) / 4).map((v) => v * v)))
    const r0 = rms(first.out, E)
    const r8 = rms(first.out, E + 8 * L)
    expect(r8 / r0).toBeCloseTo(0.05, 2)
    // The next boundary is at 9 divisions: half a division into `after`.
    const r9 = rms(after.out, Math.round(9 * freeSec(0.67) * SR) + E - M)
    expect(r9 / r0).toBeCloseTo(1, 2)
    const own = (4 * 2 * Math.PI * 500) / SR
    expect(maxStep(after.out, 1, after.out.length)).toBeLessThan(1.5 * own)
  })

  // The same for the rate: Decay after six full Pitch up repeats plays the
  // next repeat at the slice's own pitch (500 Hz), not 1.12 ** 6 above it.
  it('drops the old pitch ramp at the next repeat after a flavour change', async () => {
    const engine = await stutter({ length: 0.67, behav: 1, mode: UP })
    const E = SR
    const div = freeSec(0.67) * SR
    const M = Math.round(E + 6.5 * div)
    play(engine, M / SR, { cv: sine(500, SR), in2: gate(E) })
    engine.setSetting(MODE_SETTING, DECAY)
    const { out } = play(engine, 2 * freeSec(0.67), { cv: sine(500, SR), in2: gate(E) })
    const a = Math.round(E + 7 * div) - M + Math.round(div / 8)
    const part = out.subarray(a, a + Math.round(div / 2))
    expect(span(part)).toBeGreaterThan(2)
    const hz = (risingZeroCrossings(part) * SR) / part.length
    expect(Math.abs(hz - 500)).toBeLessThan(10)
  })

  // Pitch up and down: each repeat reads faster or slower by
  // 1 +/- 0.12 * knob, so repeat n of a 500 Hz sine plays at
  // 500 * (1 +/- 0.12 * knob) ** n Hz. A ramp reaches the end of the
  // division in mid-slice; the grain window fades out there too. Without
  // that, the restart stepped the output by 4 V.
  for (const [mode, sign] of [
    [UP, 1],
    [DOWN, -1],
  ]) {
    it(`pitches each repeat ${sign > 0 ? 'up' : 'down'} by 0.12 * knob, with no click at the seams`, async () => {
      for (const behav of [0.5, 1]) {
        const engine = await stutter({ length: 0.67, behav, mode })
        const E = SR
        const L = Math.round(freeSec(0.67) * SR)
        const { out } = play(engine, 1 + 6 * freeSec(0.67), { cv: sine(500, SR), in2: gate(E) })
        const k = 1 + sign * 0.12 * behav
        for (let n = 0; n < 5; n++) {
          // A faster read wraps to the slice start at L / k ** n samples;
          // measure before that, clear of the grain window.
          const a = E + n * L + Math.round(L / 8)
          const b = E + n * L + Math.round(Math.min((3 * L) / 4, L / k ** n - 300))
          let first = -1
          let last = -1
          let count = 0
          for (let i = a + 1; i < b; i++) {
            if (out[i - 1] < 0 && out[i] >= 0) {
              if (first < 0) first = i
              last = i
              count++
            }
          }
          const hz = ((count - 1) * SR) / (last - first)
          const want = 500 * k ** n
          expect(Math.abs(hz - want) / want, `knob ${behav} repeat ${n}: ${hz} Hz`).toBeLessThan(0.01)
        }
        // The signal's own largest step grows with its pitch: at most 1.12 ** 5.
        const own = (4 * 2 * Math.PI * 500 * Math.max(1, k ** 5)) / SR
        expect(maxStep(out, E + 3000, E + 5 * L), `knob ${behav}`).toBeLessThan(1.5 * own)
      }
    })
  }

  // Decay: each repeat is quieter by 1 - 0.5 * knob, down to 0.05 of the
  // first.
  it('makes each repeat quieter by 1 - 0.5 * knob in Decay, down to 0.05', async () => {
    for (const behav of [0.4, 1]) {
      const engine = await stutter({ length: 0.67, behav, mode: DECAY })
      const E = SR
      const L = Math.round(freeSec(0.67) * SR)
      const { out } = play(engine, 1 + 7 * freeSec(0.67), { cv: sine(500, SR), in2: gate(E) })
      const rms = (n) => {
        const part = out.subarray(E + n * L + L / 4, E + n * L + (3 * L) / 4)
        return Math.sqrt(mean(part.map((v) => v * v)))
      }
      const first = rms(0)
      expect(first).toBeGreaterThan(2.5)
      for (let n = 1; n < 7; n++) {
        const want = Math.max(0.05, (1 - 0.5 * behav) ** n)
        expect(rms(n) / first, `knob ${behav} repeat ${n}`).toBeCloseTo(want, 2)
      }
    }
  })

  // Full pitch up for 10 s: the rate stops at x4 and the output stays
  // bounded and moving.
  it('stays bounded and moving after 10 s of full pitch up', async () => {
    const engine = await stutter({ length: 0.3, behav: 1, mode: UP })
    const { out } = play(engine, 11, { cv: sine(200, SR), in2: gate(SR) })
    const last = out.subarray(out.length - SR)
    expect(last.every(Number.isFinite)).toBe(true)
    expect(span(last)).toBeGreaterThan(2)
    expect(shareAbove(last, 4.9)).toBe(0)
  })

  it('steps the flavour with the button and shares it with the setting', async () => {
    const engine = await stutter()
    // A Rack BooleanTrigger starts unset: the first block must see the
    // button up, as it does on the page. The bench holds a press for one
    // block of its own process(), so the press goes through it.
    renderJacks(engine, BLOCK / SR)
    const press = () => {
      engine.setControl(MODE, 1)
      renderJacks(engine, BLOCK / SR)
      engine.setControl(MODE, 0)
      renderJacks(engine, BLOCK / SR)
    }
    const seen = []
    for (let i = 0; i < 4; i++) {
      press()
      seen.push(engine.settings()[MODE_SETTING])
    }
    expect(seen).toEqual([DECAY, UP, DOWN, STRAIGHT])
    engine.setSetting(MODE_SETTING, DOWN)
    press()
    expect(engine.settings()[MODE_SETTING]).toBe(STRAIGHT)
  })

  // Probability 0 %: no division repeats and the output is the dry input.
  // 50 %: about half of the divisions repeat, and the LED flashes for each
  // one. A skipped division fades the dry input in from the seam's
  // silence. The old core switched to the dry input in one sample: a step
  // of 4 V with this sine.
  it('repeats no division at 0 % and about half of them at 50 %, with no click', async () => {
    const engine = await stutter({ length: 0.2, prob: 4 })
    const { out, input } = play(engine, 3, { cv: chirp(SR), in2: gate(SR) })
    expect(copyError(out, input, SR, 2 * SR - 1, 0)).toBeLessThan(1e-5)

    const half = await stutter({ length: 0.5, prob: 2 })
    const res = play(half, 1 + 40 * freeSec(0.5), { cv: sine(100, SR), in2: gate(SR) })
    let flashes = 0
    for (let b = 1; b < res.lights.length; b++) if (res.lights[b] - res.lights[b - 1] > 0.5) flashes++
    expect(flashes).toBeGreaterThan(10)
    expect(flashes).toBeLessThan(30)
    const own = (4 * 2 * Math.PI * 100) / SR
    expect(maxStep(res.out, SR - 2, res.out.length)).toBeLessThan(1.5 * own)
  })

  // Mix: out = dry + mix * (repeat - dry), so mix 0 is the dry input
  // exactly and mix 0.5 is the mean of the two.
  it('mixes the repeat with the dry input', async () => {
    for (const mix of [0, 0.5]) {
      const engine = await stutter({ length: 0.5, mix })
      const E = SR
      const L = Math.round(freeSec(0.5) * SR)
      const { out, input } = play(engine, 1 + freeSec(0.5), { cv: chirp(SR), in2: gate(E) })
      let worst = 0
      for (let i = E + 2400; i < E + L - 300; i++) {
        worst = Math.max(worst, Math.abs(out[i] - (input[i] + mix * (input[i - L] - input[i]))))
      }
      expect(worst, `mix ${mix}`).toBeLessThan(COPY_TOL)
    }
  })

  it('ends at exactly 0 V in silence after a stutter', async () => {
    const engine = await stutter({ mode: DECAY, behav: 0.7 })
    play(engine, 2, { cv: sine(300, SR), in2: (t) => ((t / 6000) % 2 < 1 ? 10 : 0) })
    const { out } = play(engine, 1)
    expect(out.subarray(out.length / 2).every((v) => v === 0)).toBe(true)
  })

  // A huge sample on the CV jack while the buffer records counts as
  // silence. Stored, it would come back as a full-scale click in every
  // repeat.
  it('keeps one huge input sample out of the repeats', async () => {
    for (const bad of [Infinity, 1e30, NaN]) {
      const engine = await stutter({ length: 0.5 })
      const B = SR - 2000
      const cv = (t) => (t === B ? bad : sine(200, SR, 1)(t))
      const { out } = play(engine, 1.6, { cv, in2: gate(SR) })
      const after = out.subarray(SR, out.length)
      expect(span(after)).toBeGreaterThan(1.5)
      expect(
        after.every((v) => Math.abs(v) < 1.01),
        `${bad}`,
      ).toBe(true)
    }
  })

  // A NaN on IN1 or IN2 leaves the trigger as it was, and a NaN control
  // goes back to its default (the length knob: 0.4, a 95.7 ms free slice).
  it('ignores a NaN on IN1 and IN2, and puts a NaN length back to 0.4', async () => {
    const engine = await stutter({ length: 1 })
    engine.setControl(LENGTH, NaN)
    const E = SR
    const L = Math.round(freeSec(0.4) * SR)
    const { out, input } = play(engine, 1.3, {
      cv: chirp(SR),
      in1: (t) => (t % 1000 === 0 ? NaN : 0),
      in2: (t) => (t >= E && t % 7 === 0 ? NaN : t >= E ? 10 : 0),
    })
    expect(copyError(out, input, E + 2000, L - 2400, L)).toBeLessThan(COPY_TOL)
    expect(out.every(Number.isFinite)).toBe(true)
  })

  // Not testable from the output: the smoothers of the amount and the mix
  // now snap to a target of 0 instead of decaying into subnormal numbers
  // (the host measurement found both subnormal after 60 s of silence
  // before the fix, and both exactly 0 after), and the core clamps a NaN
  // parameter, which the glue's own control clamp already stops.
})

describe.runIf(modules.some((m) => m.slug === 'mod2-tape-echo'))('mod2-tape-echo behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-tape-echo')
  const [TIME, AGE, MIX, FEEDBACK, TAP] = [0, 1, 2, 3, 4]
  const [IN1, IN2, CV] = [0, 1, 2]

  // The control laws, as the core's comments state them. The time is
  // 30 ms * (2 s / 30 ms) ** knob, the feedback 1.1 * knob, and the tape
  // servo glides the read/write gap to a new time with a 220 ms time
  // constant: the read rate is 1 + (gap error in seconds) / 0.22 s, held to
  // 0.3 .. 2.5. The saturator in the loop is tanh(r * d * x) / tanh(r) with
  // d = 1 + 1.5 * age and r = 1.5 + 2 * age, so its small-signal gain is
  // r * d / tanh(r).
  const timeSec = (knob) => 0.03 * (2 / 0.03) ** knob
  const satGain = (age) => {
    const r = 1.5 + 2 * age
    return (r * (1 + 1.5 * age)) / Math.tanh(r)
  }
  const TAU = 0.22

  async function tape({ time = 0.5, age = 0, mix = 1, feedback = 0, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(TIME, time)
    engine.setControl(AGE, age)
    engine.setControl(MIX, mix)
    engine.setControl(FEEDBACK, feedback)
    return engine
  }

  // Play signals of our own (volts) into the jacks, past the bench sources.
  // `cv` is the audio; `in1` and `in2` are optional. Returns the output and
  // the LED after each block.
  function play(engine, cv, { in1 = null, in2 = null } = {}) {
    const out = new Float32Array(cv.length)
    const lights = []
    for (let i = 0; i < cv.length; i += BLOCK) {
      const n = Math.min(BLOCK, cv.length - i)
      for (const [jack, xs] of [
        [CV, cv],
        [IN1, in1],
        [IN2, in2],
      ]) {
        engine.inputs[jack].buf.fill(0)
        if (xs) engine.inputs[jack].buf.set(xs.subarray(i, i + n))
      }
      engine.wm.wm_process(n)
      out.set(engine.outputs[0].buf.subarray(0, n), i)
      lights.push(engine.lights()[0])
    }
    out.lights = lights
    return out
  }

  const sineWave = (hz, seconds, sampleRate = SR, volts = 2.5) =>
    Float32Array.from(
      { length: Math.round(seconds * sampleRate) },
      (_, i) => volts * Math.sin((2 * Math.PI * hz * i) / sampleRate),
    )

  // One click of `volts` at sample `at`, then silence.
  function click(sampleRate, seconds, volts = 2.5, at = 0) {
    const xs = new Float32Array(Math.round(seconds * sampleRate))
    xs[at] = volts
    return xs
  }

  const peakIndex = (xs) => xs.reduce((best, v, i) => (Math.abs(v) > Math.abs(xs[best]) ? i : best), 0)
  const rms = (xs) => Math.sqrt(xs.reduce((a, v) => a + v * v, 0) / xs.length)
  const cents = (hz, ref) => 1200 * Math.log2(hz / ref)
  const maxStep = (xs) => xs.reduce((m, v, i) => (i ? Math.max(m, Math.abs(v - xs[i - 1])) : m), 0)

  // Frequency of a tone from its rising zero crossings in xs[from, to).
  function toneHz(xs, from, to, sampleRate) {
    let first = -1
    let last = -1
    let n = 0
    for (let i = Math.max(1, from); i < to; i++) {
      if (xs[i - 1] < 0 && xs[i] >= 0) {
        const x = i - 1 + xs[i - 1] / (xs[i - 1] - xs[i])
        if (first < 0) first = x
        else n++
        last = x
      }
    }
    return n > 0 ? (n * sampleRate) / (last - first) : 0
  }

  // Instantaneous frequency of a tone at each rising zero crossing, with its
  // time in seconds.
  function crossings(xs, sampleRate) {
    const ts = []
    const hz = []
    let prev = -1
    for (let i = 1; i < xs.length; i++) {
      if (xs[i - 1] < 0 && xs[i] >= 0) {
        const x = i - 1 + xs[i - 1] / (xs[i - 1] - xs[i])
        if (prev >= 0) {
          ts.push(x / sampleRate)
          hz.push(sampleRate / (x - prev))
        }
        prev = x
      }
    }
    return { ts, hz }
  }

  // Amplitude of one frequency in a trace sampled at uneven times.
  function traceAmp(ts, ys, hz) {
    let re = 0
    let im = 0
    for (let i = 0; i < ys.length; i++) {
      re += ys[i] * Math.cos(2 * Math.PI * hz * ts[i])
      im += ys[i] * Math.sin(2 * Math.PI * hz * ts[i])
    }
    return (2 * Math.hypot(re, im)) / ys.length
  }

  // A clock of our own: a 5 V pulse of 1 ms every `period` samples.
  function pulses(length, period, sampleRate) {
    const xs = new Float32Array(length)
    const width = Math.round(0.001 * sampleRate)
    for (let i = 0; i < length; i++) if (i % period < width) xs[i] = 5
    return xs
  }

  // The knob that gives a delay of `sec`.
  const knobFor = (sec) => Math.log(sec / 0.03) / Math.log(2 / 0.03)

  // Echo 2 over echo 1, by RMS, for a 0.2 s tone burst. The delay is a whole
  // number of samples, so no interpolation loss adds to the loop's own at
  // age 0. The windows skip the first and last 50 ms of each echo.
  function echoRatio(engine, hz, sampleRate, volts) {
    const d = Math.round(0.4 * sampleRate)
    engine.setControl(TIME, knobFor(d / sampleRate))
    const burst = Math.round(0.2 * sampleRate)
    const cv = Float32Array.from({ length: 3 * d }, (_, i) =>
      i < burst ? volts * Math.sin((2 * Math.PI * hz * i) / sampleRate) : 0,
    )
    const out = play(engine, cv)
    const w0 = Math.round(0.05 * sampleRate)
    const w1 = Math.round(0.15 * sampleRate)
    const e1 = rms(out.subarray(d + w0, d + w1))
    const e2 = rms(out.subarray(2 * d + w0, 2 * d + w1))
    expect(e1).toBeGreaterThan(0.001)
    return e2 / e1
  }

  it('starts with the audio source on the CV jack and IN1 and IN2 off', () => {
    expect(initialSourceKind(desc.inputs.find((j) => j.index === CV))).toBe('audio')
    expect(initialSourceKind(desc.inputs.find((j) => j.index === IN1))).toBe('off')
    expect(initialSourceKind(desc.inputs.find((j) => j.index === IN2))).toBe('off')
  })

  // A click comes back after timeSec(knob). The wow is off at age 0, and the
  // first echo has no feedback in it.
  for (const sampleRate of [SR, 44100]) {
    it(`repeats a click after 30 ms * (2 s / 30 ms) ** knob at ${sampleRate} Hz`, async () => {
      for (const knob of [0, 0.25, 0.5, 0.75, 1]) {
        const want = timeSec(knob) * sampleRate
        const engine = await tape({ time: knob, sampleRate })
        const out = play(engine, click(sampleRate, timeSec(knob) + 0.1))
        expect(Math.abs(out[peakIndex(out)]), `knob ${knob}`).toBeGreaterThan(0.8)
        expect(Math.abs(peakIndex(out) - want), `knob ${knob}`).toBeLessThan(2)
      }
    })
  }

  // The full 2 s needs 384,000 samples of tape at 192 kHz. The glue's static
  // buffer holds 3 s at that rate, and the wasm has 2 MB of memory for it.
  for (const sampleRate of [96000, 192000]) {
    it(`holds the full 2 s delay at ${sampleRate} Hz`, async () => {
      const engine = await tape({ time: 1, sampleRate })
      const out = play(engine, click(sampleRate, 2.05))
      expect(Math.abs(out[peakIndex(out)])).toBeGreaterThan(1)
      expect(Math.abs(peakIndex(out) - 2 * sampleRate)).toBeLessThan(2)
    })
  }

  // A time change glides: the read rate jumps to 1 + error / 0.22 s and the
  // error decays with the 220 ms time constant, so a steady 1 kHz tone bends
  // down and returns. The bend is the same at every rate.
  for (const sampleRate of [SR, 44100, 96000]) {
    it(`glides to a new time with a 220 ms tape-speed bend at ${sampleRate} Hz`, async () => {
      const engine = await tape({ time: 0.5, sampleRate })
      const settle = play(engine, sineWave(1000, 0.5, sampleRate))
      expect(span(settle.subarray(settle.length / 2))).toBeGreaterThan(4)
      engine.setControl(TIME, 0.6)
      const out = play(engine, sineWave(1000, 1.2, sampleRate))
      const e0 = timeSec(0.5) - timeSec(0.6)
      for (const t of [0.05, 0.3, 0.6]) {
        const want = 1000 * (1 + (e0 / TAU) * Math.exp(-t / TAU))
        const got = toneHz(out, Math.round((t - 0.005) * sampleRate), Math.round((t + 0.005) * sampleRate), sampleRate)
        expect(Math.abs(cents(got, want)), `t ${t}: ${got.toFixed(1)} Hz, want ${want.toFixed(1)}`).toBeLessThan(25)
      }
    })
  }

  it('holds a long jump to 0.3x tape speed, -2084 cents', async () => {
    const engine = await tape({ time: 0 })
    play(engine, sineWave(1000, 0.5))
    engine.setControl(TIME, 1)
    const out = play(engine, sineWave(1000, 0.2))
    const got = toneHz(out, Math.round(0.02 * SR), Math.round(0.1 * SR), SR)
    expect(Math.abs(cents(got, 300))).toBeLessThan(10)
  })

  // Wow is a 0.9 Hz sine of 3 ms on the read head and flutter an 8 Hz sine
  // of 0.6 * 0.4 ms (plus filtered noise), both times age squared. A pitch
  // bend is the slope of the delay: 2 pi f * depth. At age 1 that is
  // 29.3 cents of wow and 20.9 cents of flutter; at age 0.5 a quarter.
  for (const sampleRate of [SR, 44100]) {
    it(`bends the pitch with wow and flutter that grow with age squared at ${sampleRate} Hz`, async () => {
      const centsOf = (hz, depthSec) => 1200 * Math.log2(1 + 2 * Math.PI * hz * depthSec)
      for (const age of [0.5, 1]) {
        const engine = await tape({ time: 0.3, age, sampleRate })
        const out = play(engine, sineWave(1000, 10.5, sampleRate))
        const { ts, hz } = crossings(out.subarray(Math.round(0.5 * sampleRate)), sampleRate)
        const c = hz.map((f) => cents(f, 1000))
        const wow = traceAmp(ts, c, 0.9)
        const flutter = traceAmp(ts, c, 8)
        const a2 = age * age
        expect(wow, `age ${age} wow`).toBeGreaterThan(0.8 * centsOf(0.9, 0.003 * a2))
        expect(wow, `age ${age} wow`).toBeLessThan(1.2 * centsOf(0.9, 0.003 * a2))
        expect(flutter, `age ${age} flutter`).toBeGreaterThan(0.8 * centsOf(8, 0.00024 * a2))
        expect(flutter, `age ${age} flutter`).toBeLessThan(1.2 * centsOf(8, 0.00024 * a2))
      }
    })
  }

  it('is a clean delay at age 0: the pitch holds still', async () => {
    const engine = await tape({ time: 0.3, age: 0 })
    const out = play(engine, sineWave(1000, 3))
    const { hz } = crossings(out.subarray(Math.round(0.5 * SR)), SR)
    expect(hz.length).toBeGreaterThan(2000)
    for (const f of hz) expect(Math.abs(cents(f, 1000))).toBeLessThan(1)
  })

  // Small repeats grow by feedback * satGain(age) per pass; big ones are
  // held back by the saturators. Age 0.5 has no dropouts yet.
  it('scales each small repeat by the feedback times the saturator gain', async () => {
    for (const [age, knob] of [
      [0, 0.2],
      [0, 0.5],
      [0.5, 0.1],
    ]) {
      const want = 1.1 * knob * satGain(age)
      const engine = await tape({ age, feedback: knob })
      const got = echoRatio(engine, 100, SR, 0.05)
      expect(got / want, `age ${age} knob ${knob}`).toBeGreaterThan(0.93)
      expect(got / want, `age ${age} knob ${knob}`).toBeLessThan(1.07)
    }
    const big = echoRatio(await tape({ feedback: 0.5 }), 100, SR, 2.5)
    expect(big).toBeLessThan(0.92 * 1.1 * 0.5 * satGain(0))
  })

  // The loop's low-pass has, at every rate, the cutoff the hardware gives
  // it at 36,621 Hz. At age 0 the hardware coefficient is clamped at 0.99,
  // so the filter is almost open. Before the fix the loop at 96 kHz lost
  // 3 dB at 12 kHz per pass at age 0.
  for (const sampleRate of [SR, 96000]) {
    it(`darkens the repeats with age, with the hardware's cutoff, at ${sampleRate} Hz`, async () => {
      const lossDb = async (age, hz) => {
        const ref = echoRatio(await tape({ age, feedback: 0.05, sampleRate }), 100, sampleRate, 0.05)
        return 20 * Math.log10(echoRatio(await tape({ age, feedback: 0.05, sampleRate }), hz, sampleRate, 0.05) / ref)
      }
      expect(await lossDb(0, 12000)).toBeGreaterThan(-1)
      // Age 0.5: the hardware's one-pole at 8 kHz. Its coefficient is
      // 2 pi * 8000 * 0.15 ** 0.5 / 36621 and its gain a / |1 - (1 - a) e^-jw|.
      // A one-pole at another rate differs near the hardware's Nyquist
      // frequency, and the wow moves the read head between samples, which
      // costs 0.8 dB at 8 kHz at 48 kHz. Before the fix the loss at 96 kHz
      // was 2.7 dB more than the hardware's.
      const a = (2 * Math.PI * 8000 * 0.15 ** 0.5) / 36621.09
      const w = (2 * Math.PI * 8000) / 36621.09
      const hwDb = 20 * Math.log10(a / Math.hypot(1 - (1 - a) * Math.cos(w), (1 - a) * Math.sin(w)))
      const got = await lossDb(0.5, 8000)
      expect(Math.abs(got - hwDb), `${got.toFixed(2)} dB, hardware ${hwDb.toFixed(2)} dB`).toBeLessThan(1.5)
    })
  }

  // Above half age, dips of -12 dB and 25 ms come at random, 1.43 per
  // second on average at age 1. None come at age 0.5.
  it('drops out at random above half age, without a click', async () => {
    for (const sampleRate of [SR, 44100]) {
      for (const [age, lo, hi] of [
        [0.5, 0, 0],
        [1, 6, 30],
      ]) {
        const engine = await tape({ time: 0.1, age, sampleRate })
        const xs = sineWave(200, 10.2, sampleRate)
        const out = play(engine, xs).subarray(Math.round(0.2 * sampleRate))
        // Envelope: the peak of each 5 ms window.
        const win = Math.round(0.005 * sampleRate)
        const env = []
        for (let i = 0; i + win <= out.length; i += win) env.push(span(out.subarray(i, i + win)) / 2)
        const steady = Math.max(...env)
        let dips = 0
        let run = 0
        let longest = 0
        for (const e of env) {
          if (e < 0.5 * steady) {
            if (run === 0) dips++
            run++
            longest = Math.max(longest, run)
          } else run = 0
        }
        expect(dips, `age ${age} at ${sampleRate}`).toBeGreaterThanOrEqual(lo)
        expect(dips, `age ${age} at ${sampleRate}`).toBeLessThanOrEqual(hi)
        if (age === 1) {
          expect(Math.min(...env) / steady).toBeGreaterThan(0.18)
          expect(Math.min(...env) / steady).toBeLessThan(0.35)
          // 25 ms, or two dips back to back.
          expect(longest * 5).toBeLessThan(60)
          // The gain slews, so a dip edge steps no more than the tone does.
          expect(maxStep(out)).toBeLessThan(1.2 * maxStep(xs))
        }
      }
    }
  })

  // The splice gate: the tape speed falls to 0 with a 60 ms time constant
  // and the echo fades; on release the servo runs the tape up to 2.5x until
  // the gap is back.
  it('stops the tape while IN2 is high and lurches back on release', async () => {
    const engine = await tape({ time: 0.3 })
    const xs = sineWave(220, 4)
    const gate = Float32Array.from(xs, (_, i) => (i >= SR && i < 1.5 * SR ? 5 : 0))
    const out = play(engine, xs, { in2: gate })
    const at = (t) => Math.round(t * SR)
    const before = rms(out.subarray(at(0.8), at(1)))
    expect(before).toBeGreaterThan(1)
    // The pitch dives right after the gate goes high.
    expect(toneHz(out, at(1.03), at(1.08), SR)).toBeLessThan(0.75 * 220)
    // The echo has faded by the end of the gate.
    expect(rms(out.subarray(at(1.4), at(1.5)))).toBeLessThan(0.05 * before)
    // After the release the pitch rises above the input, then returns.
    let peak = 0
    for (let t = 1.5; t < 2; t += 0.02) peak = Math.max(peak, toneHz(out, at(t), at(t + 0.02), SR))
    expect(peak).toBeGreaterThan(1.8 * 220)
    expect(Math.abs(cents(toneHz(out, at(3.5), at(4), SR), 220))).toBeLessThan(5)
    expect(maxStep(out)).toBeLessThan(0.4)
    // The LED goes dark with the stopped tape.
    expect(out.lights[Math.floor(at(1.49) / BLOCK)]).toBeLessThan(0.05)
    expect(out.lights[Math.floor(at(0.9) / BLOCK)]).toBeGreaterThan(0.5)
  })

  it('keeps playing with the bench clock at 120 BPM on IN2', async () => {
    const { engine } = await load(desc)
    engine.setSource(CV, 'audio', { wave: 2, pitch: 440, level: 5, mode: 0 })
    engine.setSource(IN2, 'clock')
    const r = renderJacks(engine, 3)
    expect(span(r.ins[CV])).toBeGreaterThan(9)
    const out = r.outs[0]
    expect(out.every(Number.isFinite)).toBe(true)
    expect(span(out.subarray(out.length / 2))).toBeGreaterThan(1)
    expect(shareAbove(out, 4.99)).toBeLessThan(0.01)
  })

  // A clock on IN1 sets the time to its period: 0.5 s at the bench's
  // 120 BPM. The first tick only starts the timer. Four periods with no tick
  // give the time back to the knob. The glue counts the period in whole
  // samples, as the firmware does.
  it('follows the bench clock at 120 BPM on IN1, and lets it go when it stops', async () => {
    const { engine } = await load(desc)
    engine.setControl(AGE, 0)
    engine.setControl(FEEDBACK, 0)
    engine.setControl(MIX, 1)
    engine.setSource(CV, 'off')
    engine.setSource(IN1, 'clock')
    renderJacks(engine, 4)
    // One block of 2.5 V: its echo starts one clock period later.
    const echoStart = () => {
      engine.setSource(CV, 'voltage', { volts: 2.5 })
      const first = renderJacks(engine, BLOCK / SR)
      engine.setSource(CV, 'off')
      const rest = renderJacks(engine, 0.8)
      expect(first.ins[CV][0]).toBe(2.5)
      const out = Float32Array.from([...first.outs[0], ...rest.outs[0]])
      return out.findIndex((v) => v > 1)
    }
    expect(Math.abs(echoStart() - 0.5 * SR)).toBeLessThan(2)
    engine.setSource(IN1, 'off')
    renderJacks(engine, 5)
    expect(Math.abs(echoStart() - timeSec(0.5) * SR)).toBeLessThan(2)
  })

  // A slow clock puts the echo on the beat to within one sample. A float
  // timer that adds dt on each sample was off by 31 samples for a 1 s clock
  // at 48 kHz, and by 96 samples (1 s) and 323 samples (2 s) at 96 kHz. The
  // time is held at 2 s, which hides a long error on a 2 s clock, so 1.9 s
  // tests a long period too.
  for (const sampleRate of [SR, 96000]) {
    it(`puts the echo on the beat of a 1 s, a 1.9 s and a 2 s clock at ${sampleRate} Hz`, async () => {
      for (const sec of [1, 1.9, 2]) {
        const period = Math.round(sec * sampleRate)
        // Start near the clock's time, so the tape glide is short.
        const engine = await tape({ time: knobFor(sec * 0.99), sampleRate })
        // The first tick (at one period) starts the timer, the second sets
        // the time; then 2 s for the glide, and the click on a beat.
        const at = 3 * period + Math.round(2 * sampleRate)
        const length = at + period + Math.round(0.01 * sampleRate)
        const cv = new Float32Array(length)
        cv[at] = 2.5
        const out = play(engine, cv, { in1: pulses(length, period, sampleRate) })
        const echo = out.subarray(at + Math.round(period / 2))
        const got = peakIndex(echo) + at + Math.round(period / 2) - at
        expect(Math.abs(echo[peakIndex(echo)]), `${sec} s`).toBeGreaterThan(1)
        expect(Math.abs(got - period), `${sec} s: ${got - period} samples`).toBeLessThanOrEqual(1)
      }
    })
  }

  // Two taps set the time to their interval; a move of the Time knob gives
  // it back. The glue reads the button once per block, so the interval is a
  // whole number of blocks.
  it('takes the time from two taps, and gives it back to the knob when the knob moves', async () => {
    const engine = await tape({ time: 0.5 })
    // play() runs the wasm past the bench, so the press goes straight in.
    const tap = () => {
      engine.wm.wm_set_control(TAP, 1)
      play(engine, new Float32Array(BLOCK))
      engine.wm.wm_set_control(TAP, 0)
    }
    // The button's trigger starts unset: it needs one block released first.
    play(engine, new Float32Array(BLOCK))
    tap()
    play(engine, new Float32Array(224 * BLOCK))
    tap()
    const want = 225 * BLOCK
    play(engine, new Float32Array(3 * SR))
    let out = play(engine, click(SR, 0.7))
    expect(Math.abs(peakIndex(out) - want)).toBeLessThan(3)
    engine.setControl(TIME, 0.52)
    play(engine, new Float32Array(3 * SR))
    out = play(engine, click(SR, 0.7))
    expect(Math.abs(peakIndex(out) - timeSec(0.52) * SR)).toBeLessThan(3)
  })

  // Full feedback, new and worn tape: the saturators bound the loop. The
  // loop's DC blocker keeps it from settling on an offset: before it, a
  // short DC pulse left the output at a steady 1.2 V at age 1.
  it('stays bounded and moving at full feedback for 10 s, with no DC offset', async () => {
    for (const age of [0, 1]) {
      const { engine } = await load(desc)
      engine.setControl(AGE, age)
      engine.setControl(FEEDBACK, 1)
      engine.setSource(CV, 'audio', { wave: 1, pitch: 220, level: 5, mode: 0 })
      const out = render(engine, 10).subarray(9 * SR)
      expect(out.every(Number.isFinite), `age ${age}`).toBe(true)
      expect(span(out), `age ${age}`).toBeGreaterThan(4)
      expect(shareAbove(out, 4.99), `age ${age}`).toBeLessThan(0.01)
    }
    for (const sampleRate of [SR, 44100]) {
      const engine = await tape({ time: knobFor(0.25), age: 1, feedback: 1, sampleRate })
      const xs = new Float32Array(30 * sampleRate)
      xs.fill(0.25, 0, Math.round(0.01 * sampleRate))
      const out = play(engine, xs).subarray(28 * sampleRate)
      expect(span(out)).toBeGreaterThan(1)
      expect(Math.abs(mean(out)), `${sampleRate} Hz`).toBeLessThan(0.2)
    }
  })

  // With the loop gain below 1 the int16 tape truncates the tail to exact
  // zeros, and every filter state snaps to 0.
  it('ends in exact silence after the repeats die away', async () => {
    for (const age of [0, 0.3]) {
      const engine = await tape({ time: 0.3, age, feedback: 0.2, mix: 0.5 })
      const out = play(engine, click(SR, 12))
      expect(span(out.subarray(0, SR))).toBeGreaterThan(1)
      expect(
        out.subarray(11 * SR).every((v) => v === 0),
        `age ${age}`,
      ).toBe(true)
    }
  })

  // The core smooths the age and the mix. Before, a jump of the age moved
  // the read head by up to 3 ms in one sample, and a jump of the mix stepped
  // the output from the dry to the wet signal.
  it('does not click when the age or the mix jumps', async () => {
    // The step across the jump counts too: the new block starts with the
    // last sample before it.
    const withLast = (before, after) => Float32Array.from([before[before.length - 1], ...after])
    let engine = await tape({ time: 0.5, age: 0 })
    const xs = sineWave(200, 4.5)
    const own = maxStep(xs)
    let before = play(engine, xs.subarray(0, 4 * SR))
    expect(maxStep(before.subarray(3 * SR))).toBeLessThan(1.1 * own)
    engine.setControl(AGE, 1)
    let out = withLast(before, play(engine, xs.subarray(4 * SR)))
    expect(maxStep(out)).toBeLessThan(3 * own)

    // +2.5 V, then -2.5 V: 0.1 s later the dry signal is -2.5 V and the
    // echo still +2.3 V. The mix jumps from dry to wet there.
    engine = await tape({ time: 0.5, mix: 0 })
    const step = Float32Array.from({ length: 2 * SR }, (_, i) => (i < SR ? 2.5 : -2.5))
    before = play(engine, step.subarray(0, 1.1 * SR))
    engine.setControl(MIX, 1)
    out = withLast(before, play(engine, step.subarray(1.1 * SR)))
    expect(out[out.length - 1]).toBeLessThan(-2)
    expect(out[0]).toBeLessThan(-2)
    expect(maxStep(out.subarray(0, 0.1 * SR))).toBeLessThan(0.1)
  })

  // A NaN control goes back to its default: Mix 0.5 brings the dry signal
  // back while the 2 s echo is still on its way.
  it('puts a NaN control back to its default', async () => {
    const engine = await tape({ time: 1, mix: 1 })
    const xs = sineWave(440, 1)
    expect(span(play(engine, xs.subarray(0, 0.5 * SR)))).toBeLessThan(0.01)
    engine.setControl(MIX, NaN)
    const out = play(engine, xs.subarray(0.5 * SR))
    const half = span(out.subarray(0.2 * SR)) / span(xs)
    expect(half).toBeGreaterThan(0.45)
    expect(half).toBeLessThan(0.55)
    for (const c of [TIME, AGE, FEEDBACK]) {
      engine.setControl(c, NaN)
      const o = play(engine, xs)
      expect(o.every(Number.isFinite)).toBe(true)
      expect(span(o)).toBeGreaterThan(1)
      expect(shareAbove(o, 4.99)).toBeLessThan(0.01)
    }
  })

  it('ignores a NaN on IN1 and IN2', async () => {
    for (const jack of [IN1, IN2]) {
      const { engine } = await load(desc)
      engine.setSource(CV, 'audio', { wave: 2, pitch: 440, level: 5, mode: 0 })
      engine.setSource(jack, 'voltage', { volts: NaN })
      const out = render(engine, 1)
      expect(out.every(Number.isFinite)).toBe(true)
      expect(span(out.subarray(SR / 2))).toBeGreaterThan(1)
      expect(shareAbove(out, 4.9)).toBeLessThan(0.01)
    }
  })

  // The LED is steady on new tape and flickers with flutter and dropouts on
  // worn tape.
  it('flickers the LED with the tape age', async () => {
    for (const [age, lo, hi] of [
      [0, 0, 0.01],
      [1, 0.2, 1],
    ]) {
      const engine = await tape({ age })
      const lights = play(engine, new Float32Array(3 * SR)).lights.slice(100)
      expect(span(lights), `age ${age}`).toBeGreaterThanOrEqual(lo)
      expect(span(lights), `age ${age}`).toBeLessThanOrEqual(hi)
    }
  })
})

describe.runIf(modules.some((m) => m.slug === 'mod2-freeze'))('mod2-freeze behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-freeze')
  const [LENGTH, POSITION, MIX, MODE] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const MODE_SETTING = 0
  const [FORWARD, PINGPONG, HALF] = [0, 1, 2]

  // The laws, as the core's comments state them. Loop length: 5 ms at 0 to
  // 5.5 s at 1, exponential. The buffer holds floor(5.5 * fs) + 16 samples.
  // The seam crossfade is fixed at 30 ms and at most half the loop. Lengths
  // are whole samples. The window (loop + seam) slides back from the newest
  // audio by round(position * span) samples, span being what the buffer
  // holds beyond the window and 2 guard samples.
  const lenSec = (k) => 0.005 * 1100 ** k
  const loopSamples = (k, fs) => Math.round(lenSec(k) * fs)
  const seamSamples = (k, fs) => Math.round(Math.min(0.03 * fs, loopSamples(k, fs) / 2))
  const capOf = (fs) => Math.floor(5.5 * fs) + 16
  const offsetOf = (k, pos, fs) => Math.round(pos * (capOf(fs) - 2 - loopSamples(k, fs) - seamSamples(k, fs)))

  async function freeze({ length = 0.5, position = 0, mix = 1, mode = FORWARD, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(LENGTH, length)
    engine.setControl(POSITION, position)
    engine.setControl(MIX, mix)
    engine.setSetting(MODE_SETTING, mode)
    return engine
  }

  // Play signals of our own (volts) into the jacks, past the bench sources.
  // `cv` is an array; `in1` and `in2` are each an array, a number, or null
  // for 0 V. Returns the output.
  function play(engine, cv, in1 = null, in2 = null) {
    const out = new Float32Array(cv.length)
    const fill = (jack, src, i, n) => {
      const buf = engine.inputs[jack].buf
      if (src === null) buf.fill(0)
      else if (typeof src === 'number') buf.fill(src)
      else buf.set(src.subarray(i, i + n))
    }
    for (let i = 0; i < cv.length; i += BLOCK) {
      const n = Math.min(BLOCK, cv.length - i)
      engine.inputs[CV].buf.fill(0)
      engine.inputs[CV].buf.set(cv.subarray(i, i + n))
      fill(IN1, in1, i, n)
      fill(IN2, in2, i, n)
      engine.wm.wm_process(n)
      out.set(engine.outputs[0].buf.subarray(0, n), i)
    }
    return out
  }

  const silence = (fs, seconds) => new Float32Array(Math.round(seconds * fs))
  function sine(fs, seconds, freq, volts = 5) {
    const xs = new Float32Array(Math.round(seconds * fs))
    for (let i = 0; i < xs.length; i++) xs[i] = volts * Math.sin((2 * Math.PI * freq * i) / fs)
    return xs
  }

  // A ramp that the int16 buffer holds exactly: input sample n carries the
  // code (n % 30000) + 1000. The core stores trunc(v / 5 * 32767) and reads
  // code / 32768, so code + 0.5 goes in and the output in volts times
  // 32768 / 5 gives the code back.
  const codeOf = (n) => (n % 30000) + 1000
  function ramp(fs, seconds) {
    const xs = new Float32Array(Math.round(seconds * fs))
    for (let i = 0; i < xs.length; i++) xs[i] = ((codeOf(i) + 0.5) / 32767) * 5
    return xs
  }
  const codes = (out) => Array.from(out, (v) => (v * 32768) / 5)

  // Index in the codes `c` where the input samples n0, n0 + 1 and n0 + 2
  // follow each other, or -1.
  function findRun(c, n0) {
    for (let i = 0; i + 2 < c.length; i++)
      if ([0, 1, 2].every((k) => Math.abs(c[i + k] - codeOf(n0 + k)) < 0.01)) return i
    return -1
  }

  // The largest one-sample step.
  function maxStep(xs) {
    let m = 0
    for (let i = 1; i < xs.length; i++) m = Math.max(m, Math.abs(xs[i] - xs[i - 1]))
    return m
  }

  // A seeded generator: the bench noise uses Math.random.
  function seededNoise(n, volts, seed = 1) {
    let s = seed
    const xs = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0
      xs[i] = volts * ((s / 2 ** 32) * 2 - 1)
    }
    return xs
  }

  // Fill the buffer with a ramp for 6 s, freeze at the next sample, then
  // settle for 0.3 s (the live-to-frozen fade) with silence on the CV jack.
  // Returns F, the index of the first frozen sample.
  function freezeRamp(engine, fs) {
    const xs = ramp(fs, 6)
    play(engine, xs, 0)
    play(engine, silence(fs, 0.3), 10)
    return xs.length
  }

  it('starts with the audio source on the CV jack and the bench clock on IN1, in Forward', async () => {
    expect(initialSourceKind(desc.inputs.find((j) => j.index === CV))).toBe('audio')
    expect(initialSourceKind(desc.inputs.find((j) => j.index === IN1))).toBe('clock')
    expect(initialSourceKind(desc.inputs.find((j) => j.index === IN2))).toBe('off')
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([FORWARD])
  })

  it('does something audible on a fresh page: the bench clock freezes each half beat into an 82 ms loop', async () => {
    // At 120 BPM the clock is high for the first 0.25 s of each 0.5 s beat.
    // While high, the output loops the 82 ms (length 0.4) before the edge;
    // while low, it is the dry input.
    const { engine } = await load(desc)
    for (const j of desc.inputs) engine.setSource(j.index, initialSourceKind(j))
    const P = loopSamples(0.4, SR)
    const { outs, ins } = renderJacks(engine, 2)
    const out = outs[0]
    const input = ins[CV]
    expect(span(input)).toBeGreaterThan(1)
    // Beat 3 (1.0 to 1.5 s): frozen from 1.0 to 1.25 s (fully frozen from
    // 1.1 s, past the live-to-frozen fade), live from 1.25 s (fully live
    // from 1.4 s).
    const frozen = out.subarray(Math.round(1.1 * SR), Math.round(1.25 * SR))
    expect(span(frozen)).toBeGreaterThan(0.2)
    let worst = 0
    for (let i = 0; i + P < frozen.length; i++) worst = Math.max(worst, Math.abs(frozen[i] - frozen[i + P]))
    expect(worst).toBeLessThan(1e-3)
    // The frozen part is not the input.
    const inFrozen = input.subarray(Math.round(1.1 * SR), Math.round(1.25 * SR))
    expect(worstDiff(frozen, inFrozen)).toBeGreaterThan(0.2)
    const live = Math.round(1.4 * SR)
    expect(worstDiff(out.subarray(live, live + 4800), input.subarray(live, live + 4800))).toBeLessThan(1e-5)
  })

  it('passes the input through unchanged until the first freeze', async () => {
    const engine = await freeze()
    const xs = sine(SR, 0.5, 440, 4)
    const out = play(engine, xs)
    expect(span(xs)).toBeGreaterThan(7)
    expect(worstDiff(out, xs)).toBeLessThan(1e-5)
  })

  for (const sampleRate of [SR, 44100, 96000]) {
    it(`loops an exact copy of the slice before the freeze, round(5 ms * 1100 ** k * fs) samples long, at ${sampleRate} Hz`, async () => {
      // Length 0.5 is 165.8 ms: a fractional number of samples at each of
      // these rates, so a read between samples would give fractional codes.
      const engine = await freeze({ length: 0.5, sampleRate })
      const F = freezeRamp(engine, sampleRate)
      const L = loopSamples(0.5, sampleRate)
      const X = seamSamples(0.5, sampleRate)
      const out = play(engine, silence(sampleRate, (3 * L) / sampleRate), 10)
      const c = codes(out)
      // The period is exactly L samples.
      for (let i = 0; i + L < c.length; i++) expect(Math.abs(c[i] - c[i + L]) < 0.01, `i ${i}`).toBe(true)
      // The loop body is the input from F - 1 - L to F - 2 - X, one code per
      // sample in order, each a whole code (a read between two samples would
      // give a fraction); the seam blends in the X samples after it.
      const at = findRun(c, F - 1 - L)
      expect(at).toBeGreaterThanOrEqual(0)
      for (let j = 0; j < L - X; j++) expect(Math.abs(c[at + j] - codeOf(F - 1 - L + j)) < 0.01, `j ${j}`).toBe(true)
    })
  }

  for (const sampleRate of [SR, 192000]) {
    it(`slides the window back by round(position * span) samples, at ${sampleRate} Hz`, async () => {
      // At 192 kHz the buffer is 1,056,016 samples; position 1 reads its
      // oldest end.
      const length = 0.4
      for (const pos of [0, 0.25, 0.5, 1]) {
        const engine = await freeze({ length, position: pos, sampleRate })
        const F = freezeRamp(engine, sampleRate)
        const L = loopSamples(length, sampleRate)
        const X = seamSamples(length, sampleRate)
        const off = offsetOf(length, pos, sampleRate)
        const c = codes(play(engine, silence(sampleRate, (2 * L) / sampleRate), 10))
        const at = findRun(c, F - 1 - L - off)
        expect(at, `pos ${pos}`).toBeGreaterThanOrEqual(0)
        for (let j = 0; j < L - X; j += 97)
          expect(Math.abs(c[at + j] - codeOf(F - 1 - L - off + j)) < 0.01, `pos ${pos} j ${j}`).toBe(true)
      }
    }, 60_000)
  }

  it('bounces in Ping-pong: forward, then the same samples backward, period 2L', async () => {
    const engine = await freeze({ length: 0.5, mode: PINGPONG })
    freezeRamp(engine, SR)
    const L = loopSamples(0.5, SR)
    const c = codes(play(engine, silence(SR, (5 * L) / SR), 10))
    for (let i = 0; i + 2 * L < c.length; i++) expect(Math.abs(c[i] - c[i + 2 * L]) < 0.01, `i ${i}`).toBe(true)
    // Each step is +1 or -1 code, except at the two turnarounds, where the
    // output holds for one sample: no jump.
    let ups = 0
    let downs = 0
    for (let i = 1; i < 2 * L; i++) {
      const d = Math.round(c[i] - c[i - 1])
      expect(Math.abs(d) <= 1 || Math.abs(d) === 29999, `i ${i}`).toBe(true)
      if (d === 1) ups++
      if (d === -1) downs++
    }
    expect(Math.abs(ups - downs)).toBeLessThan(4)
    expect(ups + downs).toBeGreaterThan(2 * L - 8)
  })

  for (const sampleRate of [SR, 44100]) {
    it(`plays an octave down in Half-speed, and the loop takes twice as long, at ${sampleRate} Hz`, async () => {
      for (const mode of [FORWARD, HALF]) {
        const engine = await freeze({ length: 0.9, mode, sampleRate })
        play(engine, sine(sampleRate, 6, 440, 4), 0)
        const out = play(engine, silence(sampleRate, 1.5), 10)
        // 0.3 s into the freeze, 1 s inside the loop body (length 0.9 is
        // 2.75 s), away from the seam.
        const body = out.subarray(Math.round(0.3 * sampleRate), Math.round(1.3 * sampleRate))
        expect(span(body)).toBeGreaterThan(7)
        const want = mode === HALF ? 220 : 440
        expect(Math.abs(risingZeroCrossings(body) - want), `mode ${mode}`).toBeLessThanOrEqual(1)
      }
      const engine = await freeze({ length: 0.3, mode: HALF, sampleRate })
      freezeRamp(engine, sampleRate)
      const L = loopSamples(0.3, sampleRate)
      const c = codes(play(engine, silence(sampleRate, (5 * L) / sampleRate), 10))
      for (let i = 0; i + 2 * L < c.length; i++) expect(Math.abs(c[i] - c[i + 2 * L]) < 0.01, `i ${i}`).toBe(true)
    })
  }

  it('keeps the level across the seam with steady noise, and the steps of a looped sine at its own size', async () => {
    // Equal-power crossfade of uncorrelated noise: the power in the middle
    // third of the seam equals the power of the loop body. A linear
    // crossfade would dip 3 dB there. The read phase is 0 at the first
    // frozen sample, so sample i of the frozen output is at phase i % L.
    // Eight seeds, so that the 480 samples of one seam middle are not the
    // only ones counted.
    const L = loopSamples(0.5, SR)
    const X = seamSamples(0.5, SR)
    let seamPower = 0
    let bodyPower = 0
    let seamN = 0
    let bodyN = 0
    for (let seed = 1; seed <= 8; seed++) {
      const engine = await freeze({ length: 0.5 })
      play(engine, seededNoise(6 * SR, 2, seed), 0)
      const out = play(engine, silence(SR, (4 * L) / SR), 10)
      for (let i = L; i < out.length; i++) {
        const ph = i % L
        if (ph >= X / 3 && ph < (2 * X) / 3) {
          seamPower += out[i] * out[i]
          seamN++
        } else if (ph >= X) {
          bodyPower += out[i] * out[i]
          bodyN++
        }
      }
    }
    expect(bodyPower / bodyN).toBeGreaterThan(0.5)
    const db = 10 * Math.log10(seamPower / seamN / (bodyPower / bodyN))
    expect(Math.abs(db)).toBeLessThan(1)

    // 220 Hz in a 165.8 ms loop is 36.5 cycles: the seam meets the sine in
    // antiphase, the worst case. 100 loops, no step beyond 1.5 times the
    // sine's own.
    const e2 = await freeze({ length: 0.5 })
    const s = sine(SR, 6, 220, 4)
    play(e2, s, 0)
    const looped = play(e2, silence(SR, (100 * L) / SR + 0.3), 10).subarray(Math.round(0.3 * SR))
    expect(span(looped)).toBeGreaterThan(7)
    expect(maxStep(looped)).toBeLessThan(1.5 * maxStep(s))
  }, 60_000)

  for (const sampleRate of [SR, 96000]) {
    it(`keeps the window inside the buffer at full length (5.5 s less the seam), at ${sampleRate} Hz`, async () => {
      // A slow ramp from -4 V to +4 V over 6 s. If the window's head wrapped
      // onto the newest audio, the loop would jump by about 7 V once a pass.
      const engine = await freeze({ length: 1, sampleRate })
      const n = 6 * sampleRate
      const xs = new Float32Array(n)
      for (let i = 0; i < n; i++) xs[i] = -4 + (8 * i) / n
      play(engine, xs, 0)
      // Skip the first 0.3 s: the CV jack drops from +4 V to 0 V at the
      // freeze, and the live-to-frozen fade carries that step.
      const out = play(engine, silence(sampleRate, 11.5), 10).subarray(Math.round(0.3 * sampleRate))
      expect(span(out)).toBeGreaterThan(6)
      // The seam blends the newest (+4 V) into the oldest (-3.3 V) over
      // 30 ms: steps of about 7.3 V * (pi / 2) / X.
      expect(maxStep(out)).toBeLessThan(0.05)
    }, 60_000)
  }

  it('re-captures the whole window on an IN2 edge, and swaps loops without a click', async () => {
    // Old audio +2 V, new audio -2 V. After the re-capture every loop
    // sample is the new audio, seam included. A hard swap would step 4 V.
    const engine = await freeze({ length: 0.5 })
    const L = loopSamples(0.5, SR)
    const plus = new Float32Array(6 * SR).fill(2)
    play(engine, plus, 0)
    const minus = new Float32Array(Math.round(0.3 * SR)).fill(-2)
    const held = play(engine, minus, 10)
    expect(held.subarray(held.length - 100).every((v) => Math.abs(v - 2) < 0.01)).toBe(true)
    const trig = new Float32Array(Math.round(1 * SR))
    for (let i = 0; i < 480; i++) trig[i] = 10
    const out = play(engine, new Float32Array(trig.length).fill(-2), 10, trig)
    expect(maxStep(out)).toBeLessThan(0.05)
    const after = play(engine, new Float32Array(3 * L).fill(-2), 10)
    expect(Math.max(...after)).toBeLessThan(-1.99)
  })

  it('re-captures on each beat with the bench clock on IN2 at 120 BPM', async () => {
    // IN1 is held high from sample 0, so the buffer freezes empty and the
    // loop is silent once the live-to-frozen fade is over. The clock is high
    // at sample 0, which is no edge; its first edge comes at 0.5 s and grabs
    // the plucked audio source.
    const { engine } = await load(desc)
    engine.setSource(CV, 'audio')
    engine.setSource(IN1, 'voltage', { volts: 10 })
    engine.setSource(IN2, 'clock', { width: 50 })
    const { outs, ins } = renderJacks(engine, 2)
    expect(span(ins[CV])).toBeGreaterThan(1)
    expect(span(outs[0].subarray(Math.round(0.2 * SR), Math.round(0.5 * SR)))).toBeLessThan(1e-3)
    expect(span(outs[0].subarray(Math.round(1.0 * SR)))).toBeGreaterThan(0.3)
    // With IN2 off the loop stays silent.
    const { engine: e2 } = await load(desc)
    e2.setSource(CV, 'audio')
    e2.setSource(IN1, 'voltage', { volts: 10 })
    expect(span(render(e2, 2).subarray(Math.round(0.2 * SR)))).toBeLessThan(1e-3)
  })

  it('goes into and out of freeze with no step beyond 1.6 times the signal’s own', async () => {
    // A 220 Hz sine at 2 V; the gate toggles every 0.5 s. Leaving freeze,
    // the old loop fades out at its own pitch (a trailing read ran it an
    // octave up, with steps near 2.9 times the sine's). The buffer does not
    // record while frozen, so each window (loop + 30 ms seam) must fit in
    // one 0.5 s live stretch; a longer one would splice two stretches.
    for (const length of [0.3, 0.5, 0.6]) {
      const engine = await freeze({ length })
      const xs = sine(SR, 8, 220, 2)
      const gate = new Float32Array(xs.length)
      const half = Math.round(0.5 * SR)
      for (let i = 0; i < gate.length; i++) gate[i] = Math.floor(i / half) % 2 === 1 ? 10 : 0
      const out = play(engine, xs, gate)
      const tail = out.subarray(6 * SR)
      expect(span(tail)).toBeGreaterThan(3.5)
      expect(maxStep(tail), `length ${length}`).toBeLessThan(1.6 * maxStep(xs))
    }
  })

  it('blends live and frozen by the Mix knob: out = (1 - mix) * live + mix * loop', async () => {
    // The frozen loop is 2 V DC. Length 0.7 is a 0.68 s loop; the first pass
    // from 0.3 s (past the live-to-frozen fade) to its end is loop body. The
    // seam would not do: there the equal-power crossfade of DC with itself
    // rises to 1.41 times.
    for (const mix of [0, 0.25, 0.5, 1]) {
      const engine = await freeze({ length: 0.7, mix })
      play(engine, new Float32Array(6 * SR).fill(2), 0)
      const live = sine(SR, 1, 440, 1)
      const body = [Math.round(0.3 * SR), loopSamples(0.7, SR)]
      const out = play(engine, live, 10).subarray(...body)
      const liveTail = live.subarray(...body)
      expect(Math.abs(mean(out) - 2 * mix), `mix ${mix}`).toBeLessThan(0.01)
      const amp = Math.sqrt(powerAt(out, 440, SR) / powerAt(liveTail, 440, SR))
      expect(Math.abs(amp - (1 - mix)), `mix ${mix}`).toBeLessThan(0.02)
    }
  })

  it('steps the mode with the button, and the Playback setting shares the same state', async () => {
    const engine = await freeze()
    // Straight to the wasm: play() runs wm_process, not the engine's block,
    // so the engine's press-holding rule would never release the button.
    const press = () => {
      engine.wm.wm_set_control(MODE, 1)
      play(engine, silence(SR, BLOCK / SR))
      engine.wm.wm_set_control(MODE, 0)
      play(engine, silence(SR, BLOCK / SR))
    }
    expect(engine.settings()).toEqual([FORWARD])
    // A Rack BooleanTrigger starts unset, so a button that is down on the
    // first block gives no edge: run one block first, as the page does.
    play(engine, silence(SR, BLOCK / SR))
    press()
    expect(engine.settings()).toEqual([PINGPONG])
    press()
    expect(engine.settings()).toEqual([HALF])
    press()
    expect(engine.settings()).toEqual([FORWARD])
    engine.setSetting(MODE_SETTING, HALF)
    press()
    expect(engine.settings()).toEqual([FORWARD])
    // The setting changes what plays: Half-speed doubles the period.
    engine.setSetting(MODE_SETTING, HALF)
    freezeRamp(engine, SR)
    const L = loopSamples(0.5, SR)
    const c = codes(play(engine, silence(SR, (5 * L) / SR), 10))
    let worst = 0
    for (let i = 0; i + L < c.length; i++) worst = Math.max(worst, Math.abs(c[i] - c[i + L]))
    expect(worst).toBeGreaterThan(100)
  })

  it('holds a frozen loop unchanged for 10 minutes', async () => {
    const engine = await freeze({ length: 0.5 })
    play(engine, seededNoise(6 * SR, 2, 7), 0)
    const L = loopSamples(0.5, SR)
    const a = play(engine, silence(SR, 0.3 + (2 * L) / SR), 10).subarray(Math.round(0.3 * SR))
    expect(span(a)).toBeGreaterThan(2)
    // runSilent keeps the last block's inputs: CV 0 V and IN1 10 V.
    runSilent(engine, 600)
    const b = play(engine, silence(SR, (3 * L) / SR), 10)
    // Same samples at some offset within one period.
    let best = Infinity
    for (let lag = 0; lag < L; lag++) {
      let d = 0
      for (let i = 0; i < 2000 && d < best; i++) d = Math.max(d, Math.abs(a[i] - b[i + lag]))
      best = Math.min(best, d)
    }
    expect(best).toBeLessThan(1e-6)
  }, 60_000)

  it('returns to whole samples in Forward and Ping-pong after an odd number of Half-speed samples', async () => {
    // Half-speed steps the read by half a sample. After an odd number of its
    // samples the read sits between two samples; Forward and Ping-pong must
    // drop that half, or they play interpolated, dull audio until the next
    // freeze.
    const engine = await freeze({ length: 0.5 })
    freezeRamp(engine, SR)
    const L = loopSamples(0.5, SR)
    const X = seamSamples(0.5, SR)
    const fractional = (c) => c.filter((v) => Math.abs(v - Math.round(v)) > 0.01).length
    engine.setSetting(MODE_SETTING, HALF)
    play(engine, silence(SR, 12345 / SR), 10)
    engine.setSetting(MODE_SETTING, FORWARD)
    // Forward: only the seam blends two samples, X of every L.
    const fwd = codes(play(engine, silence(SR, (3 * L) / SR), 10))
    expect(fractional(fwd)).toBeLessThanOrEqual(3 * X + 2)
    expect(fractional(fwd)).toBeGreaterThan(0)
    // Ping-pong has no seam: every sample is whole.
    engine.setSetting(MODE_SETTING, PINGPONG)
    const pp = codes(play(engine, silence(SR, (3 * L) / SR), 10))
    expect(span(pp)).toBeGreaterThan(1000)
    expect(fractional(pp)).toBe(0)
  })

  // With silence in, a released freeze must fade out and leave no residue:
  // the output ends equal to the silent input. The old core passed this too;
  // it guards against a fade or a loop read that never lets go, not one of
  // the fixes.
  it('ends at exactly 0 V in silence after a freeze is released', async () => {
    const engine = await freeze()
    play(engine, sine(SR, 6, 220, 4), 0)
    play(engine, sine(SR, 0.5, 220, 4), 10)
    const out = play(engine, silence(SR, 1.5), 0)
    expect(span(out)).toBeGreaterThan(1)
    expect(out.subarray(out.length - 4800).every((v) => v === 0)).toBe(true)
  })

  it('plays on after a NaN on IN1, IN2 or the CV jack while frozen, in each mode', async () => {
    // 2 V: 220 Hz in a 41 ms loop meets itself in phase at the seam, where
    // the equal-power crossfade raises it by up to 3 dB.
    for (const mode of [FORWARD, PINGPONG, HALF]) {
      for (const jack of [IN1, IN2, CV]) {
        const engine = await freeze({ length: 0.3, mode })
        play(engine, sine(SR, 6, 220, 2), 0)
        play(engine, silence(SR, 0.3), 10)
        const bad = silence(SR, 0.01).fill(NaN)
        if (jack === CV) play(engine, bad, 10)
        else if (jack === IN1) play(engine, silence(SR, 0.01), bad)
        else play(engine, silence(SR, 0.01), 10, bad)
        const out = play(engine, silence(SR, 1), 10)
        expect(out.every(Number.isFinite), `mode ${mode} jack ${jack}`).toBe(true)
        expect(span(out), `mode ${mode} jack ${jack}`).toBeGreaterThan(3.5)
        expect(shareAbove(out, 4.99), `mode ${mode} jack ${jack}`).toBeLessThan(0.01)
        expect(engine.lights().every(Number.isFinite)).toBe(true)
      }
    }
  })

  it('puts a NaN Length back to 0.4 (an 82 ms loop) and a NaN Mix back to 1', async () => {
    const engine = await freeze({ length: 0.9, mix: 0.2 })
    engine.wm.wm_set_control(LENGTH, NaN)
    engine.wm.wm_set_control(MIX, NaN)
    freezeRamp(engine, SR)
    const L = loopSamples(0.4, SR)
    const out = play(engine, silence(SR, (3 * L) / SR), 10)
    const c = codes(out)
    for (let i = 0; i + L < c.length; i++) expect(Math.abs(c[i] - c[i + L]) < 0.01, `i ${i}`).toBe(true)
    // Mix 1: the output is all loop, so it never falls to the silent input.
    expect(Math.min(...c)).toBeGreaterThan(900)
  })

  // The core also clamps a NaN control (the glue already puts one back to
  // its default, so no test here can reach that path), and it snaps the
  // position and mix smoothers to their targets, which ended subnormal
  // after 60 s at 0 before the fix. With steady controls the snap changes
  // no output sample, so no test here can see it.
})

describe.runIf(modules.some((m) => m.slug === 'mod2-reverse-delay'))('mod2-reverse-delay behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-reverse-delay')
  const [TIME, FEEDBACK, MIX, MODE] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const [MODE_SETTING, SWELL_SETTING] = [0, 1]
  const [REVERSE, ALTERNATING, OCTAVE] = [0, 1, 2]

  // The control laws, as the core's comments state them. The chunk is
  // 0.1 * 20 ** knob seconds and the feedback is 0.95 * knob. With a clock
  // on IN1, the knob picks one of eight ratios of the clock period, and the
  // chunk stays inside 0.1 to 2 s. A new grain starts every half chunk
  // (every quarter chunk in Octave-up, where a grain lives half as long).
  const chunkSec = (knob) => 0.1 * 20 ** knob
  const RATIOS = [1 / 4, 1 / 3, 1 / 2, 2 / 3, 3 / 4, 1, 3 / 2, 2]
  const ratioOf = (knob) => RATIOS[Math.floor(knob * 7.999)]
  const feedbackOf = (knob) => 0.95 * knob

  // swell is the Swell setting's step: 0 to 20, each 5 %.
  async function revDelay({ time = 0.5, feedback = 0, mix = 1, mode = REVERSE, swell = 7, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(TIME, time)
    engine.setControl(FEEDBACK, feedback)
    engine.setControl(MIX, mix)
    engine.setSetting(MODE_SETTING, mode)
    engine.setSetting(SWELL_SETTING, swell)
    return engine
  }

  // Play signals of our own (volts) into the jacks, past the bench sources.
  // A jack with no signal gets 0 V. Returns the output and the LED after
  // each block.
  function play(engine, cv, { clock = null, flip = null } = {}) {
    const out = new Float32Array(cv.length)
    const lights = []
    for (let i = 0; i < cv.length; i += BLOCK) {
      const n = Math.min(BLOCK, cv.length - i)
      for (const [jack, xs] of [
        [CV, cv],
        [IN1, clock],
        [IN2, flip],
      ]) {
        engine.inputs[jack].buf.fill(0)
        if (xs) engine.inputs[jack].buf.set(xs.subarray(i, i + n))
      }
      engine.wm.wm_process(n)
      out.set(engine.outputs[0].buf.subarray(0, n), i)
      lights.push(engine.lights()[0])
    }
    out.lights = lights
    return out
  }

  // Press and release the Mode button. The bench holds a press for one
  // block of its own process(), so the press goes through it.
  function press(engine) {
    engine.setControl(MODE, 1)
    renderJacks(engine, BLOCK / engine.transport.sampleRate)
    engine.setControl(MODE, 0)
    renderJacks(engine, BLOCK / engine.transport.sampleRate)
  }

  // Silence with a click of `volts` at each sample index in `at`.
  function clicks(sampleRate, seconds, at, volts = 2.5) {
    const xs = new Float32Array(Math.round(seconds * sampleRate))
    for (const [i, v] of at) xs[i] = v ?? volts
    return xs
  }

  const steady = (volts, seconds, sampleRate = SR) => new Float32Array(Math.round(seconds * sampleRate)).fill(volts)

  const sineWave = (hz, seconds, sampleRate = SR, volts = 1) =>
    Float32Array.from(
      { length: Math.round(seconds * sampleRate) },
      (_, i) => volts * Math.sin((2 * Math.PI * hz * i) / sampleRate),
    )

  // Noise from a fixed seed, so a test gives the same result on each run.
  function seededNoise(n, volts, seed = 1) {
    let s = seed
    return Float32Array.from({ length: n }, () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0
      return volts * ((s / 2 ** 32) * 2 - 1)
    })
  }

  // A clock of our own: a 10 V pulse 1 ms long at each time in `times`.
  function pulses(sampleRate, seconds, times) {
    const xs = new Float32Array(Math.round(seconds * sampleRate))
    for (const t of times)
      xs.fill(10, Math.round(t * sampleRate), Math.round(t * sampleRate) + Math.round(sampleRate / 1000))
    return xs
  }

  // The echoes of clicks: each run of samples above `thr` volts, closer
  // than 1 ms together, counts as one echo at its largest sample.
  function echoes(out, thr = 0.2) {
    const found = []
    for (let i = 0; i < out.length; i++) {
      if (Math.abs(out[i]) < thr) continue
      const last = found.at(-1)
      if (last && i - last.end < 48) {
        last.end = i
        if (Math.abs(out[i]) > Math.abs(last.v)) Object.assign(last, { i, v: out[i] })
      } else found.push({ i, v: out[i], end: i })
    }
    return found
  }

  // The time between grain starts, from the LED. The LED follows the newest
  // grain from 0 up to 0.5, so it falls at each new grain.
  function grainHopSeconds(lights, sampleRate, fromSecond) {
    const from = Math.ceil((fromSecond * sampleRate) / BLOCK)
    const drops = []
    for (let b = from + 1; b < lights.length; b++) if (lights[b] < lights[b - 1] - 0.2) drops.push(b)
    expect(drops.length).toBeGreaterThan(3)
    return (((drops.at(-1) - drops[0]) / (drops.length - 1)) * BLOCK) / sampleRate
  }

  // The pitch inside the grains: the median time between rising zero
  // crossings, each found to a fraction of a sample. Each grain starts
  // the tone at a new phase, which splits its spectrum into lines one
  // grain rate apart, so the strongest line is not the pitch. The median
  // skips the few periods that a phase jump between grains disturbs.
  function grainPitchHz(xs, sampleRate) {
    const at = []
    for (let i = 1; i < xs.length; i++)
      if (xs[i - 1] < 0 && xs[i] >= 0) at.push(i - 1 + -xs[i - 1] / (xs[i] - xs[i - 1]))
    const periods = at.slice(1).map((t, k) => t - at[k])
    periods.sort((a, b) => a - b)
    return sampleRate / periods[Math.floor(periods.length / 2)]
  }

  const cents = (hz, ref) => 1200 * Math.log2(hz / ref)
  const rmsOf = (xs) => Math.sqrt(xs.reduce((a, v) => a + v * v, 0) / xs.length)

  // Where a reversed grain plays a click back. A grain that starts at
  // sample t0 plays the input from t0 - a + 1 at t0 + a, so a click at
  // sample c comes back at 2 * t0 + 1 - c. Grains start at sample 0 and
  // then every half chunk, rounded up to a whole sample.
  const grainStart = (k, chunkSamples) => k * Math.ceil(chunkSamples / 2)

  it('starts with the audio source on the CV jack, nothing on IN1 or IN2, at Reverse and 35 % swell', async () => {
    const jack = (i) => desc.inputs.find((j) => j.index === i)
    expect(initialSourceKind(jack(CV))).toBe('audio')
    expect(initialSourceKind(jack(IN1))).toBe('off')
    expect(initialSourceKind(jack(IN2))).toBe('off')
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([REVERSE, 7])
  })

  // A click a quarter chunk in is inside two reversed grains: the ones that
  // start a half chunk and a whole chunk in. So it comes back twice, one
  // chunk apart, and then never again with no feedback.
  for (const sampleRate of [SR, 44100]) {
    it(`plays a click back reversed at the chunk 0.1 * 20 ** knob s, at ${sampleRate} Hz`, async () => {
      for (const knob of [0, 0.25, 0.5, 0.75]) {
        const L = chunkSec(knob) * sampleRate
        const c = Math.round(L / 4)
        const engine = await revDelay({ time: knob, sampleRate })
        const out = play(engine, clicks(sampleRate, (2.5 * L) / sampleRate, [[c]]))
        const found = echoes(out.subarray(c + 1))
        expect(found.length, `knob ${knob}`).toBe(2)
        for (const [n, k] of [
          [0, 1],
          [1, 2],
        ]) {
          const want = 2 * grainStart(k, L) + 1 - c
          expect(Math.abs(found[n].i + c + 1 - want), `knob ${knob} echo ${n}`).toBeLessThanOrEqual(1)
          expect(found[n].v, `knob ${knob} echo ${n}`).toBeGreaterThan(0.3)
        }
      }
    })
  }

  // A reversed grain reads up to two chunks behind the write head, so a
  // 2 s chunk needs a 4 s buffer: 1.5 MB at 192 kHz.
  it('fits the full 2 s chunk at 192 kHz', async () => {
    const sampleRate = 192000
    const L = chunkSec(1) * sampleRate
    const c = Math.round(L / 4)
    const engine = await revDelay({ time: 1, sampleRate })
    const out = play(engine, clicks(sampleRate, 4.2, [[c]]))
    const found = echoes(out.subarray(c + 1))
    expect(found.length).toBe(2)
    expect(Math.abs(found[0].i + c + 1 - (2 * grainStart(1, L) + 1 - c))).toBeLessThanOrEqual(1)
    expect(Math.abs(found[1].i + c + 1 - (2 * grainStart(2, L) + 1 - c))).toBeLessThanOrEqual(1)
  })

  // A pair of clicks, + then - 5 ms later. A reversed echo plays - first;
  // a forward echo (Alternating, or with IN2 high) keeps + first. The pair
  // starts a quarter chunk in. In Alternating the first grain is reversed
  // and the second forward, so the pair comes back forward after 5/4 chunk
  // (one chunk of plain delay, in the grain that starts at 1/2 chunk) and
  // reversed after 7/4 chunk (in the grain that starts at 1 chunk). With IN2
  // high every grain is forward, and both grains that hold the pair play it
  // at 5/4 chunk.
  it('reverses the order of a click pair in Reverse, alternates in Alternating, and keeps it with IN2 high', async () => {
    const knob = 0.5
    const L = chunkSec(knob) * SR
    const c = Math.round(L / 4)
    const gap = Math.round(0.005 * SR)
    const input = clicks(SR, (2.2 * L) / SR, [
      [c, 2.5],
      [c + gap, -2.5],
    ])
    const pairs = (out) => {
      const found = echoes(out.subarray(c + gap + 1))
      expect(found.length % 2).toBe(0)
      const result = []
      for (let n = 0; n < found.length; n += 2) {
        expect(found[n + 1].i - found[n].i).toBe(gap)
        // The middle of the pair, in chunks from the start.
        const middle = (found[n].i + found[n + 1].i) / 2 + c + gap + 1
        result.push({ at: middle / L, firstSign: Math.sign(found[n].v) })
      }
      return result
    }

    const rev = pairs(play(await revDelay({ time: knob }), input))
    expect(rev.length).toBe(2)
    expect(rev.map((p) => p.firstSign)).toEqual([-1, -1])
    expect(rev[0].at).toBeCloseTo(0.75, 1)
    expect(rev[1].at).toBeCloseTo(1.75, 1)

    const alt = pairs(play(await revDelay({ time: knob, mode: ALTERNATING }), input))
    expect(alt.length).toBe(2)
    expect(alt.map((p) => p.firstSign)).toEqual([1, -1])
    expect(alt[0].at).toBeCloseTo(1.25, 1)
    expect(alt[1].at).toBeCloseTo(1.75, 1)

    const high = new Float32Array(input.length).fill(5)
    const flip = pairs(play(await revDelay({ time: knob }), input, { flip: high }))
    expect(flip.length).toBe(1)
    expect(flip[0].firstSign).toBe(1)
    expect(flip[0].at).toBeCloseTo(1.25, 1)
  })

  // The first grain after a reset must start alone. The core used to start
  // two identical grains on the first sample in Reverse, and the pair
  // outweighed the next grain: the first echo of a click came back at 0.64
  // of the level of the same echo two chunks later. (In Alternating the
  // pair was a forward and a reversed grain that both read the silence
  // before the start, so it changed nothing that a test can hear.)
  it('plays the first echo after a reset as loud as the same echo two chunks later', async () => {
    for (const mode of [REVERSE]) {
      const L = chunkSec(0.5) * SR
      const c = Math.round(L / 4)
      const c2 = c + 2 * Math.ceil(L / 2) * 2
      const engine = await revDelay({ mode })
      const found = echoes(play(engine, clicks(SR, (c2 + 2 * L) / SR, [[c], [c2]])))
      // Skip the dry clicks (mix 1 has none) and pair each click with the
      // echo that comes 3/4 chunk later.
      const near = (t) => found.find((e) => Math.abs(e.i - t) < 8)
      const first = near(2 * grainStart(1, L) + 1 - c)
      const later = near(2 * grainStart(5, L) + 1 - c2)
      expect(first, `mode ${mode}`).toBeDefined()
      expect(later, `mode ${mode}`).toBeDefined()
      expect(first.v / later.v, `mode ${mode}`).toBeGreaterThan(0.95)
      expect(first.v / later.v, `mode ${mode}`).toBeLessThan(1.05)
    }
  })

  // Octave-up reads each grain at twice the speed: one octave up, 1200
  // cents. Reverse keeps the pitch.
  for (const sampleRate of [SR, 44100]) {
    it(`plays a 440 Hz sine at 880 Hz in Octave-up and at 440 Hz in Reverse, at ${sampleRate} Hz`, async () => {
      for (const [mode, want] of [
        [OCTAVE, 880],
        [REVERSE, 440],
      ]) {
        const engine = await revDelay({ mode, swell: 0, sampleRate })
        const out = play(engine, sineWave(440, 2, sampleRate))
        const tail = out.subarray(Math.round(0.5 * sampleRate))
        expect(span(tail)).toBeGreaterThan(1)
        const c = cents(grainPitchHz(tail, sampleRate), want)
        expect(Math.abs(c), `mode ${mode}: ${c.toFixed(2)} cents`).toBeLessThan(3)
      }
    })
  }

  // A steady voltage in, mix 1: each grain reads the same value, so the
  // loop holds w = in + fb * w, and the output settles at in / (1 - fb)
  // with fb = 0.95 * knob. The input is small, so the soft limiter in the
  // write path stays linear.
  for (const sampleRate of [SR, 44100]) {
    it(`settles a steady input at in / (1 - 0.95 * knob) with feedback, at ${sampleRate} Hz`, async () => {
      for (const knob of [0, 0.5, 0.75]) {
        const engine = await revDelay({ time: 0, feedback: knob, sampleRate })
        const out = play(engine, steady(0.1, 4, sampleRate))
        const got = mean(out.subarray(Math.round(3.5 * sampleRate)))
        const want = 0.1 / (1 - feedbackOf(knob))
        expect(Math.abs(got / want - 1), `knob ${knob}: ${got}`).toBeLessThan(0.03)
      }
    })
  }

  // out = in + (wet - in) * mix, with the wet signal settled at
  // in / (1 - fb) as above.
  it('mixes the dry input with the wet signal linearly', async () => {
    const wet = 0.1 / (1 - feedbackOf(0.5))
    for (const mix of [0, 0.5, 1]) {
      const engine = await revDelay({ time: 0, feedback: 0.5, mix })
      const out = play(engine, steady(0.1, 4))
      const got = mean(out.subarray(Math.round(3.5 * SR)))
      const want = 0.1 + (wet - 0.1) * mix
      expect(Math.abs(got / want - 1), `mix ${mix}: ${got}`).toBeLessThan(0.03)
    }
    // At mix 0 the output is the input, sample for sample.
    const engine = await revDelay({ mix: 0, feedback: 1 })
    const xs = seededNoise(SR, 2)
    expect(worstDiff(play(engine, xs), xs)).toBeLessThan(1e-6)
  })

  // At the top of the feedback knob (0.95) the loop stays below the
  // output clamp: the write path's soft limiter and the int16 buffer hold
  // it. A burst of loud noise and then 10 s of silence: the tail is still
  // moving, inside +/-5 V and off the clamp.
  it('stays bounded and moving for 10 s at full feedback, in each mode', async () => {
    for (const mode of [REVERSE, ALTERNATING, OCTAVE]) {
      const engine = await revDelay({ feedback: 1, mode })
      const xs = new Float32Array(10 * SR)
      xs.set(seededNoise(2 * SR, 5))
      const out = play(engine, xs)
      expect(out.every(Number.isFinite), `mode ${mode}`).toBe(true)
      expect(shareAbove(out, 4.9), `mode ${mode}`).toBeLessThan(0.01)
      expect(span(out.subarray(2 * SR, 3 * SR)), `mode ${mode}`).toBeGreaterThan(1)
      expect(rmsOf(out.subarray(9 * SR)), `mode ${mode}`).toBeGreaterThan(0)
    }
    // A loud steady input does not run away either.
    const engine = await revDelay({ feedback: 1 })
    const out = play(engine, seededNoise(10 * SR, 5))
    expect(shareAbove(out, 4.9)).toBeLessThan(0.01)
    expect(span(out.subarray(9 * SR))).toBeGreaterThan(1)
  })

  // With no feedback, a grain only holds what came in during the last two
  // chunks, so the output is exactly 0 V two chunks after the input stops.
  // With full feedback, the int16 buffer ends the tail: a click with a
  // 0.2 s chunk is silent after 15 s at the hardware rate (the core's
  // comment).
  it('ends in exactly 0 V after the input stops', async () => {
    const L = chunkSec(0.5)
    const none = await revDelay({ feedback: 0 })
    const xs = new Float32Array(Math.round((1 + 2 * L + 0.5) * SR))
    xs.set(seededNoise(SR, 3))
    const out = play(none, xs)
    expect(span(out.subarray(0, SR))).toBeGreaterThan(1)
    expect(out.subarray(Math.round((1 + 2 * L + 0.05) * SR)).every((v) => v === 0)).toBe(true)

    const knob = Math.log(2) / Math.log(20) // a 0.2 s chunk
    const full = await revDelay({ time: knob, feedback: 1 })
    const tail = play(full, clicks(SR, 30, [[100]]))
    expect(rmsOf(tail.subarray(4 * SR, 5 * SR))).toBeGreaterThan(1e-4)
    expect(tail.subarray(25 * SR).every((v) => v === 0)).toBe(true)
  })

  // The feedback low-pass has the hardware's cutoff at every rate. It was
  // a coefficient of 2 pi 4000 / fs, which put the cutoff at 6.8 kHz on the
  // hardware and at 4 kHz at 96 kHz: a 5 kHz tail at 96 kHz fell 8.9 dB
  // further in 3 s than on the hardware.
  it('gives a 5 kHz feedback tail the same fall at 48 kHz and 96 kHz as at the hardware rate', async () => {
    const fall = async (sampleRate) => {
      const engine = await revDelay({ feedback: 1, sampleRate })
      const xs = new Float32Array(4 * sampleRate)
      xs.set(sineWave(5000, 0.2, sampleRate, 2.5))
      const out = play(engine, xs)
      const window = (a, b) => rmsOf(out.subarray(Math.round(a * sampleRate), Math.round(b * sampleRate)))
      expect(window(0.5, 1)).toBeGreaterThan(0.1)
      return 20 * Math.log10(window(3.5, 4) / window(0.5, 1))
    }
    const hardware = await fall(36621)
    for (const sampleRate of [SR, 96000]) {
      const got = await fall(sampleRate)
      expect(
        Math.abs(got - hardware),
        `${sampleRate} Hz: ${got.toFixed(2)} dB, hardware ${hardware.toFixed(2)} dB`,
      ).toBeLessThan(3)
    }
  })

  // The swell shapes the blend between the two grains that overlap. A
  // higher swell makes them share the output more evenly over a hop, so two
  // grains of noise, which do not add in phase, lose less level.
  it('raises the level of steady noise with the swell setting', async () => {
    const level = async (swell) => {
      const engine = await revDelay({ swell })
      const xs = seededNoise(6 * SR, 1.5)
      const out = play(engine, xs)
      return 20 * Math.log10(rmsOf(out.subarray(SR)) / rmsOf(xs.subarray(SR)))
    }
    const low = await level(0)
    const high = await level(20)
    expect(low).toBeLessThan(-1)
    expect(high - low).toBeGreaterThan(0.6)
  })

  it('steps the mode with the button, and the Mode setting picks it directly', async () => {
    const { engine } = await load(desc)
    // One block with the button up first: the button's trigger has no state
    // before its first block.
    renderJacks(engine, BLOCK / SR)
    const seen = [engine.settings()[MODE_SETTING]]
    for (let n = 0; n < 3; n++) {
      press(engine)
      seen.push(engine.settings()[MODE_SETTING])
    }
    expect(seen).toEqual([REVERSE, ALTERNATING, OCTAVE, REVERSE])
    engine.setSetting(MODE_SETTING, OCTAVE)
    press(engine)
    expect(engine.settings()[MODE_SETTING]).toBe(REVERSE)
  })

  it('ramps the LED from 0 to 0.5 across each half chunk, the time between grains', async () => {
    for (const knob of [0, 0.5]) {
      const engine = await revDelay({ time: knob })
      const out = play(engine, seededNoise(3 * SR, 1))
      const tail = out.lights.slice(Math.round(SR / BLOCK))
      expect(Math.max(...tail)).toBeGreaterThan(0.45)
      expect(Math.max(...tail)).toBeLessThan(0.55)
      expect(Math.min(...tail)).toBeLessThan(0.05)
      const hop = grainHopSeconds(out.lights, SR, 0.5)
      expect(Math.abs(hop / (chunkSec(knob) / 2) - 1), `knob ${knob}`).toBeLessThan(0.02)
    }
  })

  // The bench clock at 120 BPM is 2 Hz. Its first edge is at sample 0,
  // where the trigger has no low state yet, so the edges at 0.5 s and 1 s
  // measure the first period. The middle of the knob is the ratio 2/3, so
  // the chunk is 1/3 s.
  it('locks the chunk to 2/3 of the bench clock period at 120 BPM', async () => {
    const engine = await revDelay({ time: 0.5 })
    engine.setSource(IN1, 'clock')
    engine.setSource(CV, 'audio', { wave: 3, pitch: 110, level: 2, mode: 0 })
    const lights = []
    for (let b = 0; b < Math.ceil((4 * SR) / BLOCK); b++) {
      engine.process()
      lights.push(engine.lights()[0])
    }
    const hop = grainHopSeconds(lights, SR, 1.5)
    expect(Math.abs(hop / (0.5 * ratioOf(0.5) * 0.5) - 1)).toBeLessThan(0.02)
  })

  it('sets the chunk to the knob ratio of the clock period, inside 0.1 to 2 s', async () => {
    for (const [period, knob] of [
      [0.6, 0],
      [0.6, 0.3],
      [0.6, 1],
      [1.5, 1],
      [0.2, 0],
    ]) {
      const engine = await revDelay({ time: knob })
      const times = Array.from({ length: Math.floor(9 / period) }, (_, k) => 0.01 + k * period)
      const out = play(engine, seededNoise(9 * SR, 1), { clock: pulses(SR, 9, times) })
      const want = Math.min(2, Math.max(0.1, period * ratioOf(knob)))
      const hop = grainHopSeconds(out.lights, SR, 2)
      expect(Math.abs(hop / (want / 2) - 1), `period ${period} knob ${knob}`).toBeLessThan(0.02)
    }
  })

  // The firmware's rule: the clock leads while its last edge is younger
  // than 4 periods and younger than 2 s. Two edges further apart than 2 s
  // are not a clock.
  it('goes back to the knob when the clock stops, and ignores edges more than 2 s apart', async () => {
    const knobChunk = chunkSec(0.5)
    const stops = await revDelay({ time: 0.5 })
    const times = Array.from({ length: 10 }, (_, k) => 0.01 + k * 0.3)
    const out = play(stops, seededNoise(9 * SR, 1), { clock: pulses(SR, 9, times) })
    // The last edge is at 2.71 s, so the knob leads from 3.91 s.
    const lights = out.lights
    const clocked = grainHopSeconds(lights.slice(0, Math.round((2.7 * SR) / BLOCK)), SR, 1)
    expect(Math.abs(clocked / ((0.3 * ratioOf(0.5)) / 2) - 1)).toBeLessThan(0.02)
    const after = grainHopSeconds(lights, SR, 4.6)
    expect(Math.abs(after / (knobChunk / 2) - 1)).toBeLessThan(0.02)

    const slow = await revDelay({ time: 0.5 })
    const slowTimes = [0.01, 2.51, 5.01, 7.51]
    const slowOut = play(slow, seededNoise(9 * SR, 1), { clock: pulses(SR, 9, slowTimes) })
    const hop = grainHopSeconds(slowOut.lights, SR, 1)
    expect(Math.abs(hop / (knobChunk / 2) - 1)).toBeLessThan(0.02)
  })

  // The glue counts the clock in whole samples, as the firmware does. It
  // summed a float dt, which drifted: 2 ms on a 1.99 s period at 48 kHz.
  // The middle ratio (knob 0.7) is 1, so the chunk is the clock period, and
  // the two echoes of a click are two grain starts apart: twice the period
  // over two, rounded up to a whole sample. With no feedback the output is
  // exactly 0 V outside the echoes, so any sample that is not 0 is an echo.
  for (const sampleRate of [SR, 96000]) {
    it(`sets the chunk to a slow clock period within one sample, at ${sampleRate} Hz`, async () => {
      for (const periodSec of [1, 1.9]) {
        const P = Math.round(periodSec * sampleRate)
        const first = Math.round(0.01 * sampleRate)
        const c = first + 2 * P + Math.round(0.1 * sampleRate)
        const length = c + 2 * P + Math.round(0.2 * sampleRate)
        const clock = new Float32Array(length)
        for (let at = first; at < length; at += P) clock.fill(10, at, at + 48)
        const engine = await revDelay({ time: 0.7, swell: 0, sampleRate })
        const out = play(engine, clicks(sampleRate, length / sampleRate, [[c]]), { clock })
        const found = []
        for (let i = c + 1; i < out.length; i++)
          if (out[i] !== 0 && (!found.length || i - found.at(-1) > 48)) found.push(i)
        expect(found.length, `${periodSec} s`).toBe(2)
        const want = 2 * Math.ceil(P / 2)
        expect(
          Math.abs(found[1] - found[0] - want),
          `${periodSec} s: ${found[1] - found[0]} against ${want}`,
        ).toBeLessThanOrEqual(1)
      }
    })
  }

  // IN1 and IN2 are read as edges and levels. A NaN is neither high nor
  // low, so the output is the same as with 0 V on the jack.
  it('treats a NaN on IN1 or IN2 as 0 V, in each mode', async () => {
    const xs = seededNoise(2 * SR, 2)
    for (const mode of [REVERSE, ALTERNATING, OCTAVE]) {
      const clean = play(await revDelay({ mode, feedback: 0.5 }), xs)
      expect(span(clean)).toBeGreaterThan(1)
      const nans = new Float32Array(xs.length).fill(NaN)
      for (const jacks of [{ clock: nans }, { flip: nans }]) {
        const got = play(await revDelay({ mode, feedback: 0.5 }), xs, jacks)
        expect(worstDiff(got, clean), `mode ${mode} ${Object.keys(jacks)[0]}`).toBe(0)
      }
    }
  })

  // One bad sample counts as silence. Noise at 2 V stays far below the
  // output clamp here, so a bad sample that reached the output (the clamp
  // turns it into 5 V) shows as one sample above 4.5 V.
  it('plays on after a NaN, an infinity or a huge sample on the audio input, in each mode', async () => {
    for (const mode of [REVERSE, ALTERNATING, OCTAVE]) {
      for (const bad of [NaN, Infinity, 1e30]) {
        const engine = await revDelay({ mode, feedback: 1, mix: 0.5, time: 0 })
        const xs = seededNoise(3 * SR, 2)
        xs[SR] = bad
        const out = play(engine, xs)
        expect(out.every(Number.isFinite), `mode ${mode} ${bad}`).toBe(true)
        expect(shareAbove(out, 4.5), `mode ${mode} ${bad}`).toBe(0)
        expect(span(out.subarray(2 * SR)), `mode ${mode} ${bad}`).toBeGreaterThan(1)
      }
    }
  })

  // A NaN control goes back to its default: the chunk knob to 0.5 (0.447 s),
  // the feedback to 0.4 (a steady input settles at 1 / (1 - 0.38)), the
  // mix to 0.5.
  it('puts a NaN control back to its default', async () => {
    const chunk = await revDelay({ time: 0.9 })
    chunk.setControl(TIME, NaN)
    const out = play(chunk, seededNoise(3 * SR, 1))
    expect(Math.abs(grainHopSeconds(out.lights, SR, 1) / (chunkSec(0.5) / 2) - 1)).toBeLessThan(0.02)

    const fb = await revDelay({ time: 0, feedback: 0 })
    fb.setControl(FEEDBACK, NaN)
    fb.setControl(MIX, NaN)
    const dc = play(fb, steady(0.1, 4))
    const wet = 0.1 / (1 - feedbackOf(0.4))
    const want = 0.1 + (wet - 0.1) * 0.5
    expect(Math.abs(mean(dc.subarray(Math.round(3.5 * SR))) / want - 1)).toBeLessThan(0.03)
  })

  // Fixes in the core that the output cannot show, so no test here guards
  // them: the core snaps its smoothers and its feedback low-pass to 0 in
  // silence (they stopped at subnormal values; the output was 0 either
  // way), and it clamps a NaN control (the glue already puts a NaN control
  // back to its default).
})

describe.runIf(modules.some((m) => m.slug === 'mod2-pitch-shifter'))('mod2-pitch-shifter behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-pitch-shifter')
  const [PITCH, GRAIN, MIX, MODE] = [0, 1, 2, 3]
  const [IN2, CV] = [0, 1]
  const [MODE_SETTING, FEEDBACK_SETTING] = [0, 1]
  const [OCT_UP, OCT_DOWN, FREE, DETUNE] = [0, 1, 2, 3]
  const MODE_NAME = ['octave up', 'octave down', 'free', 'detune']
  const sine = (pitch = 440, level = 1) => ['audio', { wave: 2, pitch, level, mode: 0 }]

  // The control laws, from the core's mappers. Pitch: round(24 * knob - 12)
  // semitones, so the knob for a step is (st + 12) / 24. Grain: 10 + 90 *
  // knob ms. The ratio is 2 ** (st / 12); Detune puts two voices at
  // 2 ** (+/-18 / 1200).
  const pitchKnob = (st) => (st + 12) / 24
  const grainKnob = (ms) => (ms - 10) / 90
  const cents = (a, b) => 1200 * Math.log2(a / b)

  // A delay-line shifter only bends the pitch inside each grain: its delay
  // is bounded, so the output's lines sit at f + n * (tap rate), and the
  // tap rate is |1 - ratio| / grain. A line falls exactly on ratio * f only
  // when f * grain is a whole number, and the two taps (half a grain apart)
  // add in phase only when it is even. 440 Hz with a 50 ms grain gives 22:
  // the shifted tone is a clean line at every step.
  const GRAIN_50 = grainKnob(50)

  async function shifter({
    pitch = 0.5,
    grain = GRAIN_50,
    mix = 1,
    mode = FREE,
    feedback = 0,
    source = sine(),
    sampleRate = SR,
  } = {}) {
    const { engine } = await load(desc, sampleRate)
    function run(seconds) {
      const blocks = Math.ceil((seconds * sampleRate) / BLOCK)
      const r = { input: new Float32Array(blocks * BLOCK), out: new Float32Array(blocks * BLOCK), lights: [] }
      for (let b = 0; b < blocks; b++) {
        r.out.set(engine.process()[0].buf, b * BLOCK)
        r.input.set(engine.inputs[CV].buf, b * BLOCK)
        r.lights.push(engine.lights()[0])
      }
      return r
    }
    // Play a signal of our own (volts) into the CV jack, past the bench
    // sources, with IN2 low.
    function play(xs) {
      const out = new Float32Array(xs.length)
      for (let i = 0; i < xs.length; i += BLOCK) {
        const n = Math.min(BLOCK, xs.length - i)
        engine.inputs[CV].buf.fill(0)
        engine.inputs[CV].buf.set(xs.subarray(i, i + n))
        engine.inputs[IN2].buf.fill(0)
        engine.wm.wm_process(n)
        out.set(engine.outputs[0].buf.subarray(0, n), i)
      }
      return out
    }
    engine.setControl(PITCH, pitch)
    engine.setControl(GRAIN, grain)
    engine.setControl(MIX, mix)
    engine.setSetting(MODE_SETTING, mode)
    engine.setSetting(FEEDBACK_SETTING, feedback)
    engine.setSource(CV, ...source)
    return { engine, run, play }
  }

  // The frequency of the strongest line within +/-`span` cents of `guess`:
  // a grid of powerAt, then a parabola through the best three points.
  function peakHz(xs, guess, sampleRate, span = 30, step = 0.5) {
    const grid = []
    for (let c = -span; c <= span + 1e-9; c += step) grid.push(c)
    const pows = grid.map((c) => powerAt(xs, guess * 2 ** (c / 1200), sampleRate))
    let k = 0
    for (let i = 1; i < pows.length; i++) if (pows[i] > pows[k]) k = i
    let c = grid[k]
    if (k > 0 && k < pows.length - 1) {
      const [a, b, d] = [pows[k - 1], pows[k], pows[k + 1]]
      c += (0.5 * step * (a - d)) / (a - 2 * b + d)
    }
    return guess * 2 ** (c / 1200)
  }

  // The amplitude of one frequency, in volts. A window of whole seconds
  // puts every whole-hertz frequency on a Goertzel bin.
  const amplitudeAt = (xs, freq, sampleRate = SR) =>
    2 * Math.sqrt(powerAt(xs.subarray(0, sampleRate), freq, sampleRate))
  const rms = (xs) => Math.sqrt(xs.reduce((a, v) => a + v * v, 0) / xs.length)

  // The highest and the lowest level of a steady tone, in dB: the RMS over a
  // window of four periods of `freq`, moved an eighth of a window at a time.
  function envelopeDb(xs, freq, sampleRate) {
    const w = Math.round((4 * sampleRate) / freq)
    let hi = 0
    let lo = Infinity
    for (let i = 0; i + w <= xs.length; i += w >> 3) {
      const r = rms(xs.subarray(i, i + w))
      hi = Math.max(hi, r)
      lo = Math.min(lo, r)
    }
    return { hi: 20 * Math.log10(hi), lo: 20 * Math.log10(lo) }
  }

  // The input as it was `d` samples ago, read between samples with a
  // straight line, as the core's delay line reads it.
  const delayedAt = (xs, i, d) => {
    const i0 = Math.floor(i - d)
    const fr = i - d - i0
    return xs[i0] * (1 - fr) + xs[i0 + 1] * fr
  }

  it('starts with the audio source on the CV jack, in Free mode with no feedback', async () => {
    const jack = desc.inputs.find((j) => j.index === CV)
    expect(initialSourceKind(jack)).toBe('audio')
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([FREE, 0])
  })

  // The host measurement found the pitch within 0.2 cents of the ratio at 44.1
  // and 48 kHz (the float phase of the read tap rounds).
  for (const sampleRate of [SR, 44100]) {
    it(`moves a sine by 2 ** (st / 12) at every step of the Pitch knob in Free mode, at ${sampleRate} Hz`, async () => {
      for (let st = -12; st <= 12; st++) {
        const { run } = await shifter({ pitch: pitchKnob(st), sampleRate })
        run(0.5)
        const r = run(2)
        expect(amplitudeAt(r.input, 440, sampleRate), `${st} st`).toBeGreaterThan(0.99)
        const want = 440 * 2 ** (st / 12)
        expect(Math.abs(cents(peakHz(r.out, want, sampleRate), want)), `${st} st`).toBeLessThan(1)
        // The shifted tone is the main line, at about the input's level.
        expect(amplitudeAt(r.out, Math.round(want), sampleRate), `${st} st`).toBeGreaterThan(st === 0 ? 0.9 : 0.5)
      }
    })

    it(`plays an octave up and an octave down in the octave modes, at ${sampleRate} Hz`, async () => {
      for (const [mode, ratio] of [
        [OCT_UP, 2],
        [OCT_DOWN, 0.5],
      ]) {
        // The Pitch knob does nothing in the octave modes.
        const { run } = await shifter({ mode, pitch: 1, sampleRate })
        run(0.5)
        const r = run(2)
        expect(amplitudeAt(r.input, 440, sampleRate)).toBeGreaterThan(0.99)
        const want = 440 * ratio
        expect(Math.abs(cents(peakHz(r.out, want, sampleRate), want)), MODE_NAME[mode]).toBeLessThan(1)
        expect(amplitudeAt(r.out, want, sampleRate), MODE_NAME[mode]).toBeGreaterThan(0.9)
      }
    })

    it(`splits a sine into two voices 18 cents up and down in Detune mode, at ${sampleRate} Hz`, async () => {
      // A 10 ms grain at 400 Hz gives f * grain = 4: each voice is a clean
      // line, with its neighbors |1 - ratio| / grain = 1 Hz away, so a 4 s
      // window resolves it.
      const { run } = await shifter({ mode: DETUNE, grain: 0, pitch: 1, source: sine(400), sampleRate })
      run(0.5)
      const r = run(4)
      expect(amplitudeAt(r.input, 400, sampleRate)).toBeGreaterThan(0.99)
      for (const c of [18, -18]) {
        const want = 400 * 2 ** (c / 1200)
        expect(Math.abs(cents(peakHz(r.out, want, sampleRate, 6, 0.1), want)), `${c} cents`).toBeLessThan(1)
      }
    })
  }

  // The equal-power window adds the two taps of a steady tone with a phase
  // of pi * f * grain. In phase (f * grain even) the level swings from 0 to
  // +3 dB at the tap rate; the host measured 2.4 to 3.0 dB. In quadrature
  // (f * grain a whole number and a half) it is steady: 0.1 dB measured. In
  // antiphase (odd) the taps cancel twice per grain, 18 to 30 dB deep, so
  // no small bound holds there.
  for (const sampleRate of [SR, 44100]) {
    it(`keeps the swing of a steady tone under 4 dB in phase and 1 dB in quadrature, at ${sampleRate} Hz`, async () => {
      for (const [mode, pitch, ratio] of [
        [OCT_UP, 0.5, 2],
        [FREE, pitchKnob(-5), 2 ** (-5 / 12)],
      ]) {
        for (const [f, bound] of [
          [440, 4],
          [1000, 4],
          [450, 1],
        ]) {
          const label = `${MODE_NAME[mode]}, ${f} Hz`
          const { run } = await shifter({ mode, pitch, source: sine(f), sampleRate })
          run(0.5)
          const r = run(1)
          expect(span(r.input), label).toBeGreaterThan(1.99)
          const { hi, lo } = envelopeDb(r.out, f * ratio, sampleRate)
          expect(hi - lo, label).toBeLessThan(bound)
          // The swing must come from the taps, not from a silent output.
          expect(hi, label).toBeGreaterThan(-6)
        }
      }
    })
  }

  // At no shift the phase of a fresh start stays at 0: one tap reads the
  // line 1 + grain / 2 samples behind the sample just written (read(1) is
  // that sample). The soft limiter on the write takes 0.3 % off a 0.5 V
  // input; the int16 line rounds by 1.5e-4 V.
  for (const sampleRate of [SR, 44100]) {
    it(`passes a clean copy 1 + grain / 2 samples late at no shift, at ${sampleRate} Hz`, async () => {
      const { run } = await shifter({ source: sine(440, 0.5), sampleRate })
      const r = run(1)
      expect(span(r.input)).toBeGreaterThan(0.99)
      const d = 1 + (0.05 * sampleRate) / 2
      let worst = 0
      for (let i = 4000; i < r.out.length; i++) worst = Math.max(worst, Math.abs(r.out[i] - delayedAt(r.input, i, d)))
      expect(worst).toBeLessThan(0.003)
      const { hi, lo } = envelopeDb(r.out.subarray(4000), 440, sampleRate)
      expect(hi - lo).toBeLessThan(0.2)
    })
  }

  for (const sampleRate of [SR, 44100]) {
    it(`delays a click by 1 + grain / 2 samples at no shift, for 10, 50 and 100 ms grains, at ${sampleRate} Hz`, async () => {
      for (const ms of [10, 50, 100]) {
        const { play } = await shifter({ grain: grainKnob(ms), sampleRate })
        const xs = new Float32Array(Math.round(0.2 * sampleRate))
        xs[0] = 2
        const out = play(xs)
        // The centroid of the click: a delay between two samples splits it.
        let s = 0
        let w = 0
        out.forEach((v, i) => {
          if (v > 0.05) {
            s += i * v
            w += v
          }
        })
        expect(Math.abs(s / w - (1 + (ms / 1000) * sampleRate * 0.5)), `${ms} ms`).toBeLessThan(0.01)
      }
    })
  }

  it('passes the input with no change at mix 0, and adds half of each at mix 0.5', async () => {
    let r = (await shifter({ mode: OCT_UP, mix: 0, feedback: 7 })).run(0.5)
    expect(span(r.input)).toBeGreaterThan(1.99)
    expect(worstDiff(r.out, r.input)).toBeLessThan(1e-6)
    const { run } = await shifter({ mode: OCT_UP, mix: 0.5 })
    run(0.5)
    r = run(1)
    expect(Math.abs(amplitudeAt(r.out, 440) - 0.5)).toBeLessThan(0.01)
    // The shifted half: the in-phase taps average 4 / pi of the input's
    // level over a grain, less about 1 % that the soft limiter takes off a
    // 1 V tone.
    expect(Math.abs(amplitudeAt(r.out, 880) / (0.5 * (4 / Math.PI)) - 1)).toBeLessThan(0.05)
  })

  it('plays an octave down while IN2 is above 1 V, and not at 1 V', async () => {
    const { engine, run } = await shifter({ mode: OCT_UP })
    engine.setSource(IN2, 'voltage', { volts: 1.1 })
    run(0.5)
    let r = run(1)
    expect(amplitudeAt(r.input, 440)).toBeGreaterThan(0.99)
    expect(amplitudeAt(r.out, 220)).toBeGreaterThan(0.9)
    expect(amplitudeAt(r.out, 880)).toBeLessThan(0.05)
    // The latch leaves the panel's mode alone.
    expect(engine.settings()[MODE_SETTING]).toBe(OCT_UP)
    engine.setSource(IN2, 'voltage', { volts: 1 })
    run(0.5)
    r = run(1)
    expect(amplitudeAt(r.out, 880)).toBeGreaterThan(0.9)
    expect(amplitudeAt(r.out, 220)).toBeLessThan(0.05)
  })

  it('steps the mode with the button, and the button and the setting share it', async () => {
    const { engine, run } = await shifter({ mode: DETUNE })
    // The button's trigger must see the button up for one block first.
    run(BLOCK / SR)
    engine.setControl(MODE, 1)
    run(BLOCK / SR)
    engine.setControl(MODE, 0)
    expect(engine.settings()[MODE_SETTING]).toBe(OCT_UP)
    run(0.5)
    let r = run(1)
    expect(amplitudeAt(r.out, 880)).toBeGreaterThan(0.9)
    engine.setSetting(MODE_SETTING, OCT_UP)
    engine.setControl(MODE, 1)
    run(BLOCK / SR)
    engine.setControl(MODE, 0)
    expect(engine.settings()[MODE_SETTING]).toBe(OCT_DOWN)
    run(0.5)
    r = run(1)
    expect(amplitudeAt(r.out, 220)).toBeGreaterThan(0.9)
  })

  it('ignores a Mode or Feedback setting outside its list, and goes back to Free and 0 % on reset', async () => {
    const { engine } = await shifter({ mode: DETUNE, feedback: 4 })
    for (const v of [-1, 4]) engine.setSetting(MODE_SETTING, v)
    for (const v of [-1, 11]) engine.setSetting(FEEDBACK_SETTING, v)
    expect(engine.settings()).toEqual([DETUNE, 4])
    engine.wm.wm_reset()
    expect(engine.settings()).toEqual([FREE, 0])
  })

  // With no shift and the feedback at 100 %, a click comes back every
  // 1 + grain / 2 samples. Between the two passes the loop gain is 0.92
  // times the feedback low-pass's first step a. The core puts that pole
  // where the hardware has it at 36,621 Hz: a = 1 - (1 - 2 pi 4000 /
  // 36621.09375) ** (36621.09375 / fs). Before the fix, a was 2 pi 4000 / fs:
  // 11 % lower at 48 kHz, 8 % lower at 44.1 kHz.
  for (const sampleRate of [SR, 44100]) {
    it(`brings a click back at 0.92 times the hardware's feedback low-pass step, at ${sampleRate} Hz`, async () => {
      const { play } = await shifter({ feedback: 10, grain: grainKnob(20), sampleRate })
      const xs = new Float32Array(Math.round(0.05 * sampleRate))
      xs[0] = 0.5
      const out = play(xs)
      const hw = 150000000 / 4096
      const a = 1 - (1 - (2 * Math.PI * 4000) / hw) ** (hw / sampleRate)
      const loop = 1 + (0.02 * sampleRate) / 2
      const first = Math.round(loop)
      const second = Math.round(2 * loop + 1)
      expect(out[first]).toBeGreaterThan(0.49)
      expect(Math.abs(out[second] / out[first] / (0.92 * a) - 1)).toBeLessThan(0.01)
    })
  }

  // On DC or a low tone the two windows add to 4 / pi on average, so the
  // loop gain there was 0.92 * 4 / pi = 1.17 at full feedback: the loop held
  // a DC level of up to 4.5 V for good after the input stopped. A DC blocker
  // in the loop ends it.
  for (const mode of [OCT_UP, OCT_DOWN, FREE, DETUNE]) {
    it(`stays bounded at full feedback in ${MODE_NAME[mode]} mode, and ends at exactly 0 V after the input stops`, async () => {
      const { engine, run } = await shifter({ mode, pitch: pitchKnob(-5), feedback: 10, source: sine(220, 5) })
      run(10)
      const playing = run(1)
      expect(span(playing.input)).toBeGreaterThan(9.9)
      expect(playing.out.every(Number.isFinite)).toBe(true)
      expect(span(playing.out)).toBeGreaterThan(1)
      expect(shareAbove(playing.out, 4.99)).toBeLessThan(0.01)
      engine.setSource(CV, 'off')
      run(5)
      const after = run(1)
      expect(after.out.every((v) => v === 0)).toBe(true)
    })
  }

  // Voice B reads only in Detune. Before the fix it came back on the phase
  // it had when Detune last ended, so the output stepped by half the gap
  // between the two voices. Now it starts on voice A's phase.
  it('does not step when Detune comes back after another mode', async () => {
    const { engine, run } = await shifter({ mode: DETUNE, pitch: pitchKnob(7) })
    run(0.5)
    engine.setSetting(MODE_SETTING, FREE)
    run(0.537)
    const before = run(0.2)
    engine.setSetting(MODE_SETTING, DETUNE)
    const after = run(0.01)
    let own = 0
    for (let i = 1; i < before.out.length; i++) own = Math.max(own, Math.abs(before.out[i] - before.out[i - 1]))
    let jump = Math.abs(after.out[0] - before.out[before.out.length - 1])
    for (let i = 1; i < after.out.length; i++) jump = Math.max(jump, Math.abs(after.out[i] - after.out[i - 1]))
    expect(own).toBeGreaterThan(0.05)
    expect(jump).toBeLessThan(1.5 * own)
  })

  it('pulses the LED at 1 Hz with no shift, 7 Hz an octave up and 4 Hz an octave down', async () => {
    // 1 + 6 * |ratio - 1| Hz, around 0.65 for an up shift and 0.35 for down.
    for (const [mode, hz, mid] of [
      [FREE, 1, 0.65],
      [OCT_UP, 7, 0.65],
      [OCT_DOWN, 4, 0.35],
    ]) {
      const { run } = await shifter({ mode })
      const lights = run(4).lights
      expect(Math.max(...lights) - Math.min(...lights), MODE_NAME[mode]).toBeGreaterThan(0.6)
      expect(Math.abs(risingEdges(lights, mid).length - hz * 4), MODE_NAME[mode]).toBeLessThanOrEqual(1)
    }
  })

  it('puts a control back to its default on a NaN', async () => {
    // Pitch +12 and mix 0 (dry). The defaults are no shift and full mix: a
    // tone at 450 Hz, 27.5 ms late, so not the input. A NaN clamped to 0
    // would give -12 st and a dry output, and one clamped to 1 +12 st.
    const { engine, run } = await shifter({ pitch: 1, mix: 0, source: sine(450) })
    engine.wm.wm_set_control(PITCH, NaN)
    engine.wm.wm_set_control(MIX, NaN)
    run(0.5)
    const r = run(1)
    expect(amplitudeAt(r.input, 450)).toBeGreaterThan(0.99)
    expect(amplitudeAt(r.out, 450)).toBeGreaterThan(0.9)
    expect(amplitudeAt(r.out, 900)).toBeLessThan(0.05)
    expect(amplitudeAt(r.out, 225)).toBeLessThan(0.05)
    expect(worstDiff(r.out, r.input)).toBeGreaterThan(0.5)
  })

  // The last block in this file runs every effect at its defaults. This one
  // puts a NaN into each mode with feedback, where a NaN that got into the
  // feedback state would circulate.
  it('plays on after a NaN on the input in each mode, with feedback', async () => {
    for (const mode of [OCT_UP, OCT_DOWN, FREE, DETUNE]) {
      const { engine, run } = await shifter({ mode, pitch: pitchKnob(5), feedback: 8, source: sine(440, 2) })
      run(0.2)
      engine.setSource(CV, 'voltage', { volts: NaN })
      const bad = run(0.1)
      expect(bad.out.every(Number.isFinite), MODE_NAME[mode]).toBe(true)
      expect(shareAbove(bad.out.subarray(bad.out.length / 2), 4.9), MODE_NAME[mode]).toBeLessThan(0.01)
      engine.setSource(CV, ...sine(440, 2))
      run(0.5)
      const r = run(0.5)
      expect(span(r.input), MODE_NAME[mode]).toBeGreaterThan(3.9)
      expect(span(r.out), MODE_NAME[mode]).toBeGreaterThan(1)
      expect(shareAbove(r.out, 4.99), MODE_NAME[mode]).toBeLessThan(0.01)
    }
  })

  // The core also snaps its smoothers to their targets, so that the mix and
  // the feedback do not sit in the subnormal range after they go to 0, and
  // guards each control against a NaN. With the glue's NaN guard and steady
  // controls neither changes an output sample, so no test here can see it;
  // the host measurement found the mix and feedback smoothers subnormal
  // after 60 s of silence before the fix, and none after.
})

describe.runIf(modules.some((m) => m.slug === 'mod2-resonator'))('mod2-resonator behavior', () => {
  const desc = modules.find((m) => m.slug === 'mod2-resonator')
  const [PITCH, STRUCT, MIX, MODE] = [0, 1, 2, 3]
  const [IN1, IN2, CV] = [0, 1, 2]
  const [MODE_SETTING, DAMP_SETTING] = [0, 1]
  const [MODAL, COMB, SYMP] = [0, 1, 2]

  // The laws, as the core's comments state them. The pitch knob picks a
  // semitone from A1 to A5. The modal Q is 40 * 50 ** damping, and a
  // band-pass with that Q decays with a time constant of Q / (pi f). The
  // comb ratios are 1 + (chord - 1) * (0.1 + 1.4 * structure), with the
  // chord 1, 1.5, 2, 3, so structure 0.9 / 1.4 tunes the root/fifth/octave/
  // twelfth chord. Sympathetic string 1 is a fifth up, detuned by
  // -0.5 * structure semitones. Bell partials 2 and 3 sit at 1.88 and 2.83.
  const pitchHz = (knob) => 55 * 2 ** (Math.round(knob * 48) / 12)
  const knobFor = (semis) => semis / 48
  const modalQ = (damp01) => 40 * 50 ** damp01
  const CHORD = 0.9 / 1.4

  // damp is the Damping setting's step: 0 to 10, each 10 %.
  async function resonator({ pitch = 0.5, struct = 0.5, mix = 1, mode = MODAL, damp = 10, sampleRate = SR } = {}) {
    const { engine } = await load(desc, sampleRate)
    engine.setControl(PITCH, pitch)
    engine.setControl(STRUCT, struct)
    engine.setControl(MIX, mix)
    engine.setSetting(MODE_SETTING, mode)
    engine.setSetting(DAMP_SETTING, damp)
    return engine
  }

  // Play signals of our own (volts) into the jacks, past the bench sources.
  // `cv` is the audio input; `in1` and `in2` are optional. Returns the
  // output, with the LED after each block.
  function play(engine, cv, { in1 = null, in2 = null } = {}) {
    const out = new Float32Array(cv.length)
    const lights = []
    for (let i = 0; i < cv.length; i += BLOCK) {
      const n = Math.min(BLOCK, cv.length - i)
      for (const [jack, xs] of [
        [CV, cv],
        [IN1, in1],
        [IN2, in2],
      ]) {
        engine.inputs[jack].buf.fill(0)
        if (xs) engine.inputs[jack].buf.set(xs.subarray(i, i + n))
      }
      engine.wm.wm_process(n)
      out.set(engine.outputs[0].buf.subarray(0, n), i)
      lights.push(engine.lights()[0])
    }
    out.lights = lights
    return out
  }

  const zeros = (seconds, sampleRate = SR) => new Float32Array(Math.round(seconds * sampleRate))

  // A 10 V pulse, 1 ms long, at each of the `at` times (seconds).
  function pulses(seconds, at, sampleRate = SR) {
    const xs = zeros(seconds, sampleRate)
    for (const t of at) xs.fill(10, Math.round(t * sampleRate), Math.round((t + 0.001) * sampleRate))
    return xs
  }

  // Strike once at 1 ms, then listen for `seconds`.
  const strike = (engine, seconds, sampleRate = SR) =>
    play(engine, zeros(seconds, sampleRate), { in1: pulses(seconds, [0.001], sampleRate) })

  // One click of `volts` at sample 0 on the audio input, then silence.
  function click(seconds, sampleRate = SR, volts = 2.5) {
    const xs = zeros(seconds, sampleRate)
    xs[0] = volts
    return xs
  }

  const sineWave = (hz, seconds, sampleRate = SR, volts = 1) =>
    Float32Array.from(
      { length: Math.round(seconds * sampleRate) },
      (_, i) => volts * Math.sin((2 * Math.PI * hz * i) / sampleRate),
    )

  const hann = (xs) => xs.map((v, i) => v * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (xs.length - 1))))

  // The frequency of the strongest partial within 60 cents of `hz`: a
  // 1-cent grid, then a 0.05-cent grid around its best point.
  function peakHz(xs, hz, sampleRate) {
    const w = hann(xs)
    let best = 0
    let bestP = -1
    for (const [from, to, step] of [
      [-60, 60, 1],
      [-1, 1, 0.05],
    ]) {
      const center = best
      for (let c = center + from; c <= center + to + 1e-9; c += step) {
        const p = powerAt(w, hz * 2 ** (c / 1200), sampleRate)
        if (p > bestP) {
          bestP = p
          best = c
        }
      }
    }
    return hz * 2 ** (best / 1200)
  }

  const cents = (hz, ref) => 1200 * Math.log2(hz / ref)

  // Time constant (s) of the partial at `hz`: its Hann-windowed level in two
  // windows `gap` seconds apart.
  function tauAt(xs, hz, sampleRate, start, length, gap) {
    const win = (from) => hann(xs.subarray(Math.round(from * sampleRate), Math.round((from + length) * sampleRate)))
    const a = Math.sqrt(powerAt(win(start), hz, sampleRate))
    const b = Math.sqrt(powerAt(win(start + gap), hz, sampleRate))
    return gap / Math.log(a / b)
  }

  const rms = (xs) => Math.sqrt(xs.reduce((a, v) => a + v * v, 0) / xs.length)

  // A seeded generator: the bench noise uses Math.random.
  function seededNoise(seconds, volts, sampleRate = SR) {
    let s = 12345
    return Float32Array.from({ length: Math.round(seconds * sampleRate) }, () => {
      s = (s * 1664525 + 1013904223) >>> 0
      return volts * ((s / 2 ** 32) * 2 - 1)
    })
  }

  function press(engine) {
    engine.setControl(MODE, 1)
    renderJacks(engine, BLOCK / SR)
    engine.setControl(MODE, 0)
    renderJacks(engine, BLOCK / SR)
  }

  it('starts with the clock on IN1, the audio source on the CV jack, at Modal and 50 % damping', async () => {
    expect(initialSourceKind(desc.inputs.find((j) => j.index === IN1))).toBe('clock')
    expect(initialSourceKind(desc.inputs.find((j) => j.index === CV))).toBe('audio')
    const { engine } = await load(desc)
    expect(engine.settings()).toEqual([MODAL, 5])
  })

  // The bench clock runs at 120 BPM: a strike every 0.5 s. With the audio
  // source off, each clock edge must ring the bank. The first gate starts
  // high at sample 0, so, as in Rack, it gives no edge.
  it('rings on each clock edge at the bench default of 120 BPM, with no audio patched', async () => {
    const { engine } = await load(desc)
    engine.setSource(IN1, 'clock')
    const { outs, ins } = renderJacks(engine, 2.2)
    const out = outs[0]
    const edges = risingEdges(ins[IN1])
    expect(edges.length).toBeGreaterThanOrEqual(4)
    for (const e of edges.slice(0, 4)) {
      const before = out.subarray(Math.max(0, e - 480), e)
      const after = out.subarray(e + 480, e + 2880)
      expect(rms(after)).toBeGreaterThan(0.1)
      expect(rms(after)).toBeGreaterThan(2 * rms(before))
    }
    expect(shareAbove(out, 4.9)).toBeLessThan(0.01)
  })

  // A strike rings the modal bank at the pitch knob's semitone. The modal
  // filters are state-variable band-passes; the direct-form biquads they
  // replace put A1 6 cents sharp at 96 kHz (float coefficients).
  for (const sampleRate of [SR, 44100, 96000]) {
    it(`rings Modal partial 1 at 55 * 2 ** (semitone / 12) Hz at ${sampleRate} Hz`, async () => {
      for (const semis of [0, 1, 12, 24, 36, 48]) {
        const want = pitchHz(knobFor(semis))
        const engine = await resonator({ pitch: knobFor(semis), struct: 0, sampleRate })
        const out = strike(engine, 1.6, sampleRate).subarray(Math.round(0.1 * sampleRate))
        expect(span(out), `semis ${semis}`).toBeGreaterThan(0.05)
        const c = cents(peakHz(out, want, sampleRate), want)
        expect(Math.abs(c), `semis ${semis}: ${c.toFixed(2)} cents`).toBeLessThan(2)
      }
    })
  }

  it('puts the bell partials 2 and 3 at 1.88 and 2.83 times the pitch', async () => {
    for (const sampleRate of [SR, 44100]) {
      const engine = await resonator({ pitch: 0.5, struct: 0.9, sampleRate })
      const out = strike(engine, 1.1, sampleRate).subarray(Math.round(0.1 * sampleRate))
      for (const ratio of [1.88, 2.83]) {
        const c = cents(peakHz(out, 220 * ratio, sampleRate), 220 * ratio)
        expect(Math.abs(c), `ratio ${ratio}: ${c.toFixed(2)} cents`).toBeLessThan(2)
      }
    }
  })

  // The modal Q is 40 * 50 ** damping; the partial's time constant is
  // Q / (pi f). A click on the audio input rings the bank: the core scales
  // that input by 4 / Q, so the ring stays below the soft saturator's knee.
  // A strike at full damping rings into the knee, which slows the decay.
  it('decays Modal partial 1 with a time constant of Q / (pi f) for each damping', async () => {
    for (const sampleRate of [SR, 44100]) {
      for (const damp of [0, 5, 10]) {
        const tauWant = modalQ(damp / 10) / (Math.PI * 220)
        const engine = await resonator({ pitch: 0.5, struct: 0, damp, sampleRate })
        const len = Math.min(0.5, 2 * tauWant)
        const out = play(engine, click(0.1 + len * 2 + 0.05, sampleRate, 5))
        expect(span(out), `damp ${damp}`).toBeGreaterThan(1e-3)
        const tau = tauAt(out, 220, sampleRate, 0.1, len / 2, len)
        expect(tau / tauWant, `damp ${damp} at ${sampleRate}`).toBeGreaterThan(0.9)
        expect(tau / tauWant, `damp ${damp} at ${sampleRate}`).toBeLessThan(1.1)
      }
    }
  })

  // Near its Nyquist frequency the hardware's band-pass decays slower than
  // Q / (pi f): its time constant is 2 Q / (fs sin(2 pi f / fs)) at
  // fs = 36,621 Hz. The core keeps that time at every rate. Without that,
  // the 10.56 kHz partial decayed 26 % faster at 96 kHz than at 48 kHz.
  it('keeps the hardware decay of a 10.56 kHz partial at 48 kHz and 96 kHz', async () => {
    const hw = 150e6 / 4096
    const f = 880 * 12
    const tauHw = (2 * modalQ(0.5)) / (hw * Math.sin((2 * Math.PI * f) / hw))
    for (const sampleRate of [SR, 96000]) {
      const engine = await resonator({ pitch: 1, struct: 0, damp: 5, sampleRate })
      const out = strike(engine, 0.2, sampleRate)
      const tau = tauAt(out, f, sampleRate, 0.04, 0.01, 0.02)
      expect(tau / tauHw, `${sampleRate}`).toBeGreaterThan(0.9)
      expect(tau / tauHw, `${sampleRate}`).toBeLessThan(1.1)
    }
  })

  // The hardware drops a partial at or above 0.45 * 36,621 = 16.48 kHz. At
  // structure 0.7 and A5, partial 7 lands at 18.7 kHz and partial 6 at
  // 14.2 kHz. A host at 48 kHz must not add partial 7.
  it('plays no partial that the hardware drops above 16.48 kHz', async () => {
    const engine = await resonator({ pitch: 1, struct: 0.7, damp: 10 })
    const out = strike(engine, 0.6).subarray(Math.round(0.1 * SR))
    const r7 = 7 * 0.2 + 24.82 * 0.8
    const r6 = 6 * 0.2 + 18.64 * 0.8
    const p7 = powerAt(hann(out), 880 * r7, SR)
    const p6 = powerAt(hann(out), 880 * r6, SR)
    expect(p6).toBeGreaterThan(0)
    expect(p7 / p6).toBeLessThan(1e-4)
  })

  // The strike noise holds each value for one hardware sample period, so its
  // power per hertz, and the level of a strike, do not fall at a higher host
  // rate. White noise at 192 kHz rang the modal bank 6 dB quieter.
  it('strikes the modal bank at the same level at 48 kHz and 192 kHz', async () => {
    const level = []
    for (const sampleRate of [SR, 192000]) {
      const engine = await resonator({ pitch: 0.5, struct: 0.5, damp: 5, sampleRate })
      const at = [0, 1, 2, 3, 4, 5].map((k) => 0.001 + k)
      const out = play(engine, zeros(6, sampleRate), { in1: pulses(6, at, sampleRate) })
      level.push(20 * Math.log10(rms(out)))
    }
    expect(Math.abs(level[0] - level[1]), `${level[0].toFixed(2)} vs ${level[1].toFixed(2)} dB`).toBeLessThan(1.5)
  })

  // Each comb or string loop holds a low-pass, which delays the loop; the
  // core shortens the line by that delay. Without that, the 1.32 kHz comb
  // rang about 30 cents flat at 48 kHz.
  for (const sampleRate of [SR, 44100]) {
    it(`tunes the comb chord root and fifth at ${sampleRate} Hz`, async () => {
      for (const semis of [0, 24, 48]) {
        const f = pitchHz(knobFor(semis))
        const engine = await resonator({ pitch: knobFor(semis), struct: CHORD, mode: COMB, sampleRate })
        const out = play(engine, click(0.06 + 40 / f, sampleRate)).subarray(Math.round(0.02 * sampleRate))
        expect(span(out), `semis ${semis}`).toBeGreaterThan(0.01)
        for (const ratio of [1, 1.5]) {
          const c = cents(peakHz(out, f * ratio, sampleRate), f * ratio)
          expect(Math.abs(c), `semis ${semis} ratio ${ratio}: ${c.toFixed(2)} cents`).toBeLessThan(3)
        }
      }
    })

    it(`tunes the driven string and the detuned fifth string at ${sampleRate} Hz`, async () => {
      for (const semis of [0, 24, 48]) {
        for (const struct of [0, 1]) {
          const f = pitchHz(knobFor(semis))
          const engine = await resonator({ pitch: knobFor(semis), struct, mode: SYMP, sampleRate })
          const out = play(engine, click(0.06 + 40 / f, sampleRate)).subarray(Math.round(0.02 * sampleRate))
          expect(span(out), `semis ${semis}`).toBeGreaterThan(0.01)
          for (const ratio of [1, 1.5 * 2 ** ((-0.5 * struct) / 12)]) {
            const c = cents(peakHz(out, f * ratio, sampleRate), f * ratio)
            expect(Math.abs(c), `semis ${semis} struct ${struct} ratio ${ratio}: ${c.toFixed(2)} cents`).toBeLessThan(3)
          }
        }
      }
    })
  }

  // The loop low-pass keeps the hardware's cutoff in hertz at every rate.
  // onePoleCoef() alone made the loop darker at a higher rate, so the
  // 1.32 kHz fifth of the comb chord rang about half as long at 192 kHz as
  // at 48 kHz.
  it('rings the comb fifth for the same time at 48 kHz and 192 kHz', async () => {
    const taus = []
    for (const sampleRate of [SR, 192000]) {
      const engine = await resonator({ pitch: 1, struct: CHORD, mode: COMB, sampleRate })
      const out = play(engine, click(0.3, sampleRate))
      taus.push(tauAt(out, 1320, sampleRate, 0.01, 0.02, 0.05))
    }
    expect(taus[1] / taus[0], taus.map((t) => t.toFixed(4)).join(' vs ')).toBeGreaterThan(0.85)
    expect(taus[1] / taus[0], taus.map((t) => t.toFixed(4)).join(' vs ')).toBeLessThan(1.15)
  })

  // Steady audio at the pitch: the modal input is scaled by 4 / Q, the
  // band-pass peaks at Q, and the bank sum by 0.7, so partial 1 has a gain
  // of 2.8 (+8.9 dB) while the soft saturator is still linear.
  // At full damping the partial needs 14 s (five time constants) to settle.
  it('gives a steady tone at the pitch a Modal gain of 2.8', async () => {
    for (const damp of [0, 5, 10]) {
      const settle = 5 * (modalQ(damp / 10) / (Math.PI * 220))
      const engine = await resonator({ pitch: 0.5, struct: 0, damp })
      const xs = sineWave(220, settle + 1, SR, 0.2)
      const out = play(engine, xs)
      const from = Math.round(settle * SR)
      const db = 10 * Math.log10(powerAt(out.subarray(from), 220, SR) / powerAt(xs.subarray(from), 220, SR))
      expect(db, `damp ${damp}`).toBeGreaterThan(8.9 - 1)
      expect(db, `damp ${damp}`).toBeLessThan(8.9 + 1)
    }
  })

  // The mix law: out = in + (wet - in) * mix, so mix 0 is the dry input.
  it('passes the input dry at mix 0, in every mode', async () => {
    for (const mode of [MODAL, COMB, SYMP]) {
      const engine = await resonator({ mix: 0, mode })
      const xs = sineWave(330, 0.3, SR, 2)
      const out = play(engine, xs, { in1: pulses(0.3, [0.05]) })
      expect(worstDiff(out, xs), `mode ${mode}`).toBeLessThan(1e-5)
    }
  })

  // The damp gate chokes the bank. At full damping, 200 ms after the gate
  // rises the ring is 60 dB below its level just before, and the gate edge
  // makes no step larger than the ring's own.
  it('chokes each mode on the IN2 gate, with no click at the edge', async () => {
    for (const mode of [MODAL, COMB, SYMP]) {
      const engine = await resonator({ pitch: 0.25, mode, damp: 10 })
      const in2 = zeros(0.8)
      in2.fill(5, Math.round(0.4 * SR))
      const out = play(engine, zeros(0.8), { in1: pulses(0.8, [0.001]), in2 })
      const before = out.subarray(Math.round(0.35 * SR), Math.round(0.4 * SR))
      const after = out.subarray(Math.round(0.6 * SR), Math.round(0.65 * SR))
      expect(rms(before), `mode ${mode}`).toBeGreaterThan(0.005)
      expect(rms(after) / rms(before), `mode ${mode}`).toBeLessThan(1e-3)
      let own = 0
      for (let i = 1; i < before.length; i++) own = Math.max(own, Math.abs(before[i] - before[i - 1]))
      const edge = Math.round(0.4 * SR)
      let step = 0
      for (let i = edge; i < edge + 200; i++) step = Math.max(step, Math.abs(out[i] - out[i - 1]))
      expect(step, `mode ${mode}`).toBeLessThan(1.5 * own)
    }
  })

  it('keeps ringing without the damp gate', async () => {
    for (const mode of [MODAL, COMB, SYMP]) {
      const engine = await resonator({ pitch: 0.25, mode, damp: 10 })
      const out = strike(engine, 0.8)
      const before = out.subarray(Math.round(0.35 * SR), Math.round(0.4 * SR))
      const after = out.subarray(Math.round(0.6 * SR), Math.round(0.65 * SR))
      expect(rms(after) / rms(before), `mode ${mode}`).toBeGreaterThan(0.1)
    }
  })

  // The button's trigger starts uninitialized, as Rack's does: run one
  // block first, so the first press counts.
  it('cycles the mode on the button, and the setting reads it back', async () => {
    const engine = await resonator({ mode: MODAL })
    renderJacks(engine, BLOCK / SR)
    for (const want of [COMB, SYMP, MODAL]) {
      press(engine)
      expect(engine.settings()[MODE_SETTING]).toBe(want)
    }
    engine.setSetting(MODE_SETTING, SYMP)
    press(engine)
    expect(engine.settings()[MODE_SETTING]).toBe(MODAL)
  })

  // Each mode has its own sound: at the same strike, Modal (structure 0)
  // rings partial 1 far above its neighbors, the comb cluster at
  // structure 1 puts its combs at 1, 1.75, 2.5 and 4 times the pitch, and
  // the strings at 1, 1.5, 2, 3 and 4 times.
  it('makes a different spectrum in each mode', async () => {
    const at = async (mode) => {
      const engine = await resonator({ pitch: 0.25, struct: mode === COMB ? 1 : 0, mode })
      return hann(strike(engine, 0.6).subarray(Math.round(0.1 * SR)))
    }
    const f = pitchHz(0.25)
    const comb = await at(COMB)
    const symp = await at(SYMP)
    // 1.75 f: a comb in Comb, nothing in Sympathetic.
    expect(powerAt(comb, 1.75 * f, SR) / powerAt(symp, 1.75 * f, SR)).toBeGreaterThan(100)
    // 1.5 f: a string in Sympathetic, nothing in Comb at structure 1.
    expect(powerAt(symp, 1.5 * f, SR) / powerAt(comb, 1.5 * f, SR)).toBeGreaterThan(100)
  })

  // Coming back to a mode, its old state must not ring on. A modal ring cut
  // off by a change to Comb used to resume when the mode came back.
  it('does not resume a stale ring when a mode comes back', async () => {
    const engine = await resonator({ pitch: 0.5, mode: MODAL, damp: 10 })
    const rung = strike(engine, 0.2)
    expect(rms(rung.subarray(Math.round(0.15 * SR)))).toBeGreaterThan(0.05)
    engine.setSetting(MODE_SETTING, COMB)
    play(engine, zeros(0.1))
    engine.setSetting(MODE_SETTING, MODAL)
    const back = play(engine, zeros(0.1))
    expect(span(back)).toBe(0)
    // Comb, then Modal, then Comb: the comb lines start empty too.
    engine.setSetting(MODE_SETTING, COMB)
    strike(engine, 0.2)
    engine.setSetting(MODE_SETTING, MODAL)
    play(engine, zeros(0.1))
    engine.setSetting(MODE_SETTING, COMB)
    expect(span(play(engine, zeros(0.1)))).toBe(0)
  })

  // The longest feedback: full damping in Comb and Sympathetic, with loud
  // noise for 10 s. The soft saturator in each loop keeps it bounded.
  it('stays bounded and moving at full damping with loud noise for 10 s', async () => {
    for (const mode of [COMB, SYMP]) {
      const engine = await resonator({ pitch: 0, mode, damp: 10 })
      const out = play(engine, seededNoise(10, 5))
      const last = out.subarray(out.length - SR)
      expect(last.every(Number.isFinite), `mode ${mode}`).toBe(true)
      expect(span(last), `mode ${mode}`).toBeGreaterThan(1)
      expect(shareAbove(last, 4.9), `mode ${mode}`).toBeLessThan(0.01)
    }
  })

  it('stays bounded when strikes land while the bank still rings', async () => {
    for (const mode of [MODAL, COMB, SYMP]) {
      const engine = await resonator({ pitch: 0, mode, damp: 10 })
      const at = Array.from({ length: 40 }, (_, k) => 0.001 + k * 0.05)
      const out = play(engine, zeros(2.1), { in1: pulses(2.1, at) })
      expect(span(out), `mode ${mode}`).toBeGreaterThan(1)
      expect(shareAbove(out, 4.9), `mode ${mode}`).toBeLessThan(0.01)
    }
  })

  // In silence each filter state snaps to 0 below 1e-15 rather than decay
  // into the subnormal range, so a ring ends at exactly 0 V.
  it('ends a ring at exactly 0 V in silence, in every mode', async () => {
    for (const mode of [MODAL, COMB, SYMP]) {
      const engine = await resonator({ pitch: 0, mode, damp: 0, mix: 0.5 })
      strike(engine, 0.1)
      runSilent(engine, 20)
      const out = play(engine, zeros(0.1))
      expect(
        out.every((v) => v === 0),
        `mode ${mode}`,
      ).toBe(true)
      expect(engine.lights()[0], `mode ${mode}`).toBe(0)
    }
  })

  it('plays on after a NaN on the audio input in Comb and Sympathetic', async () => {
    for (const mode of [COMB, SYMP]) {
      const engine = await resonator({ pitch: 0.5, mode, damp: 5 })
      const xs = sineWave(220, 1, SR, 1)
      xs[1000] = NaN
      const out = play(engine, xs)
      const tail = out.subarray(Math.round(0.5 * SR))
      expect(tail.every(Number.isFinite), `mode ${mode}`).toBe(true)
      expect(span(tail), `mode ${mode}`).toBeGreaterThan(0.5)
      expect(shareAbove(tail, 4.9), `mode ${mode}`).toBeLessThan(0.01)
    }
  })

  // A NaN control goes back to its default: the pitch to 0.5 (A3, 220 Hz),
  // not to 0 (A1).
  it('puts a NaN pitch back to A3', async () => {
    const engine = await resonator({ pitch: 0.2, struct: 0 })
    engine.wm.wm_set_control(PITCH, NaN)
    const out = strike(engine, 0.6).subarray(Math.round(0.1 * SR))
    const c = cents(peakHz(out, 220, SR), 220)
    expect(Math.abs(c)).toBeLessThan(2)
    expect(powerAt(hann(out), 220, SR)).toBeGreaterThan(100 * powerAt(hann(out), 55, SR))
  })

  // The core also snaps the loop low-pass states and the LED level, keeps a
  // NaN control away from its read index (the glue already puts a NaN
  // control back to its default), works out the string ratios only when a
  // control moves (they cost five powf() calls per sample before), and
  // rebuilds the twelve modal filters only when the structure or the
  // damping moves by more than 0.001. None of these changes an output
  // sample, so no test here can see them; the host measurements show them.
})

// Every effect: one bad sample on the audio jack must not stop it for good. A
// filter state that holds a NaN stays NaN, and the output clamp then turns it
// into a steady +5 V.
describe('effects recover from a NaN on the audio input', () => {
  const effects = modules.filter((m) => m.inputs.some((j) => j.kind === 'audio' && j.defaultSource === 'audio'))

  for (const desc of effects) {
    it(`${desc.slug} plays on after a NaN and after a huge voltage`, async () => {
      const jack = desc.inputs.find((j) => j.kind === 'audio').index
      for (const volts of [NaN, Infinity, 1e30]) {
        const { engine } = await load(desc)
        engine.setSource(jack, 'audio', { wave: 2, pitch: 440, level: 5, mode: 0 })
        render(engine, 0.2)
        engine.setSource(jack, 'voltage', { volts })
        const bad = render(engine, 0.1)
        expect(bad.every(Number.isFinite), `${volts} V`).toBe(true)
        // A bad sample counts as silence. The output clamp turns a NaN into
        // +5 V, so an effect that passed the NaN on would sit at the clamp.
        expect(shareAbove(bad.subarray(bad.length / 2), 4.9), `${volts} V`).toBeLessThan(0.01)
        engine.setSource(jack, 'audio', { wave: 2, pitch: 440, level: 5, mode: 0 })
        render(engine, 0.5)
        const out = render(engine, 0.5)
        expect(out.every(Number.isFinite), `${volts} V`).toBe(true)
        expect(span(out), `${volts} V`).toBeGreaterThan(1)
        expect(Math.abs(mean(out)), `${volts} V`).toBeLessThan(0.5)
        expect(engine.lights().every(Number.isFinite), `${volts} V`).toBe(true)
      }
    })
  }
})
