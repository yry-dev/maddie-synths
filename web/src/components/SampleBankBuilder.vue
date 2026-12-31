<script setup>
// The Sample bank builder: fill the 18 slots of a mod2-sample sample bank
// with the reader's own sound files, try the bank on a preview panel, and
// download one sample header (sample.h) for the firmware build. The
// development page (sample-bank.html) and the embed (src/sample-bank-embed.js,
// the /tools/sample-bank/ page on madelyn.sh) both show this.
//
// The bank lives in memory only: no file leaves the browser, and a reload
// starts with an empty bank. The bank logic is in src/lib/sample-bank.js, the
// sound data in src/lib/sample-pcm.js and the header in
// src/lib/sample-header.js; this component joins them to the page.
import { computed, onBeforeUnmount, reactive, ref, shallowRef, useId, watch } from 'vue'
import SampleBankGrid from './SampleBankGrid.vue'
import SampleBankPreview from './SampleBankPreview.vue'
import { builderUnsupported, createPreviewPlayer, decodeToMono } from '../sample-bank-audio.js'
import {
  BANK_LIMIT_BYTES,
  SAMPLE_RATE,
  bankSize,
  bytesToSeconds,
  clearSlot,
  emptyBank,
  fillEmptySlots,
  fillSlot,
  moveSlot,
  selectedSlot,
  slotNumber,
  slotSamples,
} from '../lib/sample-bank.js'
import { monoToPcm } from '../lib/sample-pcm.js'
import { writeSampleHeader } from '../lib/sample-header.js'

// The firmware folder, where `make mod2-sample` and the Arduino IDE look for
// sample.h.
const FIRMWARE_DIR = 'firmwares/hagiwo-mod2/mod2-sample/'
const COMMANDS = `make mod2-sample\nmake upload FW=mod2-sample PORT=<port>`
// The unit lights the LED for a 20 ms pulse on each trigger. That is about
// one frame at 60 Hz, and a browser can draw no frame in it, so the preview
// keeps the LED lit for at least 20 ms and at least two animation frames.
const LED_MS = 20
const LED_FRAMES = 2

const unsupported = builderUnsupported()
// Heading ids for aria-labelledby, unique even if a page shows two builders.
const ids = Object.fromEntries(['slots', 'size', 'preview', 'header'].map((k) => [k, `sb-${k}-${useId()}`]))

// shallowRef: an entry holds large typed arrays, and Vue need not watch
// inside them. Each change makes a new bank array (src/lib/sample-bank.js).
const bank = shallowRef(emptyBank())
const normalizeOn = ref(true)
// One line about the last action that did not fully work, such as files that
// found no empty slot.
const notice = ref('')
const size = computed(() => bankSize(bank.value))
const loading = computed(() => bank.value.some((e) => e?.loading))
const hasSound = computed(() => bank.value.some((e) => slotSamples(e) > 0))

// Each entry gets an id, so a file that finishes decoding finds its slot
// again, even if the reader moved it in the meantime.
let nextId = 1

function replaceEntry(id, entry) {
  bank.value = bank.value.map((e) => (e?.id === id ? entry : e))
}

// Decode one file into the entry with this id. A file that fails keeps its
// slot with a message, and the other files go on.
async function decodeInto(id, file) {
  try {
    const mono = await decodeToMono(file)
    if (mono.length === 0) throw new Error('This file holds no sound.')
    replaceEntry(id, { id, name: file.name, mono, pcm: monoToPcm(mono, normalizeOn.value) })
  } catch (err) {
    replaceEntry(id, { id, name: file.name, error: err.message })
  }
}

