<script setup>
// A module picker and one web module on its bench. The development page
// (App.vue) and the embed (src/embed.js, the /tools/web-modules/ page on
// madelyn.sh) both show this.
//
// The `module` query string parameter selects the first module shown
// (src/lib/module-query.js). When the reader picks another module, the address
// changes to match, so it can be copied. The page does not reload.
import { computed, ref, watch } from 'vue'
import WebModuleBench from './WebModuleBench.vue'
import { moduleFromQuery, queryWithModule } from '../lib/module-query.js'

const props = defineProps({
  // Every web module's description, sorted (src/web-modules.js).
  modules: { type: Array, required: true },
  // (desc) => { wasm, panel, worklet }: the URLs of one module's files.
  urlsFor: { type: Function, required: true },
})

const first = moduleFromQuery(window.location.search, props.modules)
const slug = ref(first.slug)
// A name in the address that matches no web module: say so in one line, and
// show the first module.
const unknown = ref(first.unknown)
const desc = computed(() => props.modules.find((m) => m.slug === slug.value))
const urls = computed(() => props.urlsFor(desc.value))

watch(slug, (value) => {
  unknown.value = ''
  const search = queryWithModule(window.location.search, value)
  history.replaceState(history.state, '', `${window.location.pathname}${search}${window.location.hash}`)
})
</script>

<template>
  <div class="wm-picker-view">
    <header class="wm-header">
      <slot />
      <label class="wm-field wm-picker">
        <span>Module</span>
        <select v-model="slug">
          <option v-for="m in modules" :key="m.slug" :value="m.slug">{{ m.name }} ({{ m.slug }})</option>
        </select>
      </label>
    </header>
    <p v-if="unknown" class="wm-desc">There is no web module named "{{ unknown }}". This is {{ desc?.name }}.</p>

    <!-- The key mounts a new bench for each module: it starts from that
         module's defaults, and the old bench stops its audio on unmount. -->
    <WebModuleBench v-if="desc" :key="desc.slug" :desc="desc" :urls="urls" />
  </div>
</template>
