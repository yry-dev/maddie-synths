/*
 * The bench engine: one web module, the sources that feed its input jacks,
 * and the bench clock.
 *
 * The engine owns the wasm instance. For each block it lets every source fill
 * its jack's input buffer, calls wm_process once, and returns the output
 * buffers. It runs inside the AudioWorklet in the browser and inside Vitest in
 * node, so it uses no browser API.
 *
 * The wasm interface is fixed for every web module (web/modules/web_module.h).
 * The module's JSON description says which index is which.
 */

import { BLOCK, createSource, createTransport } from './sources.js'

// Instantiate a web module's wasm bytes and return its exports. A web module
// imports nothing, so the import object is empty.
export async function instantiateWebModule(bytes) {
  const { instance } = await WebAssembly.instantiate(bytes, {})
  const exports = instance.exports
  // Emscripten's --no-entry build exports _initialize, which runs the static
  // constructors. Call it once, before any other export.
  if (typeof exports._initialize === 'function') exports._initialize()
  return exports
}

// A control's value in the JSON file's own range, scaled to the 0..1 that
// wm_set_control takes. A button (momentary) and a latch (a toggle that stays
// where the reader puts it) have no range: each is 0 or 1.
export function normalizeControl(control, value) {
  if (control.type === 'button' || control.type === 'latch') return value > 0.5 ? 1 : 0
  const { min = 0, max = 1 } = control
  let v = control.snap ? Math.round(value) : value
  v = Math.min(max, Math.max(min, v))
  return max === min ? 0 : (v - min) / (max - min)
}

export class BenchEngine {
  constructor(exports, desc, sampleRate, { bpm = 120 } = {}) {
    this.wm = exports
    this.desc = desc
    this.transport = createTransport(sampleRate, bpm)
    exports.wm_init(sampleRate)

    // The jack buffers are static arrays in the wasm memory. The memory cannot
    // grow (the build fixes its size), so these views stay valid.
    // A glue file returns a null pointer (0) for an index it does not have. A
    // view at address 0 would read and write unrelated wasm memory, so stop
    // here: the JSON description and the glue file disagree.
    const view = (ptr, kind, jack) => {
      if (!ptr) throw new Error(`${desc.slug}: the web module has no ${kind} jack ${jack.index} (${jack.name})`)
      return new Float32Array(exports.memory.buffer, ptr, BLOCK)
    }
    this.inputs = desc.inputs.map((jack) => ({ jack, buf: view(exports.wm_input(jack.index), 'input', jack) }))
    this.outputs = desc.outputs.map((jack) => ({ jack, buf: view(exports.wm_output(jack.index), 'output', jack) }))
    this.sources = new Map(desc.inputs.map((jack) => [jack.index, createSource('off')]))

    // A button pressed and released between two blocks would never reach the
    // wasm, because the glue reads controls once per block. So a press holds
    // until one block has run, and a release that comes earlier waits for it.
    this.unseenPresses = new Set()
    this.releaseAfterBlock = new Set()

    for (const c of desc.controls) this.setControl(c.index, c.type === 'button' ? 0 : c.default)
    for (const s of desc.settings) this.setSetting(s.index, s.default)
  }

  control(index) {
    return this.desc.controls.find((c) => c.index === index)
  }

  // Set a control in the JSON file's range (a chord number, a 0..1 mix, a
  // button's or a latch's 0 or 1). Only a button needs the press rule below:
  // a latch holds its value for many blocks.
  setControl(index, value) {
    const c = this.control(index)
    if (!c) return
    const v = normalizeControl(c, value)
    if (c.type === 'button') {
      if (v === 1) {
        this.unseenPresses.add(index)
        this.releaseAfterBlock.delete(index)
      } else if (this.unseenPresses.has(index)) {
        this.releaseAfterBlock.add(index)
        return
      }
    }
    this.wm.wm_set_control(index, v)
  }

  setSetting(index, value) {
    this.wm.wm_set_setting(index, value)
  }

  // Settings as the web module holds them now. A button or a trigger can
  // change a setting inside the wasm, so the page reads them back from here.
  settings() {
    return this.desc.settings.map((s) => this.wm.wm_get_setting(s.index))
  }

  lights() {
    return this.desc.lights.map((l) => this.wm.wm_light(l.index))
  }

  // A new kind makes a new source. The same kind with new parameters updates
  // the source in place, so an LFO keeps its phase and a trigger pulse is not
  // cut short.
  setSource(index, kind, params) {
    const current = this.sources.get(index)
    if (!current) return
    if (current.kind === kind) current.update(params)
    else this.sources.set(index, createSource(kind, params))
  }

  // Fire the manual trigger on one jack. Other source kinds ignore it.
  fire(index) {
    this.sources.get(index)?.fire()
  }

  setBpm(bpm) {
    if (bpm > 0) this.transport.bpm = bpm
  }

  // Run one block of n samples (n <= BLOCK). Returns the output buffers; they
  // are views into the wasm memory, so read them before the next call.
  process(n = BLOCK) {
    for (const { jack, buf } of this.inputs) this.sources.get(jack.index).fill(buf, n, this.transport)
    this.wm.wm_process(n)
    this.transport.advance(n)

    // Every press has now run for one block, so a release may go straight in.
    for (const index of this.releaseAfterBlock) this.wm.wm_set_control(index, 0)
    this.releaseAfterBlock.clear()
    this.unseenPresses.clear()
    return this.outputs
  }
}
