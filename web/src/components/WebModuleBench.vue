<script setup>
// One web module on its bench, with a start button. WebModulePicker.vue puts
// a module picker around it, for the development page and for the embed.
// Everything here comes from the module's JSON file in web/modules/, so no
// part of it knows about one module in particular.
// No state is saved: each mount starts at the JSON defaults. To change the
// module, mount a new copy.
import { computed, onBeforeUnmount, reactive, ref, shallowRef, useId, watch } from 'vue'
import ModulePanel from './ModulePanel.vue'
import ScopeTrace from './ScopeTrace.vue'
import SourceEditor from './SourceEditor.vue'
import { benchUnsupported, startBench } from '../bench-node.js'
import { controlText, sentValue, validLatchChoices } from '../lib/controls.js'
import { defaultMonitor, monitorChoices } from '../lib/monitor.js'
import { traceRange } from '../lib/scope.js'
import { defaultParams, initialSourceKind } from '../lib/sources.js'

const props = defineProps({
  desc: { type: Object, required: true },
  // The `wasm`, `panel` and `worklet` URLs (see src/lib/asset-urls.js).
  urls: { type: Object, required: true },
})

function defaultState(d) {
  return {
    controls: Object.fromEntries(d.controls.map((c) => [c.index, c.type === 'button' ? 0 : c.default])),
    settings: Object.fromEntries(d.settings.map((s) => [s.index, s.default])),
    // Each input starts on its JSON `defaultSource`, with that source's
    // default parameters, or Off.
    sources: Object.fromEntries(
      d.inputs.map((j) => {
        const kind = initialSourceKind(j)
        return [j.index, { kind, params: defaultParams(kind) }]
      }),
    ),
    bpm: 120,
    volume: 0.3,
    // The output jack index that the monitor tone plays, or null for off.
    monitor: defaultMonitor(d.outputs),
  }
}

const state = reactive(defaultState(props.desc))
const lights = ref([])
const scopes = reactive({})
const bench = shallowRef(null)
const status = ref('stopped')
const error = ref('')
// Kept apart from `error`, which start() clears: the panel does not load again
// when the audio starts, so its message must stay.
const panelError = ref('')
// Known before the reader presses Start, so the page says it at once.
const unsupported = benchUnsupported()

const activeInputs = computed(() =>
  Object.fromEntries(Object.entries(state.sources).map(([i, s]) => [i, s.kind !== 'off'])),
)
const monitorJacks = monitorChoices(props.desc.outputs)
// A latch with `choices` names its state. The panel button shows only lit or
// not lit, so the side lists each name in words.
const namedLatches = props.desc.controls.filter((c) => c.type === 'latch' && validLatchChoices(c.choices))
// Each state name's label span gets an id, so its <output> can name itself
// with aria-labelledby.
const latchLabelBase = `wm-latch-label-${useId()}`
const usesClock = computed(() => Object.values(state.sources).some((s) => s.kind === 'clock' || s.kind === 'sequence'))

function send(msg) {
  bench.value?.send(msg)
}

