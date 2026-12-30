// The development page of the Sample bank builder (sample-bank.html; in
// `pnpm dev`, /sample-bank.html). The embed build mounts the same component
// from src/sample-bank-embed.js.
import { createApp, h } from 'vue'
import './sample-bank-page.css'
import SampleBankBuilder from './components/SampleBankBuilder.vue'

createApp({
  render: () =>
    h(
      'div',
      { class: 'maddie-web-module' },
      h(SampleBankBuilder, null, () => h('h1', 'Sample bank builder')),
    ),
}).mount('#app')
