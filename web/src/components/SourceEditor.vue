<script setup>
// The source chooser for one input jack, with that source's parameters. The
// parameter controls come from SOURCE_KINDS in src/lib/sources.js.
import { computed, useId } from 'vue'
import { SOURCE_KINDS, defaultParams, sourceKindsFor } from '../lib/sources.js'

const props = defineProps({
  jack: { type: Object, required: true },
  source: { type: Object, required: true },
})
const emit = defineEmits(['update:source', 'fire'])

const kinds = computed(() => sourceKindsFor(props.jack.kind))
const params = computed(() => SOURCE_KINDS[props.source.kind].params)
// Ids are global to the document, and the host page has ids of its own, so
// take a unique one instead of a fixed name.
const id = `wm-src-${useId()}`

function setKind(kind) {
  emit('update:source', { kind, params: defaultParams(kind) })
}

function setParam(key, value) {
  emit('update:source', { kind: props.source.kind, params: { ...props.source.params, [key]: value } })
}
</script>

<template>
  <fieldset class="wm-card">
    <legend class="wm-card-title">{{ jack.short }}: {{ jack.name }}</legend>
    <label class="wm-field" :for="id">
      <span>Source</span>
      <select :id="id" :value="source.kind" @change="setKind($event.target.value)">
        <option v-for="k in kinds" :key="k" :value="k">{{ SOURCE_KINDS[k].label }}</option>
      </select>
    </label>

    <label v-for="p in params" :key="p.key" class="wm-field">
      <span>{{ p.label }}</span>
      <select v-if="p.choices" :value="source.params[p.key]" @change="setParam(p.key, Number($event.target.value))">
        <option v-for="(name, i) in p.choices" :key="name" :value="i">{{ name }}</option>
      </select>
      <input
        v-else-if="p.text"
        type="text"
        :value="source.params[p.key]"
        @change="setParam(p.key, $event.target.value)"
      />
      <span v-else class="wm-range">
        <input
          type="range"
          :min="p.min"
          :max="p.max"
          :step="p.step"
          :value="source.params[p.key]"
          @input="setParam(p.key, Number($event.target.value))"
        />
        <output>{{ source.params[p.key] }} {{ p.unit }}</output>
      </span>
    </label>

    <button v-if="source.kind === 'trigger'" type="button" class="wm-btn" @click="emit('fire')">Send trigger</button>
  </fieldset>
</template>
