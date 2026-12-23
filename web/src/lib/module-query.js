/*
 * The `module` query string parameter, which selects the web module that a
 * page shows: `?module=mod2-chordal`. Pure functions, so Vitest can run them
 * in node; the picker (src/components/WebModulePicker.vue) passes in
 * `location.search` and gives the result to `history.replaceState`.
 */

export const MODULE_PARAM = 'module'

/**
 * Choose the web module for a query string. `modules` is the sorted list of
 * descriptions. Returns `{ slug, unknown }`: `slug` is the named module, or the
 * first module if the query names none or names one that does not exist.
 * `unknown` is the name that did not match, or '' if there was none. The
 * match ignores case and white space at the ends, so a hand-typed
 * `?module=MOD2-Chordal` works.
 */
export function moduleFromQuery(search, modules) {
  const asked = new URLSearchParams(search).get(MODULE_PARAM)?.trim() ?? ''
  const first = modules[0]?.slug ?? ''
  if (asked === '') return { slug: first, unknown: '' }
  const match = modules.find((m) => m.slug.toLowerCase() === asked.toLowerCase())
  if (match) return { slug: match.slug, unknown: '' }
  return { slug: first, unknown: asked }
}

/**
 * Return `search` with the `module` parameter set to `slug`. Other parameters
 * stay as they are. The result starts with '?', or is '' if no parameter is
 * left.
 */
export function queryWithModule(search, slug) {
  const params = new URLSearchParams(search)
  if (slug) params.set(MODULE_PARAM, slug)
  else params.delete(MODULE_PARAM)
  const s = params.toString()
  return s ? `?${s}` : ''
}
