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

it('finds at least one web module description', () => {
  expect(modules.length).toBeGreaterThan(0)
})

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

  // Each module gets exactly one of the next two tests. A module with no
  // trigger or gate input must make every output move on its own, as a
  // reader first sees it.
  if (!hasTriggerInput) {
    it('moves every output with every source off', async () => {
      const { engine } = await load(desc)
      const { outs } = renderAll(engine, 0.25)
      expectInRange(outs)
      desc.outputs.forEach((jack, j) => expect(span(outs[j]), jack.short).toBeGreaterThan(0.1))
    })
  }

  // A sequencer or an envelope waits for a trigger. So start from the
  // module's default sources, as a new bench does, and send one manual
  // trigger to each trigger or gate input that has no default source, as a
  // reader would.
  if (hasTriggerInput) {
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

  // envPotDivisor (sc_math.h): the 33-point table and its log interpolation.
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
  const CV = 2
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
    const out = [...engine.process()[0].buf]
    const ins = [...engine.inputs[0].buf]
    for (let i = 0; i < octave; i++) {
      engine.setControl(OCT, 1)
      engine.setControl(OCT, 0)
      for (let b = 0; b < 2; b++) {
        out.push(...engine.process()[0].buf)
        ins.push(...engine.inputs[0].buf)
      }
    }
    const run = renderJacks(engine, seconds)
    return {
      engine,
      out: Float32Array.from([...out, ...run.outs[0]]),
      cvIn: Float32Array.from([...ins, ...run.ins[0]]),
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

  it('describes one +/-5 V audio output and a 1 V/oct input, and leaves out the unused IN1 and IN2', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['OUT', 'audio', [-5, 5]]])
    expect(desc.inputs.map((j) => [j.index, j.short, j.kind])).toEqual([[CV, 'CV', 'voct']])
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
  // The Rack module's kept values at reset: knob 1 (pitch, decay) and knob 2
  // (op ratio, ratio env).
  const KEPT = { a1: 0.15, b1: 0.5, a2: 0.2, b2: 0 }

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

  // Bring the four kept values to `kept` the way a reader does on the page:
  // turn each knob through the value it keeps, then to the new value, in
  // both modes. Ends in Mode 0 with the knobs on a1 and a2.
  function setKept(engine, kept) {
    turn(engine, KNOB1, kept.a1)
    turn(engine, KNOB2, kept.a2)
    press(engine)
    turn(engine, KNOB1, KEPT.b1)
    turn(engine, KNOB1, kept.b1)
    turn(engine, KNOB2, KEPT.b2)
    turn(engine, KNOB2, kept.b2)
    press(engine)
    turn(engine, KNOB1, kept.a1)
    turn(engine, KNOB2, kept.a2)
  }

  async function fmDrum({
    kept = KEPT,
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
    engine.setControl(KNOB3, index)
    setKept(engine, { ...KEPT, ...kept })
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

  it('picks up a paged knob only when it reaches or crosses the kept value, so a mode change never jumps', async () => {
    const { engine } = await fmDrum({ trig: ['trigger'], seconds: 0.01 })
    const pitch15 = strike(engine)
    // Mode 1 keeps decay 0.5. Knob 1 moves from 0.15 to 0.3 and 0.4: it
    // neither reaches nor crosses 0.5, so it changes nothing.
    press(engine)
    turn(engine, KNOB1, 0.3)
    turn(engine, KNOB1, 0.4)
    // Back to Mode 0, which keeps pitch 0.15. The knob at 0.4 moves to 0.3:
    // still above 0.15, so the strike sounds the same as before.
    press(engine)
    turn(engine, KNOB1, 0.3)
    expect(worstDiff(strike(engine), pitch15)).toBe(0)
    // A jump from 0.3 to 0.05 crosses 0.15, so the knob takes over; then
    // 0.6 raises the pitch.
    turn(engine, KNOB1, 0.05)
    turn(engine, KNOB1, 0.6)
    const pitch60 = strike(engine)
    expect(risingZeroCrossings(pitch60)).toBeGreaterThan(2 * risingZeroCrossings(pitch15))
    // The decay kept 0.5 the whole time: the same as a fresh module at those
    // values.
    const fresh = await fmDrum({ kept: { a1: 0.6 }, trig: ['trigger'], seconds: 0.01 })
    expect(worstDiff(strike(fresh.engine), pitch60)).toBe(0)
  })

  it('takes over when a knob jumps from below the kept value to above it in one move', async () => {
    const { engine } = await fmDrum({ trig: ['trigger'], seconds: 0.01 })
    // Mode 1 keeps decay 0.5; knob 1 sits at 0.15, below it. One jump to
    // 0.9, as Page Up or a fast drag makes, passes 0.5 between two reads.
    press(engine)
    turn(engine, KNOB1, 0.9)
    const jumped = strike(engine)
    const fresh = await fmDrum({ kept: { b1: 0.9 }, trig: ['trigger'], seconds: 0.01 })
    expect(worstDiff(jumped, strike(fresh.engine))).toBe(0)
    const kept = await fmDrum({ trig: ['trigger'], seconds: 0.01 })
    expect(worstDiff(jumped, strike(kept.engine))).toBeGreaterThan(0.5)
  })

  it('does not see a crossing on the first block after Start, when Mode and knob 1 are set before it', async () => {
    // Mode chosen before Start, or Stop then Start in Mode 1: the page sends
    // knob 1 at 0.8 and Mode 1 before the first block. The kept decay (0.5)
    // must stay, because the knob never moved past it.
    const { engine } = await load(desc)
    engine.setControl(KNOB1, 0.8)
    engine.setSetting(MODE_SETTING, 1)
    engine.setSource(IN1, 'trigger')
    engine.process()
    const out = strike(engine)
    const fresh = await fmDrum({ trig: ['trigger'], seconds: 0.01 })
    expect(worstDiff(out, strike(fresh.engine))).toBe(0)
  })

  it('takes over when a knob that sits exactly on the kept value jumps away', async () => {
    // Mode 0 with knob 1 on 0.5, the same as the decay that Mode 1 keeps.
    // The button press and a jump to 0.9 land in one block: the knob was on
    // the kept value before the jump, so it takes over.
    const { engine } = await fmDrum({ kept: { a1: 0.5 }, trig: ['trigger'], seconds: 0.01 })
    pressButton(engine, MODE)
    engine.setControl(KNOB1, 0.9)
    engine.process()
    engine.process()
    expect(engine.settings()[MODE_SETTING]).toBe(1)
    const out = strike(engine)
    const fresh = await fmDrum({ kept: { a1: 0.5, b1: 0.9 }, trig: ['trigger'], seconds: 0.01 })
    expect(worstDiff(out, strike(fresh.engine))).toBe(0)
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
  const [IN1, IN2] = [0, 1]
  const BANK = 0
  const KNOBS = [PITCH, CLIP, DECAY, START, END, CURVE]
  const defaults = () => Object.fromEntries(KNOBS.map((i) => [i, desc.controls[i].default]))

  // Set the six knobs (in their JSON ranges) and the bank, then run.
  async function kick({
    knobs = {},
    bank = 0,
    trig = ['clock'],
    accent = null,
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
  // (KickCore.h) and sc::softClipTanh (sc_dsp.h). It returns the audio volts
  // and the LED per sample.
  function rackReference({ knobs, bank, ins, sampleRate }) {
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

  it('describes six paged knobs on three holes, a bank setting, a clocked trigger, an accent gate, and leaves out the unused CV jack', () => {
    expect(desc.outputs.map((j) => [j.short, j.kind, traceRange(j)])).toEqual([['OUT', 'audio', [-5, 5]]])
    expect(desc.inputs.map((j) => [j.index, j.short, j.kind])).toEqual([
      [IN1, 'IN1', 'trigger'],
      [IN2, 'IN2', 'gate'],
    ])
    expect(desc.inputs.map(initialSourceKind)).toEqual(['clock', 'off'])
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