// One file dropped on a slot fills that slot. Several files, from a drop or
// from the file picker (slot -1), fill the next empty slots in order.
async function addFiles(files, slot = -1) {
  notice.value = ''
  if (files.length === 0) return
  const entries = files.map((file) => ({ id: nextId++, name: file.name, loading: true }))
  if (files.length === 1 && slot >= 0) {
    bank.value = fillSlot(bank.value, slot, entries[0])
  } else {
    const { bank: next, left } = fillEmptySlots(bank.value, entries)
    bank.value = next
    if (left > 0) {
      const names = files.slice(files.length - left).map((f) => f.name)
      notice.value = `${left} ${left === 1 ? 'file' : 'files'} did not go in, because no slot is empty: ${names.join(', ')}.`
    }
  }
  // One file at a time: a full bank of long files decoded at once can use a
  // lot of memory.
  for (let i = 0; i < entries.length; i++) {
    if (bank.value.some((e) => e?.id === entries[i].id)) await decodeInto(entries[i].id, files[i])
  }
}

function onMove(from, to) {
  bank.value = moveSlot(bank.value, from, to)
}

function onClear(slot) {
  bank.value = clearSlot(bank.value, slot)
}

// A file dropped on the tool but not on a slot. Without this the browser
// opens the file in the tab, and the bank is lost. Such a drop fills the
// next empty slots. A drop on a slot reaches here too, as the event bubbles
// up; the grid has already called preventDefault() for it, so skip it.
function onRootDragOver(e) {
  if (e.defaultPrevented || !Array.from(e.dataTransfer.types).includes('Files')) return
  e.preventDefault()
  e.dataTransfer.dropEffect = 'copy'
}

function onRootDrop(e) {
  if (e.defaultPrevented) return
  const files = Array.from(e.dataTransfer.files)
  if (files.length === 0) return
  e.preventDefault()
  addFiles(files)
}

function onPick(e) {
  addFiles(Array.from(e.target.files))
  // Clear the input, so that picking the same file again still fires change.
  e.target.value = ''
}

// The page-wide switch makes every slot again from its kept mono mix.
watch(normalizeOn, (on) => {
  bank.value = bank.value.map((e) => (e?.mono ? { ...e, pcm: monoToPcm(e.mono, on) } : e))
})

// ---- Preview ----------------------------------------------------------------

const controls = reactive({ speed: 1, group: 0, index: 0 })
const in2High = ref(false)
const clockOn = ref(false)
const bpm = ref(120)
const led = ref(false)
const playing = ref(-1)
const selected = computed(() => selectedSlot(Math.round(controls.group), Math.round(controls.index), in2High.value))
const player = createPreviewPlayer()
let ledFrame = 0
let clockTimer = 0

function setControl(key, value) {
  controls[key] = value
}

function pulseLed() {
  led.value = true
  cancelAnimationFrame(ledFrame)
  const start = performance.now()
  let frames = 0
  const tick = (now) => {
    frames++
    if (frames >= LED_FRAMES && now - start >= LED_MS) led.value = false
    else ledFrame = requestAnimationFrame(tick)
  }
  ledFrame = requestAnimationFrame(tick)
}

// One trigger, as onTrigger() in mod2-sample.ino: stop the sound that plays,
// read the selected slot and the speed, pulse the LED, and play. An empty
// slot plays nothing, so a trigger on it only cuts the sound.
function trigger() {
  const slot = selected.value
  const entry = bank.value[slot]
  pulseLed()
  if (slotSamples(entry) === 0) {
    player.stop()
    playing.value = -1
    return
  }
  play(slot, controls.speed)
}

function play(slot, rate) {
  player.play(bank.value[slot].pcm, rate, () => (playing.value = -1))
  playing.value = slot
}

// The clock sends a trigger on each beat, as a clock patched into IN1 would.
watch(
  [clockOn, bpm],
  ([on, tempo]) => {
    clearInterval(clockTimer)
    if (on) clockTimer = setInterval(trigger, 60000 / tempo)
  },
  { immediate: true },
)

// A slot that changes under the sound that plays (cleared, moved, made again)
// stops the sound, so the preview never plays a sound that the bank lost.
watch(bank, (next, prev) => {
  if (playing.value >= 0 && next[playing.value] !== prev[playing.value]) {
    player.stop()
    playing.value = -1
  }
})

