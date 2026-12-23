import { describe, expect, it } from 'vitest'
import { DEFAULT_EMBED_BASE, assetUrls, normalizeBase } from '../../src/lib/asset-urls.js'

const desc = { slug: 'mod2-chordal', panel: { svg: 'mod2-chordal.svg' } }

describe('normalizeBase', () => {
  it('adds the trailing slash', () => {
    expect(normalizeBase('/synths/web')).toBe('/synths/web/')
    expect(normalizeBase('/synths/web/')).toBe('/synths/web/')
    expect(normalizeBase('https://example.com/web')).toBe('https://example.com/web/')
  })

  it('uses the default for a missing or empty base', () => {
    expect(normalizeBase(undefined)).toBe(DEFAULT_EMBED_BASE)
    expect(normalizeBase(null)).toBe(DEFAULT_EMBED_BASE)
    expect(normalizeBase('  ')).toBe(DEFAULT_EMBED_BASE)
  })

  it('keeps a relative base', () => {
    expect(normalizeBase('./')).toBe('./')
  })
})

describe('assetUrls', () => {
  it('puts every file at its fixed name under the base', () => {
    expect(assetUrls('/synths/web', desc)).toEqual({
      wasm: '/synths/web/wasm/mod2-chordal.wasm',
      panel: '/synths/web/panels/mod2-chordal.svg',
      worklet: '/synths/web/bench-processor.js',
    })
  })

  it('serves the development page from its own folder', () => {
    expect(assetUrls('./', desc).wasm).toBe('./wasm/mod2-chordal.wasm')
  })

  it('adds the version of each file as a query', () => {
    const versions = { worklet: 'w1', wasm: { 'mod2-chordal': 'a2' }, panels: { 'mod2-chordal.svg': 'p3' } }
    expect(assetUrls('/synths/web/', desc, versions)).toEqual({
      wasm: '/synths/web/wasm/mod2-chordal.wasm?v=a2',
      panel: '/synths/web/panels/mod2-chordal.svg?v=p3',
      worklet: '/synths/web/bench-processor.js?v=w1',
    })
  })

  it('adds no query for a file with no version', () => {
    const urls = assetUrls('/synths/web/', desc, { worklet: 'w1', wasm: {}, panels: {} })
    expect(urls.wasm).toBe('/synths/web/wasm/mod2-chordal.wasm')
    expect(urls.worklet).toBe('/synths/web/bench-processor.js?v=w1')
  })

  it('uses the blog folder when the host page gives no base', () => {
    expect(assetUrls('', desc).panel).toBe('/synths/web/panels/mod2-chordal.svg')
  })
})
