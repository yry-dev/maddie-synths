import { describe, expect, it } from 'vitest'
import { moduleFromQuery, queryWithModule } from '../../src/lib/module-query.js'

const modules = [{ slug: 'mod1-butterfly' }, { slug: 'mod2-chordal' }]

describe('moduleFromQuery', () => {
  it('selects the named module', () => {
    expect(moduleFromQuery('?module=mod2-chordal', modules)).toEqual({ slug: 'mod2-chordal', unknown: '' })
    expect(moduleFromQuery('?x=1&module=mod1-butterfly', modules)).toEqual({ slug: 'mod1-butterfly', unknown: '' })
  })

  it('ignores case and white space at the ends of the name', () => {
    expect(moduleFromQuery('?module=MOD2-Chordal', modules)).toEqual({ slug: 'mod2-chordal', unknown: '' })
    expect(moduleFromQuery('?module=%20Mod1-Butterfly%20', modules)).toEqual({ slug: 'mod1-butterfly', unknown: '' })
  })

  it('selects the first module when the query names none', () => {
    expect(moduleFromQuery('', modules)).toEqual({ slug: 'mod1-butterfly', unknown: '' })
    expect(moduleFromQuery('?module=', modules)).toEqual({ slug: 'mod1-butterfly', unknown: '' })
    expect(moduleFromQuery('?other=1', modules)).toEqual({ slug: 'mod1-butterfly', unknown: '' })
  })

  it('falls back to the first module for an unknown name, and reports the name', () => {
    expect(moduleFromQuery('?module=nope', modules)).toEqual({ slug: 'mod1-butterfly', unknown: 'nope' })
  })

  it('gives an empty slug when there are no modules', () => {
    expect(moduleFromQuery('?module=nope', [])).toEqual({ slug: '', unknown: 'nope' })
  })
})

describe('queryWithModule', () => {
  it('sets the module and keeps other parameters', () => {
    expect(queryWithModule('', 'mod2-chordal')).toBe('?module=mod2-chordal')
    expect(queryWithModule('?module=nope&x=1', 'mod2-chordal')).toBe('?module=mod2-chordal&x=1')
  })

  it('removes the parameter for an empty slug', () => {
    expect(queryWithModule('?module=mod2-chordal', '')).toBe('')
    expect(queryWithModule('?module=mod2-chordal&x=1', '')).toBe('?x=1')
  })
})
