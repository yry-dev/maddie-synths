/*
 * The page side of the bench: start the audio, load the worklet, send it the
 * wasm bytes, and pass messages both ways.
 *
 * This file uses browser APIs (AudioContext, fetch), so it is not in src/lib/.
 */

// `?worker&url` makes Vite bundle the worklet and everything it imports into
// one script and give back its URL. In `pnpm dev` the URL serves the worklet
// as an ES module with its imports resolved by Vite.
import workletUrl from './worklet/bench-processor.js?worker&url'

// Wasm files and panel SVGs sit in public/ (make web puts them there), so they
// keep fixed names. BASE_URL is './' (see vite.config.js), so the URLs are
// relative to the page.
export const wasmUrl = (desc) => `${import.meta.env.BASE_URL}wasm/${desc.slug}.wasm`
export const panelUrl = (desc) => `${import.meta.env.BASE_URL}panels/${desc.panel.svg}`

// Start the bench for one web module. Call this from a click handler: a
// browser starts audio only after the reader acts on the page.
// `state` holds the starting controls, settings, sources, bpm and volume.
// `onMessage` gets every message from the worklet ('state', 'scope', 'error'),
// and 'fault' if the processor fails.
export async function startBench(desc, state, onMessage) {
  // Browsers give AudioWorklet only to secure contexts: https, or localhost.
  // A page on plain http from another host has no audioWorklet at all.
  if (typeof AudioContext === 'undefined' || !window.isSecureContext) {
    throw new Error('This browser cannot run the web module here. Open the page over https or from localhost.')
  }
  const ctx = new AudioContext()
  try {
    if (!ctx.audioWorklet) throw new Error('This browser has no AudioWorklet, so it cannot run the web module.')
    const [bytes] = await Promise.all([
      fetch(wasmUrl(desc)).then((r) => {
        if (!r.ok) throw new Error(`Cannot load ${wasmUrl(desc)} (HTTP ${r.status}). Run make web-wasm.`)
        return r.arrayBuffer()
      }),
      ctx.audioWorklet.addModule(workletUrl),
    ])
    const node = new AudioWorkletNode(ctx, 'maddie-web-module-bench', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    })
    // An exception in the worklet's process() stops the processor for good.
    // Tell the page, so it does not show the bench as running.
    node.onprocessorerror = () => onMessage({ type: 'fault' })
    const ready = new Promise((resolve, reject) => {
      node.port.onmessage = (e) => {
        const msg = e.data
        if (msg.type === 'ready') resolve()
        else if (msg.type === 'error') reject(new Error(msg.message))
        onMessage(msg)
      }
    })
    node.port.postMessage({ type: 'init', bytes, desc, state }, [bytes])
    await ready
    node.connect(ctx.destination)
    await ctx.resume()
    return {
      sampleRate: ctx.sampleRate,
      send: (msg) => node.port.postMessage(msg),
      stop: () => {
        node.disconnect()
        return ctx.close()
      },
    }
  } catch (err) {
    ctx.close()
    throw err
  }
}
