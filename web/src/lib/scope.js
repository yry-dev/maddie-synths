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
 */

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
