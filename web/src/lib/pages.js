/*
 * Paged controls: two or more controls that share one hole on the panel, of
 * which a setting picks the one shown. Rack's mod2-kick pages its three knobs
 * between two banks this way.
 *
 * In the JSON, such a control carries "page": { "setting": <setting index>,
 * "value": <integer> }. The panel draws it only while that setting holds that
 * value. A hidden control keeps its value, in the page state and in the wasm,
 * so it shows the same value when its page comes back, as the Rack knob does.
 *
 * Pure functions, so Vitest can test them without a browser.
 */

// The control's page, or null for a control on every page. A page needs an
// integer setting index and an integer value.
export function controlPage(control) {
  const p = control?.page
  if (!p || typeof p !== 'object') return null
  if (!Number.isInteger(p.setting) || !Number.isInteger(p.value)) return null
  return { setting: p.setting, value: p.value }
}

// True when the panel shows the control for these setting values (an object
// or an array indexed by setting index).
export function controlVisible(control, settings) {
  const p = controlPage(control)
  return p === null || settings?.[p.setting] === p.value
}

// The key of a control's hole. Paged controls on one hole share a key, so the
// panel keeps one element there and only changes what it shows.
export function holeKey(control) {
  return `${control.x},${control.y}`
}

// The control's accessible name. A paged control adds the name of its page,
// from the setting's choices, so a screen reader hears which bank it edits.
export function controlLabel(control, settingDescs = []) {
  const p = controlPage(control)
  if (p === null) return control.name
  const s = settingDescs.find((x) => x.index === p.setting)
  const page = s?.choices?.[p.value]
  return page ? `${control.name} (${page})` : control.name
}

// Two controls may share one hole only when both are paged on the same
// setting with different values, so that never both show at once.
export function canShareHole(a, b) {
  const pa = controlPage(a)
  const pb = controlPage(b)
  return pa !== null && pb !== null && pa.setting === pb.setting && pa.value !== pb.value
}

// Two control centres closer than this, in panel mm, are on the same hole.
// The smallest hole spacing on a MOD1 or MOD2 panel is about 9 mm, and a
// hand-typed position can be a few hundredths of a mm off.
export const SAME_HOLE_MM = 1

// Pairs of controls that sit on one hole (centres closer than SAME_HOLE_MM)
// and could show at the same time, as "index/index" strings. Paged controls
// that can share a hole must use exactly the same centre, so the panel keys
// them as one hole. An empty list is a good layout.
export function holeClashes(controls) {
  const clashes = []
  for (let i = 0; i < controls.length; i++) {
    for (let j = i + 1; j < controls.length; j++) {
      const [a, b] = [controls[i], controls[j]]
      const close = Math.hypot(a.x - b.x, a.y - b.y) < SAME_HOLE_MM
      const shared = holeKey(a) === holeKey(b) && canShareHole(a, b)
      if (close && !shared) clashes.push(`${a.index}/${b.index}`)
    }
  }
  return clashes
}