onBeforeUnmount(() => {
  clearInterval(clockTimer)
  cancelAnimationFrame(ledFrame)
  player.close()
})

// ---- Sample header ----------------------------------------------------------

const headerBlocked = computed(() => {
  if (loading.value) return 'Wait until every file is read.'
  if (!hasSound.value) return 'Put a sound in at least one slot first.'
  if (size.value.over) {
    return `The bank is too large. Remove ${size.value.overSeconds.toFixed(1)} s of sound to make the sample header.`
  }
  return ''
})

function download() {
  if (headerBlocked.value) return
  const blob = new Blob([writeSampleHeader(bank.value)], { type: 'text/x-c' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = 'sample.h'
  document.body.appendChild(a)
  a.click()
  a.remove()
  // Some browsers start the download after the click returns, so wait a
  // little before the URL goes.
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const copied = ref(false)
async function copyCommands() {
  try {
    await navigator.clipboard.writeText(COMMANDS)
    copied.value = true
    setTimeout(() => (copied.value = false), 1500)
  } catch {
    notice.value = 'The browser did not let the page copy the commands. Select them and copy them by hand.'
  }
}

const mb = (bytes) => `${(bytes / 1e6).toFixed(2)} MB`
const secs = (s) => `${s.toFixed(1)} s`
const usedPercent = computed(() => Math.min(100, (100 * size.value.usedBytes) / BANK_LIMIT_BYTES))
const limitSeconds = bytesToSeconds(BANK_LIMIT_BYTES)
</script>

<template>
  <div class="sb-builder" @dragover="onRootDragOver" @drop="onRootDrop">
    <header class="sb-intro">
      <slot />
      <p class="wm-desc">
        Put your own sounds into the {{ bank.length }} slots of the mod2-sample sample bank, try them on the preview
        panel, and download one <code>sample.h</code> for the firmware. Your files stay in this browser. Nothing is
        uploaded, and a reload empties the bank.
      </p>
      <p v-if="unsupported" class="wm-error" role="alert">{{ unsupported }}</p>
    </header>

    <section class="wm-card" :aria-labelledby="ids.slots">
      <h2 :id="ids.slots" class="wm-card-title">Slots</h2>
      <div class="sb-toolbar">
        <label class="wm-btn sb-file-btn">
          Add files…
          <input type="file" multiple class="sb-file-input" :disabled="!!unsupported" @change="onPick" />
        </label>
        <label class="sb-check">
          <input v-model="normalizeOn" type="checkbox" />
          <span>Normalize each slot to 95% of full scale</span>
        </label>
      </div>
      <p class="wm-desc">
        Drop one file on a slot to fill it. Drop several files, drop files anywhere else on this tool, or add them with
        the button, to fill the next empty slots in order. Drag a slot onto another slot to move it; when both are
        filled, they swap. The builder reads any sound file that your browser can play, mixes it to mono and converts it
        to {{ Math.round(SAMPLE_RATE) }} Hz, the rate of the firmware.
      </p>
      <p v-if="notice" class="wm-error" role="status">{{ notice }}</p>
      <SampleBankGrid
        :bank="bank"
        :selected="selected"
        :playing="playing"
        @files="addFiles"
        @move="onMove"
        @clear="onClear"
        @play="(slot) => play(slot, 1)"
      />
      <p class="wm-desc">
        On the unit, IN2 high adds 6 to the slot number. A number past {{ bank.length }} wraps to the first group, so
        group 3 with IN2 high plays slots 1 to 6.
      </p>
    </section>

    <section class="wm-card" :aria-labelledby="ids.size">
      <h2 :id="ids.size" class="wm-card-title">Size</h2>
      <div
        class="sb-meter"
        :class="{ 'sb-meter-over': size.over }"
        role="meter"
        :aria-valuenow="size.usedBytes"
        aria-valuemin="0"
        :aria-valuemax="BANK_LIMIT_BYTES"
        :aria-valuetext="`${secs(size.usedSeconds)} of ${secs(limitSeconds)} used`"
        aria-label="Sample bank size"
      >
        <span :style="{ width: `${usedPercent}%` }" />
      </div>
      <p class="sb-size-text">
        Used: {{ mb(size.usedBytes) }} ({{ secs(size.usedSeconds) }}). Free:
        {{ size.over ? '0 MB (0.0 s)' : `${mb(size.freeBytes)} (${secs(size.freeSeconds)})` }}. Limit:
        {{ mb(BANK_LIMIT_BYTES) }} ({{ secs(limitSeconds) }}).
      </p>
      <p v-if="size.over" class="wm-error" role="alert">
        The bank is {{ secs(size.overSeconds) }} over the limit. Clear or replace slots to remove that much sound.
      </p>
    </section>

    <section class="wm-card" :aria-labelledby="ids.preview">
      <h2 :id="ids.preview" class="wm-card-title">Preview</h2>
      <div class="sb-preview">
        <SampleBankPreview
          :controls="controls"
          :led="led"
          :in1-active="clockOn"
          :in2-active="in2High"
          @control="setControl"
          @trigger="trigger"
          @gesture="player.unlock()"
        />
        <div class="sb-preview-side">
          <p class="wm-desc">
            Turn GROUP and INDEX to select a slot; the grid marks it. Press the button or start the clock to trigger it.
            SPEED sets the playback speed from 0.5x to 1.5x when the trigger comes, as on the unit, and a new trigger
            cuts the sound that plays.
          </p>
          <p class="sb-selected">Selected: slot {{ slotNumber(selected) }}</p>
          <label class="sb-check">
            <input v-model="in2High" type="checkbox" />
            <span>IN2 high (adds 6 to the slot number)</span>
          </label>
          <label class="sb-check">
            <!-- The clock's triggers come from a timer, which may not start
                 audio, so the change event (a real gesture) wakes it. -->
            <input v-model="clockOn" type="checkbox" @change="player.unlock()" />
            <span>Clock into IN1</span>
          </label>
          <label class="wm-field">
            <span>Tempo</span>
            <span class="wm-range">
              <input v-model.number="bpm" type="range" min="30" max="300" step="1" />
              <output>{{ bpm }} BPM</output>
            </span>
          </label>
          <p class="wm-desc">
            This is a preview in the browser. The unit plays through a 10-bit output, so it sounds a little rougher.
          </p>
        </div>
      </div>
    </section>

    <section class="wm-card" :aria-labelledby="ids.header">
      <h2 :id="ids.header" class="wm-card-title">Sample header</h2>
      <div class="sb-toolbar">
        <button type="button" class="wm-btn wm-btn-go" :disabled="!!headerBlocked" @click="download">
          Download sample.h
        </button>
      </div>
      <p v-if="headerBlocked" class="wm-desc">{{ headerBlocked }}</p>
      <p class="wm-desc">
        With a clone of the
        <a class="sb-link" href="https://github.com/yry-dev/maddie-synths">maddie-synths repo</a>:
      </p>
      <ol class="sb-steps">
        <li>
          Put <code>sample.h</code> in <code>{{ FIRMWARE_DIR }}</code>
        </li>
        <li>Connect the unit. Run <code>make board-list</code> to find its port.</li>
        <li>Run these commands, with the port in place of &lt;port&gt;:</li>
      </ol>
      <div class="sb-commands">
        <pre><code>{{ COMMANDS }}</code></pre>
        <button type="button" class="wm-btn" @click="copyCommands">{{ copied ? 'Copied' : 'Copy' }}</button>
      </div>
      <p class="wm-desc">
        With the Arduino IDE: put <code>sample.h</code> in the mod2-sample sketch folder, next to
        <code>mod2-sample.ino</code>, and upload the sketch.
      </p>
    </section>
  </div>
</template>
