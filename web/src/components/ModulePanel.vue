<script setup>
// The panel: the labeled panel SVG from rack-plugins/res/ as the background,
// and the knobs, buttons, LEDs and jacks drawn over it at the hole centers
// that the Rack module uses. The overlay SVG works in panel millimetres, so the
// positions in the module's JSON file go in unchanged and the whole panel
// scales with its CSS height.
import { computed, useId } from 'vue'
import PanelKnob from './PanelKnob.vue'
import { controlText, validLatchChoices } from '../lib/controls.js'
import { controlLabel, controlVisible, holeKey } from '../lib/pages.js'

const props = defineProps({
  desc: { type: Object, required: true },
  panelSrc: { type: String, required: true },
  controls: { type: Object, required: true },
  // Setting values by setting index. A paged control shows only while its
  // setting holds its page value (src/lib/pages.js).
  settings: { type: Object, required: true },
  lights: { type: Array, required: true },
  activeInputs: { type: Object, required: true },
})

// The controls shown now. Each one is keyed by its hole, so when a setting
// changes the page, the element on that hole stays and keeps the focus; only
// the control it shows changes. A paged control's name says its page.
const shown = computed(() =>
  props.desc.controls
    .filter((c) => controlVisible(c, props.settings))
    .map((c) => ({ ...c, name: controlLabel(c, props.desc.settings) })),
)
const emit = defineEmits(['control', 'panel-error'])

// Gradient ids are global to the document, and the host page has ids of its
// own. A unique id cannot clash with one of them, or with the next panel when
// the picker mounts another module.
const gradientId = `wm-knob-gradient-${useId()}`
// The same rule gives the title of each latch with `choices` an id, for
// aria-describedby. A latch with no choices or bad choices gets no id.
const titleIdBase = `wm-latch-title-${useId()}`
const latchTitleId = (c) => (validLatchChoices(c.choices) ? `${titleIdBase}-${c.index}` : undefined)

// Sizes from Rack's component library, in mm: VCVButton 18 px, PJ301M 23.7 px,
// MediumLight 3.176 mm.
const BUTTON_R = 3.05
const JACK_R = 4.0
const LIGHT_R = 1.59

function press(control, isDown) {
  emit('control', control.index, isDown ? 1 : 0)
}

// Each press and release goes to the worklet, so send a release only for a
// button that is down. The button is momentary, so it has no aria-pressed.
const down = new Set()

function onButtonPointerDown(control, e) {
  // Only the main button (left mouse, a touch, a pen tip) presses it.
  if (e.button !== 0) return
  e.currentTarget.setPointerCapture(e.pointerId)
  down.add(control.index)
  press(control, true)
}

// Called on pointer up, pointer cancel, lost capture and blur, so a button
// cannot stay down when the pointer or the focus goes somewhere else.
function release(control) {
  if (!down.delete(control.index)) return
  press(control, false)
}

// A latch (Rack's VCVLatch) changes state on each press and stays there, so
// it has aria-pressed. It toggles on `click`, which a mouse, a touch and a
// screen reader all send. An SVG element sends no click for a key, so Space
// and Enter toggle it in the key handler; one press reaches only one of the
// two handlers. A latch with `choices` in the JSON names its state; the title
// holds that name, and aria-describedby points a screen reader to the title.
// aria-label keeps the control's name alone, so the name does not change on
// each press, and aria-pressed still gives the state.
function toggle(control, value) {
  emit('control', control.index, value > 0.5 ? 0 : 1)
}

function onLatchKey(control, value, e) {
  if (e.key !== ' ' && e.key !== 'Enter') return
  e.preventDefault()
  if (!e.repeat) toggle(control, value)
}

function onButtonKey(control, e, isDown) {
  if (e.key !== ' ' && e.key !== 'Enter') return
  e.preventDefault()
  if (e.repeat) return
  if (isDown) {
    down.add(control.index)
    press(control, true)
  } else {
    release(control)
  }
}
</script>

<template>
  <div class="wm-panel" :style="{ aspectRatio: `${desc.panel.width} / ${desc.panel.height}` }">
    <img :src="panelSrc" :alt="`${desc.name} panel`" draggable="false" @error="emit('panel-error')" />
    <svg :viewBox="`0 0 ${desc.panel.width} ${desc.panel.height}`" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient :id="gradientId" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#b0acae" />
          <stop offset="1" stop-color="#000" />
        </linearGradient>
      </defs>

      <template v-for="c in shown" :key="holeKey(c)">
        <PanelKnob
          v-if="c.type === 'knob'"
          :control="c"
          :gradient="gradientId"
          :model-value="controls[c.index]"
          @update:model-value="(v) => emit('control', c.index, v)"
        />
        <g
          v-else-if="c.type === 'button'"
          class="wm-button"
          :transform="`translate(${c.x} ${c.y})`"
          tabindex="0"
          role="button"
          :aria-label="c.name"
          @pointerdown="(e) => onButtonPointerDown(c, e)"
          @pointerup="release(c)"
          @pointercancel="release(c)"
          @lostpointercapture="release(c)"
          @blur="release(c)"
          @keydown="(e) => onButtonKey(c, e, true)"
          @keyup="(e) => onButtonKey(c, e, false)"
        >
          <title>{{ c.name }}</title>
          <circle class="wm-focus-ring" :r="BUTTON_R + 0.6" />
          <circle :r="BUTTON_R" fill="#2b2b2b" stroke="#111" stroke-width="0.25" />
          <circle :r="BUTTON_R * 0.72" :fill="controls[c.index] > 0.5 ? '#6b6b6b' : '#d8d8d8'" />
        </g>
        <g
          v-else-if="c.type === 'latch'"
          class="wm-button"
          :transform="`translate(${c.x} ${c.y})`"
          tabindex="0"
          role="button"
          :aria-label="c.name"
          :aria-pressed="controls[c.index] > 0.5 ? 'true' : 'false'"
          :aria-describedby="latchTitleId(c)"
          @click="toggle(c, controls[c.index])"
          @keydown="(e) => onLatchKey(c, controls[c.index], e)"
        >
          <title :id="latchTitleId(c)">{{ c.name }}: {{ controlText(c, controls[c.index]) }}</title>
          <circle class="wm-focus-ring" :r="BUTTON_R + 0.6" />
          <circle :r="BUTTON_R" fill="#2b2b2b" stroke="#111" stroke-width="0.25" />
          <circle :r="BUTTON_R * 0.72" :fill="controls[c.index] > 0.5 ? '#6b6b6b' : '#d8d8d8'" />
        </g>
      </template>

      <g v-for="l in desc.lights" :key="`l${l.index}`" :transform="`translate(${l.x} ${l.y})`">
        <title>{{ l.name }}</title>
        <circle :r="LIGHT_R" fill="#1b2a1b" stroke="#000" stroke-width="0.15" />
        <circle :r="LIGHT_R" :fill="l.color" :opacity="lights[l.index] ?? 0" />
      </g>

      <g
        v-for="j in [...desc.inputs, ...desc.outputs]"
        :key="`${j.short}`"
        class="wm-jack"
        :class="{ 'wm-jack-active': activeInputs[j.index] && desc.inputs.includes(j) }"
        :transform="`translate(${j.x} ${j.y})`"
      >
        <title>{{ j.name }}</title>
        <circle :r="JACK_R" fill="#c9c9c9" stroke="#555" stroke-width="0.3" />
        <circle :r="JACK_R * 0.62" fill="#8a8a8a" />
        <circle :r="JACK_R * 0.4" fill="#0b0b0b" />
      </g>
    </svg>
  </div>
</template>
