/*
 * Knob math and value text for the panel. Pure functions, so Vitest can test
 * them without a browser.
 */

// Rack's RoundKnob sweeps from -0.83 pi to +0.83 pi radians (0 is straight up).
const SWEEP = 0.83 * Math.PI

// Vertical drag distance, in CSS pixels, that moves a knob over its whole
// range. Shift-drag is ten times finer.
export const DRAG_PIXELS = 200

// Knob angle in degrees, clockwise from straight up. Every MOD1 and MOD2 Rack
// module wraps its knobs in Reversed<> (rack-plugins/src/plugin.hpp), because
// the hardware pots are wired in reverse: the lowest value points to the
// right and the highest to the left. Match that look.
export function knobAngle(control, value) {
  const { min = 0, max = 1 } = control
  const t = max === min ? 0 : (value - min) / (max - min)
  return ((SWEEP - 2 * SWEEP * t) * 180) / Math.PI
}

export function clampControl(control, value) {
  const { min = 0, max = 1 } = control
  return Math.min(max, Math.max(min, value))
}

// The value after a vertical drag of dy pixels (positive dy is down). Drag up
// to raise the value, as in Rack. A snapped control rounds only when the page
// shows or sends the value, so a slow drag still moves it.
export function dragValue(control, startValue, dy, fine = false) {
  const { min = 0, max = 1 } = control
  const range = (max - min) / (fine ? DRAG_PIXELS * 10 : DRAG_PIXELS)
  return clampControl(control, startValue - dy * range)
}

// One arrow-key step: a whole step for a snapped control, else 1% of the
// range. Page Up and Page Down move ten steps.
export function keyStep(control) {
  const { min = 0, max = 1 } = control
  return control.snap ? 1 : (max - min) / 100
}

export function sentValue(control, value) {
  return control.snap ? Math.round(value) : value
}

// True when a latch's `choices` are usable: an array of exactly two non-empty
// strings. Index 0 names the off state and index 1 the on state, in the order
// of the Rack switch's labels.
export function validLatchChoices(choices) {
  return (
    Array.isArray(choices) && choices.length === 2 && choices.every((n) => typeof n === 'string' && n.trim() !== '')
  )
}

// Text for a screen reader and for the value readout. A latch is on above 0.5,
// as in bench.js. A latch with bad `choices` says on or off.
export function controlText(control, value) {
  if (control.type === 'latch') {
    const on = value > 0.5
    if (validLatchChoices(control.choices)) return control.choices[on ? 1 : 0]
    return on ? 'on' : 'off'
  }
  const v = sentValue(control, value)
  if (control.choices) return control.choices[v] ?? String(v)
  const shown = v * (control.displayScale ?? 1)
  const text = Math.abs(shown) >= 10 ? shown.toFixed(0) : shown.toFixed(2)
  return control.unit ? `${text} ${control.unit}` : text
}
