<script setup>
// The preview panel of the Sample bank builder, drawn like the MOD2 Sample
// panel: SPEED, GROUP and INDEX knobs, the trigger button and its LED, and
// the four jacks. The positions are the hole centers of the Rack module
// (rack-plugins/src/mod2-sample.cpp), in panel millimetres, so it looks like
// the unit. It is a picture with controls, not a web module: the builder
// (SampleBankBuilder.vue) plays the sound.
import { useId } from 'vue'
import PanelKnob from './PanelKnob.vue'
import { GROUP_COUNT, INDEX_COUNT } from '../lib/sample-bank.js'

defineProps({
  // { speed, group, index }: the knob values.
  controls: { type: Object, required: true },
  // The trigger LED, lit for 20 ms after each trigger.
  led: { type: Boolean, required: true },
  // Lit rings on IN1 (the clock is on) and IN2 (IN2 is high).
  in1Active: { type: Boolean, required: true },
  in2Active: { type: Boolean, required: true },
})
// 'gesture' reports a pointerup or click on TRIG. Safari and iOS start audio
// only in such events, and the trigger itself fires on pointerdown.
const emit = defineEmits(['control', 'trigger', 'gesture'])

// 4 HP, as the MOD2 panels in rack-plugins/res/.
const WIDTH = 20.32
const HEIGHT = 128.5

// Control descriptions in the shape that PanelKnob.vue reads (see
// src/lib/controls.js). GROUP and INDEX snap to their positions, as the
// firmware reads the pots in steps.
const knobs = [
  { key: 'speed', index: 0, name: 'SPEED', type: 'knob', x: 10.03, y: 21.7, min: 0.5, max: 1.5, default: 1, unit: 'x' },
  {
    key: 'group',
    index: 1,
    name: 'GROUP',
    type: 'knob',
    x: 10.04,
    y: 40.06,
    min: 0,
    max: GROUP_COUNT - 1,
    default: 0,
    snap: true,
    choices: Array.from({ length: GROUP_COUNT }, (_, g) => `slots ${g * INDEX_COUNT + 1} to ${(g + 1) * INDEX_COUNT}`),
  },
  {
    key: 'index',
    index: 2,
    name: 'INDEX',
    type: 'knob',
    x: 10.04,
    y: 58.42,
    min: 0,
    max: INDEX_COUNT - 1,
    default: 0,
    snap: true,
    choices: Array.from({ length: INDEX_COUNT }, (_, i) => `position ${i + 1}`),
  },
]

const BUTTON = { x: 5.19, y: 78.57, r: 3.05 }
const LED = { x: 5.34, y: 87.92, r: 1.59 }
const JACK_R = 4.0
const jacks = [
  { key: 'in1', label: 'IN1', x: 5.31, y: 99.32 },
  { key: 'in2', label: 'IN2', x: 14.71, y: 99.3 },
  { key: 'out', label: 'OUT', x: 5.31, y: 112.28 },
  { key: 'cv', label: 'CV', x: 14.71, y: 112.28 },
]

const gradientId = `sb-knob-gradient-${useId()}`

// The firmware triggers on the press (the falling edge of the button pin),
// not on the release.
function onButtonPointerDown(e) {
  if (e.button !== 0) return
  emit('trigger')
}

function onButtonKey(e) {
  if (e.key !== ' ' && e.key !== 'Enter') return
  e.preventDefault()
  if (!e.repeat) emit('trigger')
}
</script>

<template>
  <div class="sb-panel" :style="{ aspectRatio: `${WIDTH} / ${HEIGHT}` }">
    <svg :viewBox="`0 0 ${WIDTH} ${HEIGHT}`" xmlns="http://www.w3.org/2000/svg" role="group" aria-label="Preview panel">
      <defs>
        <linearGradient :id="gradientId" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#b0acae" />
          <stop offset="1" stop-color="#000" />
        </linearGradient>
      </defs>
      <rect :width="WIDTH" :height="HEIGHT" fill="#221b22" />
      <g class="sb-panel-ink" text-anchor="middle">
        <text :x="WIDTH / 2" y="7" font-size="2.6" font-weight="bold">SAMPLE</text>
        <text v-for="k in knobs" :key="`t-${k.key}`" :x="k.x" :y="k.y - 6.4" font-size="2.1">{{ k.name }}</text>
        <text :x="BUTTON.x + 7.6" :y="BUTTON.y + 0.8" font-size="2.1">TRIG</text>
        <text v-for="j in jacks" :key="`t-${j.key}`" :x="j.x" :y="j.y - 5.2" font-size="2">{{ j.label }}</text>
      </g>

      <PanelKnob
        v-for="k in knobs"
        :key="k.key"
        :control="k"
        :gradient="gradientId"
        :model-value="controls[k.key]"
        @update:model-value="(v) => emit('control', k.key, v)"
      />

      <g
        class="wm-button"
        :transform="`translate(${BUTTON.x} ${BUTTON.y})`"
        tabindex="0"
        role="button"
        aria-label="Trigger"
        @pointerdown="onButtonPointerDown"
        @pointerup="emit('gesture')"
        @click="emit('gesture')"
        @keydown="onButtonKey"
      >
        <title>Trigger</title>
        <circle class="wm-focus-ring" :r="BUTTON.r + 0.6" />
        <circle :r="BUTTON.r" fill="#2b2b2b" stroke="#111" stroke-width="0.25" />
        <circle :r="BUTTON.r * 0.72" fill="#d8d8d8" />
      </g>

      <g :transform="`translate(${LED.x} ${LED.y})`">
        <title>Trigger LED</title>
        <circle :r="LED.r" fill="#1b2a1b" stroke="#000" stroke-width="0.15" />
        <circle :r="LED.r" fill="#7cf0b4" :opacity="led ? 1 : 0" />
      </g>

      <g
        v-for="j in jacks"
        :key="j.key"
        class="wm-jack"
        :class="{ 'wm-jack-active': (j.key === 'in1' && in1Active) || (j.key === 'in2' && in2Active) }"
        :transform="`translate(${j.x} ${j.y})`"
      >
        <title>{{ j.label }}</title>
        <circle :r="JACK_R" fill="#c9c9c9" stroke="#555" stroke-width="0.3" />
        <circle :r="JACK_R * 0.62" fill="#8a8a8a" />
        <circle :r="JACK_R * 0.4" fill="#0b0b0b" />
      </g>
    </svg>
  </div>
</template>
