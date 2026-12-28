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
