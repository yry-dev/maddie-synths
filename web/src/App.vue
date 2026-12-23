<script setup>
// The development page: a module picker, one web module on its bench, and a
// start button. Everything here comes from the module's JSON file in
// web/modules/, so no part of this page knows about one module in particular.
// No state is saved: each load starts at the JSON defaults.
import { computed, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue'
import ModulePanel from './components/ModulePanel.vue'
import ScopeTrace from './components/ScopeTrace.vue'
import SourceEditor from './components/SourceEditor.vue'
import { panelUrl, startBench } from './bench-node.js'
import { sentValue } from './lib/controls.js'
import { createSource } from './lib/sources.js'

const modules = Object.values(import.meta.glob('../modules/*.json', { eager: true, import: 'default' })).sort((a, b) =>
  a.slug.localeCompare(b.slug),
)

const slug = ref(modules[0]?.slug)
const desc = computed(() => modules.find((m) => m.slug === slug.value))

function defaultState(d) {
  const off = createSource('off')
  return {
    controls: Object.fromEntries(d.controls.map((c) => [c.index, c.type === 'button' ? 0 : c.default])),
    settings: Object.fromEntries(d.settings.map((s) => [s.index, s.default])),
    sources: Object.fromEntries(d.inputs.map((j) => [j.index, { kind: off.kind, params: off.params }])),
    bpm: 120,
    volume: 0.3,
  }
}

const state = reactive(defaultState(desc.value))
const lights = ref([])
const scopes = reactive({})
const bench = shallowRef(null)
const status = ref('stopped')
const error = ref('')

const activeInputs = computed(() =>
  Object.fromEntries(Object.entries(state.sources).map(([i, s]) => [i, s.kind !== 'off'])),
)
const usesClock = computed(() => Object.values(state.sources).some((s) => s.kind === 'clock' || s.kind === 'sequence'))

function send(msg) {
  bench.value?.send(msg)
}

function onWorkletMessage(msg) {
  if (msg.type === 'state') {
    lights.value = msg.lights
    // A button or a trigger can change a setting inside the web module.
    desc.value.settings.forEach((s, i) => (state.settings[s.index] = msg.settings[i]))
  } else if (msg.type === 'scope') {
    scopes[msg.index] = msg.data
  } else if (msg.type === 'error') {
    error.value = msg.message
  } else if (msg.type === 'fault') {
    // The worklet threw. It sends nothing more, so do not show it as running.
    error.value = 'The audio stopped because the web module failed. Press Start audio to try again.'
    stop()
  }
}

// Send the whole page state. Changes made while the bench was starting went
// nowhere, so the page sends everything again once the bench is ready. A
// source of the same kind only takes the new parameters, so this does not
// restart an LFO.
function sendAll() {
  for (const c of desc.value.controls) {
    if (c.type !== 'button') send({ type: 'control', index: c.index, value: sentValue(c, state.controls[c.index]) })
  }
  for (const s of desc.value.settings) send({ type: 'setting', index: s.index, value: state.settings[s.index] })
  for (const j of desc.value.inputs) {
    const src = state.sources[j.index]
    send({ type: 'source', index: j.index, kind: src.kind, params: { ...src.params } })
  }
  send({ type: 'bpm', value: state.bpm })
  send({ type: 'volume', value: state.volume })
}

// Each start gets a number. stop() and a module change raise the number, so a
// start that finishes after them knows it is stale and closes its audio at
// once instead of leaving an AudioContext open with no way to stop it.
let startToken = 0

async function start() {
  const token = ++startToken
  status.value = 'starting'
  error.value = ''
  try {
    // postMessage copies plain data only, so send copies, not Vue proxies.
    const plain = (x) => JSON.parse(JSON.stringify(x))
    const b = await startBench(plain(desc.value), plain(state), onWorkletMessage)
    if (token !== startToken) {
      await b.stop()
      return
    }
    bench.value = b
    status.value = 'running'
    sendAll()
  } catch (err) {
    if (token !== startToken) return
    error.value = err.message
    status.value = 'stopped'
  }
}

async function stop() {
  startToken++
  const b = bench.value
  bench.value = null
  status.value = 'stopped'
  lights.value = []
  if (b) await b.stop()
}

function setControl(index, value) {
  state.controls[index] = value
  const c = desc.value.controls.find((x) => x.index === index)
  send({ type: 'control', index, value: sentValue(c, value) })
}

function setSetting(index, value) {
  state.settings[index] = value
  send({ type: 'setting', index, value })
}

function setSource(index, source) {
  state.sources[index] = source
  send({ type: 'source', index, kind: source.kind, params: { ...source.params } })
}

watch(
  () => state.bpm,
  (value) => send({ type: 'bpm', value }),
)
watch(
  () => state.volume,
  (value) => send({ type: 'volume', value }),
)

// A new module starts from its own defaults, with the audio stopped.
watch(slug, async () => {
  await stop()
  Object.assign(state, defaultState(desc.value))
  for (const k of Object.keys(scopes)) delete scopes[k]
})

onBeforeUnmount(stop)
</script>

<template>
  <div class="maddie-web-module">
    <header class="wm-header">
      <h1>Maddie Synths web modules</h1>
      <label class="wm-field wm-picker">
        <span>Module</span>
        <select v-model="slug" :disabled="status === 'starting'">
          <option v-for="m in modules" :key="m.slug" :value="m.slug">{{ m.name }} ({{ m.slug }})</option>
        </select>
      </label>
    </header>

    <main v-if="desc" class="wm-main">
      <section class="wm-module">
        <ModulePanel
          :desc="desc"
          :panel-src="panelUrl(desc)"
          :controls="state.controls"
          :lights="lights"
          :active-inputs="activeInputs"
          @control="setControl"
        />
        <div class="wm-side">
          <h2 class="wm-title">{{ desc.name }}</h2>
          <p class="wm-desc">{{ desc.description }}</p>

          <div class="wm-transport">
            <button
              v-if="status !== 'running'"
              type="button"
              class="wm-btn wm-btn-go"
              :disabled="status === 'starting'"
              @click="start"
            >
              {{ status === 'starting' ? 'Starting…' : 'Start audio' }}
            </button>
            <button v-else type="button" class="wm-btn" @click="stop">Stop audio</button>
            <label class="wm-field">
              <span>Volume</span>
              <input v-model.number="state.volume" type="range" min="0" max="1" step="0.01" />
            </label>
          </div>
          <p v-if="error" class="wm-error" role="alert">{{ error }}</p>

          <fieldset v-if="desc.settings.length" class="wm-card">
            <legend class="wm-card-title">Settings</legend>
            <label v-for="s in desc.settings" :key="s.index" class="wm-field">
              <span>{{ s.name }}</span>
              <select :value="state.settings[s.index]" @change="setSetting(s.index, Number($event.target.value))">
                <option v-for="(name, i) in s.choices" :key="name" :value="i">{{ name }}</option>
              </select>
            </label>
          </fieldset>
        </div>
      </section>

      <section class="wm-bench" aria-label="Bench">
        <h2 class="wm-title">Bench</h2>
        <label v-if="usesClock" class="wm-field wm-bpm">
          <span>Bench clock</span>
          <span class="wm-range">
            <input v-model.number="state.bpm" type="range" min="20" max="300" step="1" />
            <output>{{ state.bpm }} BPM</output>
          </span>
        </label>
        <div class="wm-grid">
          <SourceEditor
            v-for="j in desc.inputs"
            :key="j.index"
            :jack="j"
            :source="state.sources[j.index]"
            @update:source="(s) => setSource(j.index, s)"
            @fire="send({ type: 'fire', index: j.index })"
          />
          <ScopeTrace
            v-for="j in desc.outputs"
            :key="`o${j.index}`"
            :label="`${j.short}: ${j.name}`"
            :data="scopes[j.index]"
            :volts="j.kind === 'audio' ? 5 : 10"
          />
        </div>
      </section>

      <footer class="wm-credit">
        {{ desc.name }} engine: <a :href="desc.credit.url">{{ desc.credit.text }}</a
        >, under the <a :href="desc.credit.licenseUrl">{{ desc.credit.license }}</a
        >. Web module glue: {{ desc.glueLicense }}.
      </footer>
    </main>
  </div>
</template>