function onWorkletMessage(msg) {
  if (msg.type === 'state') {
    lights.value = msg.lights
    // A button or a trigger can change a setting inside the web module.
    props.desc.settings.forEach((s, i) => (state.settings[s.index] = msg.settings[i]))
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

function onPanelError() {
  panelError.value = `Cannot load the panel picture from ${props.urls.panel}.`
}

// Send the whole page state. Changes made while the bench was starting went
// nowhere, so the page sends everything again once the bench is ready. A
// source of the same kind only takes the new parameters, so this does not
// restart an LFO.
function sendAll() {
  for (const c of props.desc.controls) {
    if (c.type !== 'button') send({ type: 'control', index: c.index, value: sentValue(c, state.controls[c.index]) })
  }
  for (const s of props.desc.settings) send({ type: 'setting', index: s.index, value: state.settings[s.index] })
  for (const j of props.desc.inputs) {
    const src = state.sources[j.index]
    send({ type: 'source', index: j.index, kind: src.kind, params: { ...src.params } })
  }
  send({ type: 'bpm', value: state.bpm })
  send({ type: 'volume', value: state.volume })
  send({ type: 'monitor', index: state.monitor })
}

// Each start gets a number. stop() and an unmount raise the number, so a start
// that finishes after them knows it is stale and closes its audio at once
// instead of leaving an AudioContext open with no way to stop it.
let startToken = 0

async function start() {
  const token = ++startToken
  status.value = 'starting'
  error.value = ''
  try {
    // postMessage copies plain data only, so send copies, not Vue proxies.
    const plain = (x) => JSON.parse(JSON.stringify(x))
    const b = await startBench(plain(props.desc), plain(state), props.urls, onWorkletMessage)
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
  const c = props.desc.controls.find((x) => x.index === index)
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
watch(
  () => state.monitor,
  (index) => send({ type: 'monitor', index }),
)

onBeforeUnmount(stop)
</script>

<template>
  <div class="wm-main">
    <section class="wm-module">
      <ModulePanel
        :desc="desc"
        :panel-src="urls.panel"
        :controls="state.controls"
        :settings="state.settings"
        :lights="lights"
        :active-inputs="activeInputs"
        @control="setControl"
        @panel-error="onPanelError"
      />
      <div class="wm-side">
        <h2 class="wm-title">{{ desc.name }}</h2>
        <p class="wm-desc">{{ desc.description }}</p>

        <div class="wm-transport">
          <button
            v-if="status !== 'running'"
            type="button"
            class="wm-btn wm-btn-go"
            :disabled="status === 'starting' || !!unsupported"
            @click="start"
          >
            {{ status === 'starting' ? 'Starting…' : 'Start audio' }}
          </button>
          <button v-else type="button" class="wm-btn" @click="stop">Stop audio</button>
          <label class="wm-field">
            <span>Volume</span>
            <input v-model.number="state.volume" type="range" min="0" max="1" step="0.01" />
          </label>
          <!-- v-memo: the scope frames redraw this component many times a
               second. A redraw while a select is open can undo the reader's
               choice in some browsers, so each select is patched only when
               its own value changes. -->
          <label v-if="monitorJacks.length" v-memo="[state.monitor]" class="wm-field">
            <span>Monitor tone</span>
            <select v-model="state.monitor">
              <option :value="null">Off</option>
              <option v-for="j in monitorJacks" :key="j.index" :value="j.index">{{ j.short }}: {{ j.name }}</option>
            </select>
          </label>
        </div>
        <p v-if="unsupported" class="wm-error" role="alert">{{ unsupported }}</p>
        <p v-if="panelError" class="wm-error" role="alert">{{ panelError }}</p>
        <p v-if="error" class="wm-error" role="alert">{{ error }}</p>

        <fieldset v-if="desc.settings.length" class="wm-card">
          <legend class="wm-card-title">Settings</legend>
          <label v-for="s in desc.settings" :key="s.index" v-memo="[state.settings[s.index]]" class="wm-field">
            <span>{{ s.name }}</span>
            <select :value="state.settings[s.index]" @change="setSetting(s.index, Number($event.target.value))">
              <option v-for="(name, i) in s.choices" :key="name" :value="i">{{ name }}</option>
            </select>
          </label>
        </fieldset>

        <div v-if="namedLatches.length" class="wm-card">
          <p class="wm-card-title">Switch states</p>
          <div v-for="c in namedLatches" :key="c.index" class="wm-field">
            <span :id="`${latchLabelBase}-${c.index}`">{{ c.name }}</span>
            <output :aria-labelledby="`${latchLabelBase}-${c.index}`">{{
              controlText(c, state.controls[c.index])
            }}</output>
          </div>
        </div>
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
          :range="traceRange(j)"
        />
      </div>
    </section>

    <footer class="wm-credit">
      {{ desc.name }} engine: <a :href="desc.credit.url">{{ desc.credit.text }}</a>, under the
      <a :href="desc.credit.licenseUrl">{{ desc.credit.license }}</a>. Web module glue: {{ desc.glueLicense }}.
    </footer>
  </div>
</template>
