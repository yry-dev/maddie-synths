/*
 * Embed build of the Sample bank builder: one IIFE bundle and one stylesheet
 * for the /tools/sample-bank/ page on madelyn.sh.
 *
 *   dist-embed/sample-bank.iife.js   the bundle
 *   dist-embed/sample-bank.css       the stylesheet, all under .maddie-web-module
 *
 * It writes into the same folder as vite.embed.config.js, so it runs after
 * that build and must not empty the folder (`pnpm build:embed` runs both in
 * that order). The builder loads no files at run time, so there is no static/
 * part.
 *
 * Vue is external, as in vite.embed.config.js: the bundle reads it from
 * `window.Vue`.
 */

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import { resolve } from 'node:path'
import scopeSelectors from './tools/scope-selectors.js'

const here = import.meta.dirname

export default defineConfig({
  plugins: [vue(), tailwindcss()],
  css: {
    postcss: {
      // As in vite.embed.config.js: every selector goes under
      // .maddie-web-module, and the theme variables move to the widget root.
      plugins: [scopeSelectors('.maddie-web-module')],
    },
  },
  publicDir: false,
  build: {
    outDir: resolve(here, 'dist-embed'),
    emptyOutDir: false,
    // Not minified, for the same reason as the web module bundle: the blog
    // repo diffs its copy on each update.
    minify: false,
    lib: {
      entry: resolve(here, 'src/sample-bank-embed.js'),
      name: 'MaddieSampleBank',
      formats: ['iife'],
      fileName: () => 'sample-bank.iife.js',
      cssFileName: 'sample-bank',
    },
    rolldownOptions: {
      external: ['vue'],
      output: {
        globals: { vue: 'Vue' },
      },
    },
  },
})
