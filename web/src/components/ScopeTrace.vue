<script setup>
// One scope trace for one output jack, drawn on a canvas. The worklet sends a
// short frame of decimated samples a few dozen times a second (src/lib/scope.js).
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { traceY } from '../lib/scope.js'

const props = defineProps({
  label: { type: String, required: true },
  data: { type: Float32Array, default: null },
  // Volts at the bottom and top edge, [low, high] (traceRange in src/lib/scope.js).
  range: { type: Array, default: () => [-5, 5] },
})

const canvas = ref(null)

function draw() {
  const el = canvas.value
  if (!el) return
  // Match the canvas to its CSS size times the screen's pixel ratio, so the
  // line stays sharp on a high-density screen.
  const dpr = window.devicePixelRatio || 1
  const w = Math.round(el.clientWidth * dpr)
  const h = Math.round(el.clientHeight * dpr)
  if (el.width !== w || el.height !== h) {
    el.width = w
    el.height = h
  }
  const g = el.getContext('2d')
  g.clearRect(0, 0, w, h)
  g.strokeStyle = 'rgba(240, 230, 238, 0.25)'
  g.lineWidth = 1
  // The zero-volt line, or the bottom edge for a range that does not hold 0 V.
  const zero = h - 2 - traceY(props.range, 0) * (h - 4)
  g.beginPath()
  g.moveTo(0, zero)
  g.lineTo(w, zero)
  g.stroke()

  const d = props.data
  if (!d || d.length < 2) return
  g.strokeStyle = '#7cf0b4'
  g.lineWidth = 1.5 * dpr
  g.beginPath()
  for (let i = 0; i < d.length; i++) {
    const x = (i / (d.length - 1)) * w
    const y = h - 2 - traceY(props.range, d[i]) * (h - 4)
    if (i === 0) g.moveTo(x, y)
    else g.lineTo(x, y)
  }
  g.stroke()
}

// Redraw when the canvas changes size (a window resize or a layout change),
// because draw() matches the canvas pixels to its CSS size.
let observer = null
onMounted(() => {
  draw()
  observer = new ResizeObserver(draw)
  observer.observe(canvas.value)
})
onBeforeUnmount(() => observer?.disconnect())
watch(() => props.data, draw)
</script>

<template>
  <figure class="wm-scope">
    <figcaption>{{ label }}</figcaption>
    <canvas ref="canvas" role="img" :aria-label="`Scope trace of ${label}`"></canvas>
  </figure>
</template>
