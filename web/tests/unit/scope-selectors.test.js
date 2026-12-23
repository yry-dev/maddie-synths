import { describe, expect, it } from 'vitest'
import scopeSelectors, {
  isScoped,
  scopeSelector,
  scopeSelectorList,
  unscopedSelectors,
} from '../../tools/scope-selectors.js'

const S = '.maddie-web-module'

describe('scopeSelector', () => {
  it('puts a class under the scope', () => {
    expect(scopeSelector('.flex', S)).toBe(`${S} .flex`)
    expect(scopeSelector('.wm-card', S)).toBe(`${S} .wm-card`)
  })

  it('moves the document-level selectors onto the widget root', () => {
    expect(scopeSelector(':root', S)).toBe(S)
    expect(scopeSelector(':host', S)).toBe(S)
    expect(scopeSelector('html', S)).toBe(S)
    expect(scopeSelector('body', S)).toBe(S)
  })

  it('does not change a selector that is already under the scope', () => {
    expect(scopeSelector(S, S)).toBe(S)
    expect(scopeSelector(`${S} .wm-card`, S)).toBe(`${S} .wm-card`)
    expect(scopeSelector(`${S}:focus-visible`, S)).toBe(`${S}:focus-visible`)
    expect(scopeSelector(`${S}>p`, S)).toBe(`${S}>p`)
  })

  it('does not take a longer class name for the scope', () => {
    expect(scopeSelector(`${S}-x`, S)).toBe(`${S} ${S}-x`)
    expect(scopeSelector(`${S}s`, S)).toBe(`${S} ${S}s`)
  })

  it('puts element selectors and pseudo-elements under the scope', () => {
    expect(scopeSelector('h1', S)).toBe(`${S} h1`)
    expect(scopeSelector('::placeholder', S)).toBe(`${S} ::placeholder`)
    expect(scopeSelector('.lg\\:flex', S)).toBe(`${S} .lg\\:flex`)
  })

  it('lets the universal selector match the root too', () => {
    expect(scopeSelector('*', S)).toBe(`${S}, ${S} *`)
  })

  it('puts a sibling of the root under the scope, because it is not inside the widget', () => {
    expect(scopeSelector(`${S} ~ p`, S)).toBe(`${S} ${S} ~ p`)
    expect(scopeSelector(`${S}+*`, S)).toBe(`${S} ${S}+*`)
  })

  it('gives the same result on a second pass', () => {
    const once = scopeSelector('.wm-btn', S)
    expect(scopeSelector(once, S)).toBe(once)
  })
})

describe('isScoped', () => {
  it('accepts the root and what is inside it', () => {
    expect(isScoped(S, S)).toBe(true)
    expect(isScoped(`${S} p`, S)).toBe(true)
    expect(isScoped(`${S} > p`, S)).toBe(true)
    expect(isScoped(`${S}:hover .a ~ .b`, S)).toBe(true)
    expect(isScoped(`${S} .a + .b`, S)).toBe(true)
    expect(isScoped(`${S}:is(.a, .b) p`, S)).toBe(true)
  })

  it('rejects a sibling combinator right after the root', () => {
    expect(isScoped(`${S} ~ p`, S)).toBe(false)
    expect(isScoped(`${S} + *`, S)).toBe(false)
    expect(isScoped(`${S}~p`, S)).toBe(false)
    expect(isScoped(`${S}.x + p`, S)).toBe(false)
  })

  it('rejects other selectors', () => {
    expect(isScoped('p', S)).toBe(false)
    expect(isScoped(`${S}-x`, S)).toBe(false)
    expect(isScoped(`p ${S}`, S)).toBe(false)
  })
})

