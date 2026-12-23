<script setup>
// The development page: the module picker and one web module on its bench
// (WebModulePicker.vue, the same component that the embed mounts).
import WebModulePicker from './components/WebModulePicker.vue'
import { assetUrls } from './lib/asset-urls.js'
import { modules } from './web-modules.js'

// `?worker&url` makes Vite bundle the worklet and everything it imports into
// one script and give back its URL. In `pnpm dev` the URL serves the worklet
// as an ES module with its imports resolved by Vite. The embed build cannot do
// this, so it loads a separate worklet file (see vite.embed.config.js).
import workletUrl from './worklet/bench-processor.js?worker&url'

// Wasm files and panel SVGs sit in public/ (make web-wasm puts them there), so
// they keep fixed names. BASE_URL is './' (see vite.config.js), so the URLs
// are relative to the page.
const urlsFor = (desc) => ({ ...assetUrls(import.meta.env.BASE_URL, desc), worklet: workletUrl })
</script>

<template>
  <div class="maddie-web-module">
    <WebModulePicker :modules="modules" :urls-for="urlsFor">
      <h1>Maddie Synths web modules</h1>
    </WebModulePicker>
  </div>
</template>
