/*
 * Entry point for the embed build. It mounts the module picker and one web
 * module on its bench (WebModulePicker.vue) in the first element of the host
 * page that has the `data-web-modules` attribute:
 *
 *   <div data-web-modules data-web-module-base="/synths/web/"></div>
 *
 * The `module` query string parameter selects the module shown first, for
 * example /tools/web-modules/?module=mod2-chordal.
 *
 * `data-web-module-base` is the URL of the folder that holds the wasm files,
 * the panel SVGs and the worklet script (see src/lib/asset-urls.js). The
 * element's attribute comes first, then the same attribute on this script's
 * tag, then DEFAULT_EMBED_BASE.
 *
 * Vue is external here. The bundle reads it from `window.Vue`, so a page with
 * several Vue tools loads Vue one time. A page with no such element gets no
 * Vue app and no log message.
 */

import { createApp, h } from 'vue'
import './embed.css'
import WebModulePicker from './components/WebModulePicker.vue'
import { assetUrls } from './lib/asset-urls.js'
import { modules } from './web-modules.js'
// Content hashes of the files under the base URL, made by vite.embed.config.js.
import versions from 'virtual:web-module-versions'

// document.currentScript is set only while this script runs for the first
// time, so read it now and not in mount().
const scriptBase = document.currentScript?.getAttribute('data-web-module-base') ?? ''

/**
 * Mount the picker and bench in `el`, and return the Vue app. An element that
 * already holds an app keeps it, and mount() returns that app.
 */
export function mount(el) {
  // Vue keeps the mounted app on its container.
  if (el.__vue_app__) return el.__vue_app__
  const base = el.getAttribute('data-web-module-base') || scriptBase
  const urlsFor = (desc) => assetUrls(base, desc, versions)
  const app = createApp({
    render: () => h('div', { class: 'maddie-web-module' }, h(WebModulePicker, { modules, urlsFor })),
  })
  app.mount(el)
  return app
}

function mountFirst() {
  const el = document.querySelector('[data-web-modules]')
  if (el) mount(el)
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mountFirst)
} else {
  mountFirst()
}