describe('scopeSelectorList', () => {
  it('scopes every member and removes duplicates', () => {
    expect(scopeSelectorList([':root', ':host', '.a'], S)).toEqual([S, `${S} .a`])
  })

  it('makes two members from the universal selector', () => {
    expect(scopeSelectorList(['*', '::before'], S)).toEqual([S, `${S} *`, `${S} ::before`])
  })

  it('keeps the commas inside a functional pseudo-class', () => {
    expect(scopeSelectorList([':is(.a, [x])', ':where(.b, .c)'], S)).toEqual([
      `${S} :is(.a, [x])`,
      `${S} :where(.b, .c)`,
    ])
  })
})

describe('the PostCSS plugin', () => {
  // A small stand-in for the PostCSS tree: only what the plugin walks.
  function fakeRoot(rules) {
    return { walkRules: (fn) => rules.forEach(fn) }
  }

  it('rewrites rule selectors and leaves keyframe steps alone', () => {
    const keyframes = { type: 'atrule', name: 'keyframes', parent: null }
    const rules = [
      { selectors: [':root', ':host'], parent: null },
      { selectors: ['*', '::after'], parent: null },
      { selectors: ['from'], parent: keyframes },
    ]
    scopeSelectors(S).Once(fakeRoot(rules))
    expect(rules[0].selectors).toEqual([S])
    expect(rules[1].selectors).toEqual([S, `${S} *`, `${S} ::after`])
    expect(rules[2].selectors).toEqual(['from'])
  })

  it('leaves a nested rule alone, because its parent carries the scope', () => {
    const media = { type: 'atrule', name: 'media', parent: null }
    const parent = { type: 'rule', selectors: ['.x'], parent: media }
    const nested = { type: 'rule', selectors: ['&:hover', 'p'], parent }
    scopeSelectors(S).Once(fakeRoot([parent, nested]))
    expect(parent.selectors).toEqual([`${S} .x`])
    expect(nested.selectors).toEqual(['&:hover', 'p'])
  })
})

describe('unscopedSelectors', () => {
  it('accepts a stylesheet with every rule under the scope', () => {
    const css = `
      /* a comment with html { } in it */
      @layer theme { ${S} { --color-go: #7cf0b4; } }
      @layer base { ${S}, ${S} *, ${S} ::before { box-sizing: border-box; } }
      @media (width >= 40rem) { ${S} .wm-grid { gap: 1rem; } }
      @property --tw-font-weight { syntax: "*"; inherits: false; }
      ${S} .wm-card { & > p { margin: 0; } &:hover { color: red; } span { color: blue; } }
      ${S} input[type="text"], ${S} :is(.a, .b) { content: "{;}"; }
    `
    expect(unscopedSelectors(css, S)).toEqual([])
  })

  it('finds every global selector', () => {
    const css = `
      :root, :host { --x: 1; }
      @layer base { *, ::after { margin: 0; } html { line-height: 1.5; } }
      @supports (color: red) { body { color: red; } }
      ${S} .ok, .flex { display: flex; }
    `
    expect(unscopedSelectors(css, S)).toEqual([':root', ':host', '*', '::after', 'html', 'body', '.flex'])
  })

  it('finds a sibling of the root, at the top level and when nested', () => {
    const css = `
      ${S} ~ p, ${S} + * { color: red; }
      ${S} { & + p { color: red; } & .ok { color: blue; } }
    `
    expect(unscopedSelectors(css, S)).toEqual([`${S} ~ p`, `${S} + *`, `${S} + p`])
  })

  it('rejects at-rules that name things for the whole document, except Tailwind properties', () => {
    const css = `
      @keyframes spin { from { rotate: 0deg; } to { rotate: 360deg; } }
      @-webkit-keyframes spin { to { rotate: 360deg; } }
      @font-face { font-family: X; src: url(x.woff2); }
      @counter-style thumbs { system: cyclic; symbols: "a"; }
      @property --my-color { syntax: "<color>"; inherits: false; initial-value: red; }
      @property --tw-shadow { syntax: "*"; inherits: false; }
    `
    expect(unscopedSelectors(css, S)).toEqual([
      '@keyframes spin',
      '@-webkit-keyframes spin',
      '@font-face',
      '@counter-style thumbs',
      '@property --my-color',
    ])
  })
})
