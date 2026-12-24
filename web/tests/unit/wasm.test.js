// Load each built web module in node and run it on the bench engine. This
// tests the real wasm, so `make web-wasm` must run first; the test fails with
// that instruction if a wasm file is missing.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { BenchEngine, instantiateWebModule } from '../../src/lib/bench.js'
import { traceRange } from '../../src/lib/scope.js'
import { BLOCK, sourceKindsFor } from '../../src/lib/sources.js'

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

  it('moves every output with no NaN at its defaults, inside its trace range', async () => {
    const { engine } = await load(desc)
    const { outs } = renderAll(engine, 0.25)
    desc.outputs.forEach((jack, j) => {
      const out = outs[j]
      const [low, high] = traceRange(jack)
      expect(
        out.every((v) => Number.isFinite(v)),
        jack.short,
      ).toBe(true)
      expect(span(out), jack.short).toBeGreaterThan(0.1)
      expect(Math.min(...out), jack.short).toBeGreaterThanOrEqual(low)
      expect(Math.max(...out), jack.short).toBeLessThanOrEqual(high)
    })
  })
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
