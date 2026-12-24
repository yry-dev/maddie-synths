/*
 * The AudioWorkletProcessor that runs the bench.
 *
 * Keep this file thin: the work is in src/lib/bench.js, which Vitest can run in
 * node. This file only moves messages and audio between the page and the
 * bench engine.
 *
 * A worklet cannot fetch, so the page fetches the wasm bytes and sends them in
 * the 'init' message with the starting state of every control, setting and
 * source. After that the page sends one message for each change, and this
 * processor sends back the LED values, the settings and scope frames.
 *
 * The reader hears every audio output, and the monitor tone
 * (src/lib/monitor.js) for the CV or gate output that the monitor choice
 * names.
 */

import { BLOCK, SOURCE_KINDS } from '../lib/sources.js'
import { BenchEngine, instantiateWebModule } from '../lib/bench.js'
import { MonitorTone } from '../lib/monitor.js'
import { RollingScope, Scope } from '../lib/scope.js'

// About 30 state messages a second: enough for an LED, cheap for the port.
const STATE_HZ = 30

// The jacks carry Eurorack volts. 5 V is full scale at the speakers.
const VOLTS_TO_AUDIO = 1 / 5

class BenchProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.engine = null
    this.scopes = []
    this.volume = 0
    this.sinceState = 0
    this.held = []
    this.monitor = null
    this.monitorIndex = null
    this.monitorBuf = new Float32Array(BLOCK)
    this.port.onmessage = (e) => this.onMessage(e.data)
  }

  async init({ bytes, desc, state }) {
    try {
      const wm = await instantiateWebModule(bytes)
      const engine = new BenchEngine(wm, desc, sampleRate, { bpm: state.bpm })
      for (const [index, value] of Object.entries(state.controls)) engine.setControl(Number(index), value)
      for (const [index, value] of Object.entries(state.settings)) engine.setSetting(Number(index), value)
      for (const [index, s] of Object.entries(state.sources)) engine.setSource(Number(index), s.kind, s.params)
      this.volume = state.volume
      this.monitor = new MonitorTone(sampleRate)
      this.monitorIndex = state.monitor ?? null
      // An audio output shows a few cycles. A CV or gate output shows the last
      // two seconds as a strip chart, so a slow LFO or a clock is visible.
      this.scopes = desc.outputs.map((jack) =>
        jack.kind === 'audio'
          ? new Scope({ windowSamples: 1024, points: 256, holdoff: Math.round(sampleRate / 20) })
          : new RollingScope({ windowSamples: Math.round(sampleRate * 2), points: 512, every: sampleRate / STATE_HZ }),
      )
      this.engine = engine
      // Changes that came while the wasm compiled were held; apply them now.
      for (const msg of this.held) this.onMessage(msg)
      this.held = []
      this.port.postMessage({ type: 'ready', sampleRate })
    } catch (err) {
      this.port.postMessage({ type: 'error', message: String(err) })
    }
  }

  onMessage(msg) {
    if (msg.type === 'init') {
      this.init(msg)
      return
    }
    const engine = this.engine
    if (!engine) {
      this.held.push(msg)
      return
    }
    switch (msg.type) {
      case 'control':
        engine.setControl(msg.index, msg.value)
        break
      case 'setting':
        engine.setSetting(msg.index, msg.value)
        break
      case 'source':
        if (SOURCE_KINDS[msg.kind]) engine.setSource(msg.index, msg.kind, msg.params)
        break
      case 'fire':
        engine.fire(msg.index)
        break
      case 'bpm':
        engine.setBpm(msg.value)
        break
      case 'volume':
        this.volume = msg.value
        break
      case 'monitor':
        this.monitorIndex = msg.index ?? null
        break
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0]
    const engine = this.engine
    if (!engine || out.length === 0) return true
    const frames = out[0].length

    // A render quantum is 128 frames today, but the Web Audio spec allows other
    // sizes. Run the web module in blocks of at most BLOCK.
    for (let start = 0; start < frames; start += BLOCK) {
      const n = Math.min(BLOCK, frames - start)
      const jacks = engine.process(n)
      let monitored = null
      for (let j = 0; j < jacks.length; j++) {
        const { jack, buf } = jacks[j]
        const frame = this.scopes[j].push(buf, n)
        if (frame) this.port.postMessage({ type: 'scope', index: jack.index, data: frame }, [frame.buffer])
        if (jack.index === this.monitorIndex) monitored = jacks[j]
        if (jack.kind !== 'audio') continue
        const gain = this.volume * VOLTS_TO_AUDIO
        for (const channel of out) {
          for (let i = 0; i < n; i++) channel[start + i] += buf[i] * gain
        }
      }
      // The tone runs on every block, also with the monitor off, so that it
      // fades out instead of stopping at once.
      const tone = this.monitorBuf
      this.monitor.fill(tone, monitored?.buf, monitored?.jack, n)
      for (const channel of out) {
        for (let i = 0; i < n; i++) channel[start + i] += tone[i] * this.volume
      }
    }

    this.sinceState += frames
    if (this.sinceState >= sampleRate / STATE_HZ) {
      this.sinceState = 0
      this.port.postMessage({ type: 'state', lights: engine.lights(), settings: engine.settings() })
    }
    return true
  }
}

registerProcessor('maddie-web-module-bench', BenchProcessor)
