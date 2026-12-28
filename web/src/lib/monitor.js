/*
 * The monitor tone: a simple sine that lets the reader hear a CV or a gate
 * output, for a web module that makes no sound of its own.
 *
 * On a CV output, the voltage sets the pitch. The jack's trace range (from its
 * JSON file) spans MONITOR_SPAN_OCTAVES, and the middle of the range plays
 * MONITOR_BASE_HZ. So a 0..10 V jack plays 5 V at the base pitch and moves
 * 0.3 octave per volt, and a +/-5 V jack plays 0 V at the base pitch. Every
 * CV jack then uses the same span of pitch, whatever its voltage range.
 * MONITOR_MIN_HZ and MONITOR_MAX_HZ are only a guard. On a gate output, the
 * tone plays at MONITOR_BASE_HZ while the gate is open. A trigger of 1 to 5 ms
 * is shorter than the fade, so it would be nearly silent: after each rise the
 * tone holds for at least GATE_HOLD_SECONDS, but for no more than
 * GATE_HOLD_SHARE of the time since the rise before, so a fast train of
 * triggers stays a train of separate notes. A gate longer than the hold
 * sounds exactly as long as it is open.
 *
 * The level always moves in a short fade, so the tone does not click when the
 * monitor starts, stops, or follows a gate. This file runs in the AudioWorklet
 * and in Vitest, so it uses no browser API.
 */

import { traceRange } from './scope.js'

export const MONITOR_BASE_HZ = 220
export const MONITOR_SPAN_OCTAVES = 3
export const MONITOR_MIN_HZ = 55
export const MONITOR_MAX_HZ = 1760

// Peak level of the tone before the bench volume: half of full scale.
export const MONITOR_LEVEL = 0.5

// Time constant of the level fade. After five of these (25 ms) the fade is
// complete.
export const FADE_SECONDS = 0.005

// The shortest time the tone sounds after a gate rises, and the largest share
// of the time between two rises that the hold may take.
export const GATE_HOLD_SECONDS = 0.012
export const GATE_HOLD_SHARE = 0.5

// The same thresholds as the Schmitt triggers in the glue files: a gate opens
// at 1 V and closes at 0.1 V.
const GATE_HIGH = 1
const GATE_LOW = 0.1

// The output kinds that the monitor can play. An audio output is heard
// directly, so it needs no monitor.
export const MONITOR_KINDS = ['cv', 'gate']

// The output jacks that the monitor can play.
export function monitorChoices(outputs) {
  return outputs.filter((j) => MONITOR_KINDS.includes(j.kind))
}

// The monitor choice on a new bench: off for a web module with an audio
// output, so that output is what the reader hears; else the first CV or gate
// output, so the reader hears something at once. Returns a jack index or null.
export function defaultMonitor(outputs) {
  if (outputs.some((j) => j.kind === 'audio')) return null
  return monitorChoices(outputs)[0]?.index ?? null
}

// Pitch in Hz for a CV in volts on a jack with the trace range [low, high].
export function monitorFrequency(volts, [low, high]) {
  if (!Number.isFinite(volts)) return volts > 0 ? MONITOR_MAX_HZ : MONITOR_MIN_HZ
  const octaves = ((volts - (low + high) / 2) * MONITOR_SPAN_OCTAVES) / (high - low)
  return Math.min(MONITOR_MAX_HZ, Math.max(MONITOR_MIN_HZ, MONITOR_BASE_HZ * 2 ** octaves))
}

export class MonitorTone {
  constructor(sampleRate) {
    this.sampleRate = sampleRate
    this.fade = 1 - Math.exp(-1 / (FADE_SECONDS * sampleRate))
    this.phase = 0
    this.gain = 0
    this.gateOpen = false
    // Samples left in the hold after a gate rise, and samples since the last
    // rise (null before the first rise on this jack). The count stops at one
    // second, which is far longer than any hold.
    this.holdLeft = 0
    this.sinceRise = null
    this.holdMax = Math.round(GATE_HOLD_SECONDS * sampleRate)
    // The last pitch. The tone keeps it while it fades out, so the fade does
    // not jump to another pitch.
    this.freq = MONITOR_BASE_HZ
    this.jackIndex = null
  }

  // Write n samples of the tone into out. `input` is the monitored output
  // jack's block in volts, and `jack` is that jack's JSON description (its
  // kind is 'cv' or 'gate'). With no input or another kind the tone fades out
  // at its last pitch, and fill() keeps the phase, so the next start is smooth
  // too.
  fill(out, input, jack, n) {
    const kind = jack?.kind
    const on = input && MONITOR_KINDS.includes(kind)
    // A new jack starts with its gate closed: the gate state of the last jack
    // says nothing about this one.
    const index = on ? jack.index : null
    if (index !== this.jackIndex) {
      this.jackIndex = index
      this.gateOpen = false
      this.holdLeft = 0
      this.sinceRise = null
    }
    const range = on ? traceRange(jack) : null
    let freq = this.freq
    for (let i = 0; i < n; i++) {
      let target = 0
      if (on) {
        const v = input[i]
        if (kind === 'gate') {
          if (this.sinceRise !== null && this.sinceRise < this.sampleRate) this.sinceRise++
          if (this.holdLeft > 0) this.holdLeft--
          if (this.gateOpen && v <= GATE_LOW) this.gateOpen = false
          else if (!this.gateOpen && v >= GATE_HIGH) {
            this.gateOpen = true
            const share = this.sinceRise === null ? this.holdMax : Math.floor(GATE_HOLD_SHARE * this.sinceRise)
            this.holdLeft = Math.min(this.holdMax, share)
            this.sinceRise = 0
          }
          target = this.gateOpen || this.holdLeft > 0 ? MONITOR_LEVEL : 0
          freq = MONITOR_BASE_HZ
        } else {
          freq = monitorFrequency(v, range)
          target = MONITOR_LEVEL
        }
      }
      this.gain += (target - this.gain) * this.fade
      out[i] = this.gain * Math.sin(2 * Math.PI * this.phase)
      this.phase += freq / this.sampleRate
      this.phase -= Math.floor(this.phase)
    }
    this.freq = freq
  }
}
