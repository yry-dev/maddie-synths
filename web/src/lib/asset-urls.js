/*
 * The URLs of the files a web module loads at run time. They are not in the
 * JS bundle: the wasm file, the panel SVG, and (in the embed) the worklet
 * script. All of them sit at fixed names under one base URL, in this layout:
 *
 *   <base>bench-processor.js
 *   <base>wasm/<slug>.wasm
 *   <base>panels/<panel svg>
 *
 * The development page uses its own folder as the base ('./', from public/).
 * The embed takes the base from the host page (see src/embed.js), and
 * `make web-embed` writes the files in this layout to web/dist-embed/static/.
 *
 * The host page can cache these files for a long time, and their names do not
 * change. So the embed build adds `?v=<hash of the file>` to each URL (see
 * `versions` below and vite.embed.config.js). A new build then fetches new
 * files, and an old cached worklet or wasm file never runs with a new bundle.
 */

// Where the blog site keeps the files (static/synths/web/ in that repo).
export const DEFAULT_EMBED_BASE = '/synths/web/'

// Add the trailing slash that the URLs below need. An empty base means the
// host page gave none, so use the default.
export function normalizeBase(base, fallback = DEFAULT_EMBED_BASE) {
  const b = (base ?? '').trim()
  if (b === '') return fallback
  return b.endsWith('/') ? b : `${b}/`
}

// `versions` is optional: { worklet, wasm: { <slug>: hash }, panels: { <svg>: hash } }.
// A file with no hash gets no query.
export function assetUrls(base, desc, versions = {}) {
  const b = normalizeBase(base)
  const v = (hash) => (hash ? `?v=${hash}` : '')
  return {
    wasm: `${b}wasm/${desc.slug}.wasm${v(versions.wasm?.[desc.slug])}`,
    panel: `${b}panels/${desc.panel.svg}${v(versions.panels?.[desc.panel.svg])}`,
    worklet: `${b}bench-processor.js${v(versions.worklet)}`,
  }
}
