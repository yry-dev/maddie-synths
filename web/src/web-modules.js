// Every web module's JSON description, sorted by slug. Vite bundles the JSON
// files into the page's JS; the wasm files stay separate (see
// src/lib/asset-urls.js), so a page fetches only the wasm it plays.
export const modules = Object.values(import.meta.glob('../modules/*.json', { eager: true, import: 'default' })).sort(
  (a, b) => a.slug.localeCompare(b.slug),
)
