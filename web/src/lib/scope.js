/*
 * Scope capture for one output jack.
 *
 * The worklet cannot send every sample to the page: at 48 kHz that is far more
 * messages than a scope needs. A Scope collects a window of samples, keeps one
 * sample in every `decimate`, and then waits `holdoff` samples before the next
 * window. So the page gets a few dozen short frames each second.
 *
 * Each window starts at a rising zero crossing, like the trigger of a hardware
 * scope, so a steady wave stays still on the screen. If no crossing comes
 * within one window length (a fixed voltage, or a very slow LFO), the window
 * starts anyway.
 *
 * A CV or a gate does not repeat like a wave, so a RollingScope shows it as a
 * strip chart instead: the newest sample at the right edge, and the whole
 * window sent again a few dozen times a second. Each point is the sample with
 * the largest size in its group of `decimate` samples, so a short trigger
 * still shows.
 */

// The volts at the bottom and top of the trace for one output jack. The JSON
// file gives `range` as [low, high]; with no range, the jack kind decides.
const KIND_RANGES = { audio: [-5, 5], cv: [-10, 10], gate: [0, 10] }

export function traceRange(jack) {
  const r = jack.range
  if (Array.isArray(r) && r.length === 2 && Number.isFinite(r[0]) && Number.isFinite(r[1]) && r[1] > r[0]) {
    return [r[0], r[1]]
  }
  return KIND_RANGES[jack.kind] ?? KIND_RANGES.cv
}

// Height on the trace, from 0 (bottom) to 1 (top), for `volts` in the range.
// A value outside the range stays at the edge.
export function traceY([low, high], volts) {
  return Math.min(1, Math.max(0, (volts - low) / (high - low)))
}

export class Scope {
  constructor({ windowSamples = 1024, points = 256, holdoff = 1600 } = {}) {
    this.windowSamples = windowSamples
    this.points = points
    this.decimate = Math.max(1, Math.floor(windowSamples / points))
    this.holdoff = holdoff
    this.state = 'holdoff'
    this.wait = 0
    this.prev = 0
    this.frame = new Float32Array(points)
    this.filled = 0
    this.count = 0
  }

  // Feed one block. Returns a finished frame (a new Float32Array) or null. A
  // block is short compared with a window, so at most one frame ends in it.
  push(block, n = block.length) {
    let done = null
    for (let i = 0; i < n; i++) {
      const v = block[i]
      if (this.state === 'holdoff') {
        if (++this.wait >= this.holdoff) {
          this.state = 'arm'
          this.wait = 0
        }
      } else if (this.state === 'arm') {
        const crossed = this.prev < 0 && v >= 0
        if (crossed || ++this.wait >= this.windowSamples) {
          this.state = 'capture'
          this.filled = 0
          this.count = 0
        }
      }
      if (this.state === 'capture') {
        if (this.count % this.decimate === 0) this.frame[this.filled++] = v
        this.count++
        if (this.filled >= this.points) {
          done = this.frame.slice()
          this.state = 'holdoff'
          this.wait = 0
        }
      }
      this.prev = v
    }
    return done
  }
}

export class RollingScope {
  constructor({ windowSamples = 96000, points = 512, every = 1600 } = {}) {
    this.points = points
    this.decimate = Math.max(1, Math.floor(windowSamples / points))
    this.every = every
    this.ring = new Float32Array(points)
    this.head = 0
    this.count = 0
    this.peak = 0
    this.wait = 0
  }

  // Feed one block. Returns the last window in time order (a new
  // Float32Array), or null if it is not yet time to send one.
  push(block, n = block.length) {
    for (let i = 0; i < n; i++) {
      const v = block[i]
      if (this.count === 0 || Math.abs(v) > Math.abs(this.peak)) this.peak = v
      if (++this.count === this.decimate) {
        this.ring[this.head] = this.peak
        this.head = (this.head + 1) % this.points
        this.count = 0
      }
    }
    this.wait += n
    if (this.wait < this.every) return null
    this.wait = 0
    const frame = new Float32Array(this.points)
    frame.set(this.ring.subarray(this.head), 0)
    frame.set(this.ring.subarray(0, this.head), this.points - this.head)
    return frame
  }
}
