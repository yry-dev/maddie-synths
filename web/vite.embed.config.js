/*
 * Embed build: one IIFE bundle and one stylesheet for a host page that shows
 * the web modules inside its own layout (/tools/web-modules/ on madelyn.sh),
 * plus the files that the bundle loads at run time.
 *
 *   dist-embed/maddie-synths.iife.js        the bundle, with every module's JSON
 *   dist-embed/maddie-synths.css            the stylesheet, all under .maddie-web-module
 *   dist-embed/static/bench-processor.js    the worklet script
 *   dist-embed/static/wasm/<slug>.wasm      one per web module in modules/*.json
 *   dist-embed/static/panels/<slug>.svg     one per web module in modules/*.json
 *
 * The host page serves the static/ folder at one URL and gives that URL to the
 * bundle (see src/embed.js). `make web-embed` builds the wasm files and the
 * panel copies first.
 *
 * Vue is external. The bundle reads it from `window.Vue`, and the host page
 * loads Vue from a CDN. The development page uses vite.config.js.
 */

import { build, defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import scopeSelectors from './tools/scope-selectors.js'

const here = import.meta.dirname
const outDir = resolve(here, 'dist-embed')
const staticDir = resolve(outDir, 'static')

// The first 16 hex digits of the SHA-256 of a file's content. The same files
// give the same hashes, so two builds give the same bundle.
const contentHash = (data) => createHash('sha256').update(data).digest('hex').slice(0, 16)

// An AudioWorklet loads one script by URL and cannot resolve imports. The site
// build gets such a script from `?worker&url`, but an IIFE library build has
// one entry and no asset URLs of its own. So build the worklet as a second
// IIFE, in memory. It has no exports, and it imports only src/lib/, so it
// needs no plugins.
async function buildWorklet() {
  const result = await build({
    configFile: false,
    logLevel: 'warn',
    publicDir: false,
    build: {
      write: false,
      minify: false,
      lib: {
        entry: resolve(here, 'src/worklet/bench-processor.js'),
        name: 'MaddieWebModuleBench',
        formats: ['iife'],
        fileName: () => 'bench-processor.js',
      },
    },
  })
  const outputs = Array.isArray(result) ? result : [result]
  return outputs[0].output[0].code
}

// The files that the bundle loads at run time, as { path under static/: content }.
// Only the modules with a JSON file in modules/ ship: a wasm file or panel
// left in public/ by a removed module does not.
async function staticFiles() {
  const files = { 'bench-processor.js': await buildWorklet() }
  const modulesDir = resolve(here, 'modules')
  for (const name of readdirSync(modulesDir)
    .filter((f) => f.endsWith('.json'))
    .sort()) {
    const desc = JSON.parse(readFileSync(resolve(modulesDir, name), 'utf8'))
    for (const path of [`wasm/${desc.slug}.wasm`, `panels/${desc.panel.svg}`]) {
      const from = resolve(here, 'public', path)
      if (!existsSync(from)) throw new Error(`${from} is missing. Run make web-wasm from the repo root first.`)
      files[path] = readFileSync(from)
    }
  }
  return files
}

// The bundle imports `virtual:web-module-versions`: the content hash of each
// static file, which src/lib/asset-urls.js adds to its URL. The files are made
// before the bundle, so the hashes are known when the bundle is built. They
// are written to static/ after the bundle, because the build empties
// dist-embed/ before it writes.
function staticFilesPlugin() {
  const id = 'virtual:web-module-versions'
  let files
  return {
    name: 'maddie-web-module-static-files',
    apply: 'build',
    async buildStart() {
      files = await staticFiles()
    },
    resolveId: (source) => (source === id ? `\0${id}` : null),
    load(loadId) {
      if (loadId !== `\0${id}`) return null
      const versions = { worklet: contentHash(files['bench-processor.js']), wasm: {}, panels: {} }
      for (const [path, data] of Object.entries(files)) {
        const [dir, file] = path.split('/')
        if (dir === 'wasm') versions.wasm[file.replace(/\.wasm$/, '')] = contentHash(data)
        if (dir === 'panels') versions.panels[file] = contentHash(data)
      }
      return `export default ${JSON.stringify(versions, null, 2)}\n`
    },
    closeBundle() {
      for (const [path, data] of Object.entries(files)) {
        const to = resolve(staticDir, path)
        mkdirSync(resolve(to, '..'), { recursive: true })
        writeFileSync(to, data)
      }
    },
  }
}

export default defineConfig({
  plugins: [vue(), tailwindcss(), staticFilesPlugin()],
  css: {
    postcss: {
      // Runs after Tailwind. It puts every selector under .maddie-web-module
      // and moves the theme variables from :root to the widget root. See
      // tools/scope-selectors.js.
      plugins: [scopeSelectors('.maddie-web-module')],
    },
  },
  // The static/ folder gets only the files listed above.
  publicDir: false,
  build: {
    outDir,
    emptyOutDir: true,
    // The blog repo keeps a copy of the bundle and diffs it on each update.
    // Minified output would hide the real change.
    minify: false,
    lib: {
      entry: resolve(here, 'src/embed.js'),
      name: 'MaddieWebModules',
      formats: ['iife'],
      fileName: () => 'maddie-synths.iife.js',
      cssFileName: 'maddie-synths',
    },
    rolldownOptions: {
      external: ['vue'],
      output: {
        globals: { vue: 'Vue' },
      },
    },
  },
})
