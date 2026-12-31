<script setup>
// The 18 slots of the sample bank, laid out as the unit selects them: one row
// per GROUP position (POT2) and one column per INDEX position (POT3). Drop a
// file on a slot to fill that slot. Drop several files on a slot, and they
// fill the next empty slots in order. Drag a filled slot onto another slot to
// move it; when the other slot is filled, the two swap.
//
// The grid only reports what the reader does. SampleBankBuilder.vue changes
// the bank (with src/lib/sample-bank.js) and decodes the files.
import { ref } from 'vue'
import { GROUP_COUNT, INDEX_COUNT, slotNumber, slotSamples, slotSeconds } from '../lib/sample-bank.js'

defineProps({
  bank: { type: Array, required: true },
  // The slot that the preview's controls select, or -1.
  selected: { type: Number, required: true },
  // The slot that the preview plays now, or -1.
  playing: { type: Number, required: true },
})
const emit = defineEmits(['files', 'move', 'clear', 'play'])

// A private drag type, so a slot dragged to another browser tab or a text
// field carries nothing, and a drop from outside cannot pass for a slot move.
const SLOT_TYPE = 'application/x-maddie-sample-slot'

const rows = Array.from({ length: GROUP_COUNT }, (_, g) =>
  Array.from({ length: INDEX_COUNT }, (_, i) => g * INDEX_COUNT + i),
)
// The slot under the pointer during a drag, for the drop outline.
const over = ref(-1)

function onDragStart(slot, e) {
  e.dataTransfer.setData(SLOT_TYPE, String(slot))
  e.dataTransfer.effectAllowed = 'move'
}

function onDragOver(slot, e) {
  const types = Array.from(e.dataTransfer.types)
  if (!types.includes('Files') && !types.includes(SLOT_TYPE)) return
  // Without preventDefault the browser refuses the drop, and for a file it
  // opens the file in the tab instead.
  e.preventDefault()
  e.dataTransfer.dropEffect = types.includes(SLOT_TYPE) ? 'move' : 'copy'
  over.value = slot
}

function onDrop(slot, e) {
  e.preventDefault()
  over.value = -1
  const files = Array.from(e.dataTransfer.files)
  if (files.length > 0) {
    emit('files', files, slot)
    return
  }
  const from = Number(e.dataTransfer.getData(SLOT_TYPE))
  if (e.dataTransfer.types.includes(SLOT_TYPE) && Number.isInteger(from) && from !== slot) emit('move', from, slot)
}

const seconds = (entry) => `${slotSeconds(entry).toFixed(2)} s`
</script>

<template>
  <div class="sb-grid" role="table" aria-label="Sample bank slots">
    <div class="sb-grid-row" role="row">
      <span class="sb-grid-corner" role="columnheader">GROUP / INDEX</span>
      <span v-for="i in INDEX_COUNT" :key="i" class="sb-grid-head" role="columnheader">{{ i }}</span>
    </div>
    <div v-for="(row, g) in rows" :key="g" class="sb-grid-row" role="row">
      <span class="sb-grid-head" role="rowheader">{{ g + 1 }}</span>
      <div
        v-for="slot in row"
        :key="slot"
        class="sb-slot"
        :class="{
          'sb-slot-filled': bank[slot],
          'sb-slot-selected': slot === selected,
          'sb-slot-over': slot === over,
          'sb-slot-error': bank[slot]?.error,
        }"
        role="cell"
        :draggable="bank[slot] ? 'true' : 'false'"
        @dragstart="(e) => onDragStart(slot, e)"
        @dragover="(e) => onDragOver(slot, e)"
        @dragleave="over === slot && (over = -1)"
        @drop="(e) => onDrop(slot, e)"
      >
        <span class="sb-slot-num">
          Slot {{ slotNumber(slot) }}
          <span v-if="slot === selected" class="sb-slot-tag">selected</span>
        </span>
        <template v-if="!bank[slot]">
          <span class="sb-slot-empty">Empty. Drop a file here.</span>
        </template>
        <template v-else>
          <span class="sb-slot-name" :title="bank[slot].name">{{ bank[slot].name }}</span>
          <span v-if="bank[slot].loading" class="sb-slot-info">Reading…</span>
          <span v-else-if="bank[slot].error" class="sb-slot-info" role="alert">{{ bank[slot].error }}</span>
          <span v-else class="sb-slot-info">{{ seconds(bank[slot]) }}</span>
          <span class="sb-slot-actions">
            <button
              v-if="slotSamples(bank[slot]) > 0"
              type="button"
              class="sb-slot-btn"
              :aria-label="`Play slot ${slotNumber(slot)}`"
              @click="emit('play', slot)"
            >
              {{ slot === playing ? 'Playing' : 'Play' }}
            </button>
            <button
              type="button"
              class="sb-slot-btn"
              :aria-label="`Clear slot ${slotNumber(slot)}`"
              @click="emit('clear', slot)"
            >
              Clear
            </button>
          </span>
        </template>
      </div>
    </div>
  </div>
</template>
