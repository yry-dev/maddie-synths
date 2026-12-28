<script setup>
// One knob, drawn in panel millimetres inside ModulePanel's SVG. The size and
// colors follow Rack's RoundBlackKnob (28.35 px, so 9.6 mm across).
import { ref, watch } from 'vue'
import { clampControl, controlText, dragValue, keyStep, knobAngle, sentValue } from '../lib/controls.js'

const props = defineProps({
  control: { type: Object, required: true },
  modelValue: { type: Number, required: true },
  // Id of the panel's knob gradient (see ModulePanel.vue).
  gradient: { type: String, required: true },
})
const emit = defineEmits(['update:modelValue'])

const RADIUS = 4.8
const drag = ref(null)

// The panel keys a knob by its hole, so when a setting changes the page, this
// element shows another control. A drag in progress belongs to the old one,
// so drop it.
watch(
  () => props.control.index,
  () => (drag.value = null),
)

function set(value) {
  emit('update:modelValue', clampControl(props.control, value))
}

// Pointer capture keeps the drag going when the pointer leaves the knob. It
// works the same for a mouse, a pen and a finger.
function onPointerDown(e) {
  if (e.button !== 0) return
  e.currentTarget.setPointerCapture(e.pointerId)
  e.currentTarget.focus()
  drag.value = { y: e.clientY, value: props.modelValue }
}

function onPointerMove(e) {
  if (!drag.value) return
  set(dragValue(props.control, drag.value.value, e.clientY - drag.value.y, e.shiftKey))
}

function onPointerUp() {
  drag.value = null
}

function onKeyDown(e) {
  const step = keyStep(props.control)
  const { min = 0, max = 1 } = props.control
  const moves = {
    ArrowUp: step,
    ArrowRight: step,
    ArrowDown: -step,
    ArrowLeft: -step,
    PageUp: step * 10,
    PageDown: -step * 10,
  }
  if (e.key in moves) set(sentValue(props.control, props.modelValue) + moves[e.key])
  else if (e.key === 'Home') set(min)
  else if (e.key === 'End') set(max)
  else return
  e.preventDefault()
}

// Double-click returns the knob to its default, as in Rack.
function onDoubleClick() {
  set(props.control.default)
}
</script>

<template>
  <g
    class="wm-knob"
    :transform="`translate(${control.x} ${control.y})`"
    tabindex="0"
    role="slider"
    :aria-label="control.name"
    :aria-valuemin="control.min ?? 0"
    :aria-valuemax="control.max ?? 1"
    :aria-valuenow="sentValue(control, modelValue)"
    :aria-valuetext="controlText(control, modelValue)"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @lostpointercapture="onPointerUp"
    @keydown="onKeyDown"
    @dblclick="onDoubleClick"
  >
    <title>{{ control.name }}: {{ controlText(control, modelValue) }}</title>
    <circle class="wm-focus-ring" :r="RADIUS + 0.7" />
    <circle :r="RADIUS" :fill="`url(#${gradient})`" stroke="#111" stroke-width="0.25" />
    <circle :r="RADIUS * 0.78" fill="#1c1c1c" />
    <g :transform="`rotate(${knobAngle(control, sentValue(control, modelValue))})`">
      <line x1="0" :y1="-RADIUS * 0.25" x2="0" :y2="-RADIUS * 0.74" stroke="#fff" stroke-width="0.6" />
    </g>
  </g>
</template>
