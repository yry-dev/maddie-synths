/*
 * The browser side of the Sample bank builder: decode a file to mono at the
 * firmware's sample rate, and play a slot for the preview.
 *
 * This file uses Web Audio, so it is not in src/lib/ and has no tests. The
 * sums are in src/lib/sample-pcm.js and src/lib/sample-bank.js. The preview is
 * not a web module: it uses no wasm file and no worklet, only an
 * AudioBufferSourceNode per trigger.
 */

import { SAMPLE_RATE } from './lib/sample-bank.js'
import { fromPcm16, mixToMono } from './lib/sample-pcm.js'

// Web Audio contexts and buffers take a whole number of hertz in some
// browsers. The firmware rate is 36,621.09375 Hz; 36,621 Hz is 2.6 parts per
// million slower, far below what an ear can hear.
const AUDIO_RATE = Math.round(SAMPLE_RATE)

// The preview's output level. Normalized slots peak at 95% of full scale,
// which is loud next to other browser audio.
const PREVIEW_GAIN = 0.5

// Return a message if this browser cannot run the builder, or '' if it can.
export function builderUnsupported() {
  if (typeof OfflineAudioContext === 'undefined' || typeof AudioContext === 'undefined') {
    return 'This browser has no Web Audio, so it cannot read sound files.'
  }
  return ''
}

// Decode one file and return its mono mix at the firmware rate, as a
// Float32Array. decodeAudioData() always resamples to the rate of its
// context, so an OfflineAudioContext at the firmware rate decodes and
// resamples in one step. That is one resampling, not two, and in Chrome it
// uses the decoder's sinc resampler, which is better than the linear one that
// a buffer source at another rate gets. Any format that the browser can
// decode works. A file that it cannot decode throws an Error with a message
// for the reader.
export async function decodeToMono(file) {
  const ctx = new OfflineAudioContext(1, 1, AUDIO_RATE)
  let buffer
  try {
    // Reading the file can fail too (it moved, or the disk is gone), so it
    // gets the same plain message.
    const bytes = await file.arrayBuffer()
    buffer = await ctx.decodeAudioData(bytes)
  } catch {
    throw new Error('The browser cannot read this file as sound.')
  }
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c))
  return mixToMono(channels)
}

// The preview player. It makes its AudioContext on the first play, because a
// browser starts audio only after the reader acts on the page. One sound plays
// at a time: each play() cuts the sound before it, as a new trigger does on
// the unit.
export function createPreviewPlayer() {
  let ctx = null
  let gain = null
  let source = null
  // One AudioBuffer per PCM array, so a fast clock does not convert the same
  // slot again on each trigger. A new conversion (a new file, or the
  // normalization switch) makes a new array, and the old buffer goes with the
  // old array.
  const buffers = new WeakMap()

  // Make the AudioContext, or wake it. Safari, and every browser on iOS, start
  // audio only inside a real gesture (a click, a pointerup, a key press, a
  // checkbox change), so the page calls this from such handlers. resume() can
  // still refuse; the next gesture tries again, so the refusal is dropped.
  function unlock() {
    if (!ctx) {
      ctx = new AudioContext()
      gain = ctx.createGain()
      gain.gain.value = PREVIEW_GAIN
      gain.connect(ctx.destination)
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {})
  }

  function stop() {
    if (!source) return
    source.onended = null
    source.stop()
    source.disconnect()
    source = null
  }

  // Play 16-bit PCM bytes (a slot's `pcm`) at `rate` times normal speed. The
  // rate is read once, at the trigger, as the firmware reads POT1.
  // `onEnded` runs when the sound plays to its end, not when it is cut.
  function play(pcm, rate, onEnded = () => {}) {
    unlock()
    stop()
    if (pcm.length < 2) return
    let buffer = buffers.get(pcm)
    if (!buffer) {
      const samples = fromPcm16(pcm)
      buffer = ctx.createBuffer(1, samples.length, AUDIO_RATE)
      buffer.copyToChannel(samples, 0)
      buffers.set(pcm, buffer)
    }
    const node = ctx.createBufferSource()
    node.buffer = buffer
    node.playbackRate.value = rate
    node.connect(gain)
    node.onended = () => {
      if (source !== node) return
      source = null
      onEnded()
    }
    node.start()
    source = node
  }

  function close() {
    stop()
    if (ctx) ctx.close()
    ctx = null
  }

  return { unlock, play, stop, close }
}
