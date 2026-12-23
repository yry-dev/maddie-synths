/*
 * The page side of the bench: start the audio, load the worklet, send it the
 * wasm bytes, and pass messages both ways.
 *
 * This file uses browser APIs (AudioContext, fetch), so it is not in src/lib/.
 * It takes the file URLs from its caller (see src/lib/asset-urls.js), because
 * the development page and the embed find the worklet script in different
 * ways.
 */

// Return a message if this page cannot run a web module, or '' if it can.
// Browsers give AudioWorklet only to secure contexts: https, or localhost. A
// page on plain http from another host has no AudioWorkletNode at all.
export function benchUnsupported() {
  if (typeof window === 'undefined' || !window.isSecureContext) {
    return 'This page cannot play the web module: the browser allows audio worklets only on https or on localhost.'
  }
  if (typeof AudioContext === 'undefined' || typeof AudioWorkletNode === 'undefined') {
    return 'This browser has no AudioWorklet, so it cannot play the web module.'
  }
  return ''
}

async function fetchWasm(url) {
  let r
  try {
    r = await fetch(url)
  } catch {
    throw new Error(`Cannot load the web module from ${url}. Check the network connection.`)
  }
  if (!r.ok) throw new Error(`Cannot load the web module from ${url} (HTTP ${r.status}).`)
  return r.arrayBuffer()
}

async function addWorklet(ctx, url) {
  try {
    await ctx.audioWorklet.addModule(url)
  } catch {
    throw new Error(`Cannot load the audio worklet from ${url}.`)
  }
}

// Start the bench for one web module. Call this from a click handler: a
// browser starts audio only after the reader acts on the page.
// `state` holds the starting controls, settings, sources, bpm and volume.
// `urls` holds the `wasm` and `worklet` URLs.
// `onMessage` gets every message from the worklet ('state', 'scope', 'error'),
// and 'fault' if the processor fails.
export async function startBench(desc, state, urls, onMessage) {
  const unsupported = benchUnsupported()
  if (unsupported) throw new Error(unsupported)
  const ctx = new AudioContext()
  try {
    const [bytes] = await Promise.all([fetchWasm(urls.wasm), addWorklet(ctx, urls.worklet)])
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
