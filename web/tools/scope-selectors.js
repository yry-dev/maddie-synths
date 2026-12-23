/*
 * PostCSS plugin for the embed build. It puts every selector under the
 * widget's root class, so the stylesheet cannot touch anything on the host
 * page outside the widget.
 *
 * The embed stylesheet includes Tailwind's preflight, and Tailwind puts its
 * theme variables on `:root, :host`. Both would reach the whole host page.
 * This plugin runs after Tailwind and rewrites its output: `html`, `body`,
 * `:root` and `:host` become the root class, and every other selector goes
 * under it.
 *
 * The selector logic is a pure function, so a test can run it without
 * PostCSS. The plugin only walks the tree. The approach comes from the embed
 * build of the tgwrapped project.
 */

// Rules inside these at-rules are keyframe steps, not selectors.
const OPAQUE_AT_RULES = /keyframes$/

// At-rules that define a name for the whole document, wherever they sit. A
// root class cannot scope them, so the checker rejects them.
const GLOBAL_AT_RULES =
  /^(-[a-z]+-)?keyframes$|^font-face$|^font-feature-values$|^font-palette-values$|^counter-style$|^property$/

// Tailwind registers its internal `--tw-*` custom properties with @property,
// so that they have initial values and can be animated. These registrations
// are allowed: no host style uses a `--tw-` name except Tailwind itself, and
// Tailwind v4 registers each name with the same definition on every page, so
// a host page that runs its own Tailwind gets an identical registration.
const ALLOWED_GLOBAL_AT_RULE = /^@property\s+--tw-[\w-]+$/

// The end of the compound selector that starts at `i`: the next combinator or
// white space outside brackets.
function compoundEnd(s, i) {
  let depth = 0
  for (; i < s.length; i++) {
    const c = s[i]
    if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth--
    else if (depth === 0 && /[\s>+~]/.test(c)) break
  }
  return i
}

/**
 * True when `selector` can match only the scope element or elements inside
 * it. It must start with the scope class (not a longer class name), and the
 * scope's compound must not be followed by a sibling combinator (`~` or `+`):
 * `.scope ~ p` matches elements of the host page.
 */
export function isScoped(selector, scope) {
  const s = selector.trim()
  if (!s.startsWith(scope)) return false
  const rest = s.slice(scope.length)
  if (rest !== '' && !/^[\s.[:>+~#]/.test(rest)) return false
  const after = s.slice(compoundEnd(s, scope.length)).trimStart()
  return !after.startsWith('~') && !after.startsWith('+')
}

/**
 * Put one selector under `scope`.
 *
 * - `:root`, `:host`, `html` and `body` become the scope itself. The widget
 *   does not own them, and its theme variables then sit on the widget root,
 *   where everything inside inherits them.
 * - `*` matches the root and everything inside it.
 * - A selector that is already under the scope does not change, so a second
 *   pass gives the same result.
 */
export function scopeSelector(selector, scope) {
  const s = selector.trim()
  if (s === '') return s
  if (s === ':root' || s === ':host' || s === 'html' || s === 'body') return scope
  if (s === '*') return `${scope}, ${scope} *`
  if (isScoped(s, scope)) return s
  return `${scope} ${s}`
}

/**
 * Put each selector of a list under `scope`, and remove duplicates.
 *
 * Each entry is one whole selector. Do not split an entry on commas: a comma
 * can be inside `:is()`, `:where()` or `:not()`.
 */
export function scopeSelectorList(selectors, scope) {
  const out = []
  for (const sel of selectors) {
    const scoped = sel.trim() === '*' ? [scope, `${scope} *`] : [scopeSelector(sel, scope)]
    for (const part of scoped) {
      if (part && !out.includes(part)) out.push(part)
    }
  }
  return out
}

// Split a selector list on its top-level commas only.
function splitSelectorList(list) {
  const out = []
  let depth = 0
  let start = 0
  for (let i = 0; i < list.length; i++) {
    const c = list[i]
    if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth--
    else if (c === ',' && depth === 0) {
      out.push(list.slice(start, i).trim())
      start = i + 1
    }
  }
  out.push(list.slice(start).trim())
  return out.filter(Boolean)
}

// Resolve a nested selector against its parent's selectors, as CSS nesting
// does: `&` stands for the parent, and a selector with no `&` is a
// descendant of the parent.
function resolveNested(parents, sel) {
  return parents.map((p) => (sel.includes('&') ? sel.replaceAll('&', p) : `${p} ${sel}`))
}

/**
 * Return every selector in a built stylesheet that is not under `scope`, and
 * every at-rule that defines a document-wide name (see GLOBAL_AT_RULES). An
 * empty result means that no rule can reach the host page. This reads the CSS
 * text without PostCSS, so CI can run it on the built file with no extra
 * dependency (see tools/check-scoped-css.js).
 *
 * Keyframe steps are not selectors. A rule nested in another rule is checked
 * after it is resolved against its parent.
 */
export function unscopedSelectors(css, scope) {
  // Remove comments, and empty the strings: a string can hold a brace or a
  // semicolon.
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""')
  const stack = []
  const bad = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '{') {
      const prelude = text.slice(start, i).trim()
      if (prelude.startsWith('@')) {
        const name = prelude.slice(1).split(/[\s(]/)[0]
        if (GLOBAL_AT_RULES.test(name) && !ALLOWED_GLOBAL_AT_RULE.test(prelude)) bad.push(prelude)
        stack.push({ name })
      } else if (stack.some((f) => f.name && OPAQUE_AT_RULES.test(f.name))) {
        stack.push({ selectors: [] })
      } else {
        const parent = [...stack].reverse().find((f) => f.selectors)
        const own = splitSelectorList(prelude)
        const resolved = parent ? own.flatMap((sel) => resolveNested(parent.selectors, sel)) : own
        for (const sel of resolved) {
          if (!isScoped(sel, scope)) bad.push(sel)
        }
        stack.push({ selectors: resolved })
      }
      start = i + 1
    } else if (c === '}') {
      stack.pop()
      start = i + 1
    } else if (c === ';') {
      start = i + 1
    }
  }
  return bad
}

// A keyframe step is not a selector. A rule nested in another rule is
// relative to its parent, which already carries the scope, so prefixing it
// again would change what it matches.
function skipRule(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === 'rule') return true
    if (p.type === 'atrule' && OPAQUE_AT_RULES.test(p.name)) return true
  }
  return false
}

/** The PostCSS plugin. */
export default function scopeSelectors(scope) {
  return {
    postcssPlugin: 'maddie-web-module-scope-selectors',
    Once(root) {
      root.walkRules((rule) => {
        if (skipRule(rule)) return
        rule.selectors = scopeSelectorList(rule.selectors, scope)
      })
    },
  }
}
scopeSelectors.postcss = true
