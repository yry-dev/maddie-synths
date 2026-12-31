/*
 * Entry point for the Sample bank builder's embed build. It mounts the builder
 * (SampleBankBuilder.vue) in the first element of the host page that has the
 * `data-sample-bank` attribute:
 *
 *   <div data-sample-bank></div>
 *
 * The builder loads no files at run time: it has no wasm, worklet or panel
 * picture. So, unlike src/embed.js, it needs no base URL.
 *
 * Vue is external here, as in src/embed.js: the bundle reads it from
 * `window.Vue`. A page with no such element gets no Vue app and no log
 * message.
 */

import { createApp, h } from 'vue'
import './sample-bank-embed.css'
import SampleBankBuilder from './components/SampleBankBuilder.vue'

/**
 * Mount the builder in `el`, and return the Vue app. An element that already
 * holds an app keeps it, and mount() returns that app.
 */
export function mount(el) {
  // Vue keeps the mounted app on its container.
  if (el.__vue_app__) return el.__vue_app__
  const app = createApp({
    render: () => h('div', { class: 'maddie-web-module' }, h(SampleBankBuilder)),
  })
  app.mount(el)
  return app
}

function mountFirst() {
  const el = document.querySelector('[data-sample-bank]')
  if (el) mount(el)
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mountFirst)
} else {
  mountFirst()
}
