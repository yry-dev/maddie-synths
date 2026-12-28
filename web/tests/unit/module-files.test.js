// Every web module's JSON description and glue file must be finished.
// scripts/new-web-module.fish writes "FILL IN" in each value it cannot read
// from the Rack module, and a "FILL IN: check" line in the glue header for
// each thing it is not sure of. So a scaffolded web module fails here until
// its author settles every one.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { validLatchChoices } from '../../src/lib/controls.js'
import { controlPage, holeClashes } from '../../src/lib/pages.js'

const DIR = join(import.meta.dirname, '../../modules')
const FIRMWARES = join(import.meta.dirname, '../../../firmwares')

// The first heading of a firmware LICENSE.md -> the licence name that the
// web module's credit shows. A web module's credit names its firmware's
// licence, not the MIT licence of the core rewrite or the glue.
const LICENSES = {
  '# CC0 1.0 Universal (CC0 1.0) Public Domain Dedication': 'CC0 1.0 Universal',
  '# Apache License 2.0': 'Apache License 2.0',
  '# MIT License': 'MIT License',
  '# GNU General Public License v3.0': 'GNU General Public License v3.0',
}

// firmwares/<platform>/<name>/LICENSE.md, or null.
function firmwareLicense(name) {
  for (const platform of readdirSync(FIRMWARES)) {
    const file = join(FIRMWARES, platform, name, 'LICENSE.md')
    if (existsSync(file)) return file
  }
  return null
}
const MARK = 'FILL IN'

// Names from both kinds of file, so a glue file with no JSON is still checked.
const names = [
  ...new Set(
    readdirSync(DIR)
      .filter((f) => f.endsWith('.json') || f.endsWith('.cpp'))
      .map((f) => f.replace(/\.(json|cpp)$/, '')),
  ),
].sort()

describe.each(names)('%s files', (name) => {
  const files = [`${name}.json`, `${name}.cpp`]

  it('come as a pair: a JSON description and a glue file', () => {
    for (const file of files) expect(existsSync(join(DIR, file)), `web/modules/${file}`).toBe(true)
  })

  it(`hold no "${MARK}" marker`, () => {
    const left = files
      .filter((file) => existsSync(join(DIR, file)))
      .flatMap((file) =>
        readFileSync(join(DIR, file), 'utf8')
          .split('\n')
          .map((line, i) => `${file}:${i + 1}: ${line.trim()}`)
          .filter((line) => line.includes(MARK)),
      )
    expect(left, 'finish these lines from scripts/new-web-module.fish').toEqual([])
  })

  // A latch's optional `choices` name its off state and its on state.
  it('give each latch with choices exactly two non-empty names', () => {
    const file = join(DIR, `${name}.json`)
    if (!existsSync(file)) return
    const bad = JSON.parse(readFileSync(file, 'utf8'))
      .controls.filter((c) => c.type === 'latch' && 'choices' in c && !validLatchChoices(c.choices))
      .map((c) => `control ${c.index} (${c.name}): ${JSON.stringify(c.choices)}`)
    expect(bad, 'a latch has "choices": ["<name when off>", "<name when on>"]').toEqual([])
  })

  // Two controls on one hole would be drawn on top of each other. Only paged
  // controls (a "page" on different values of one setting) may share a hole.
  // This also catches a control moved to a hole another control already
  // uses. It cannot check a control against the panel's printed legend.
  it('put each control on its own hole, unless the controls are paged apart', () => {
    const file = join(DIR, `${name}.json`)
    if (!existsSync(file)) return
    const desc = JSON.parse(readFileSync(file, 'utf8'))
    expect(holeClashes(desc.controls), 'controls that share a hole and can show at once').toEqual([])
  })

  it('page each paged control on a setting that has a choice for its value', () => {
    const file = join(DIR, `${name}.json`)
    if (!existsSync(file)) return
    const desc = JSON.parse(readFileSync(file, 'utf8'))
    const bad = desc.controls
      .filter((c) => 'page' in c)
      .filter((c) => {
        const p = controlPage(c)
        const s = p && desc.settings.find((x) => x.index === p.setting)
        return !s || !(p.value >= 0 && p.value < s.choices.length)
      })
      .map((c) => `control ${c.index} (${c.name}): ${JSON.stringify(c.page)}`)
    expect(bad, 'a page is { "setting": <setting index>, "value": <choice index> }').toEqual([])
  })

  it("credits the licence that its firmware folder's LICENSE.md states", () => {
    const file = join(DIR, `${name}.json`)
    if (!existsSync(file)) return
    const license = firmwareLicense(name)
    expect(license, `firmwares/*/${name}/LICENSE.md`).not.toBe(null)
    const heading = readFileSync(license, 'utf8').split('\n')[0].trim()
    expect(Object.keys(LICENSES), `the first heading of ${license}`).toContain(heading)
    expect(JSON.parse(readFileSync(file, 'utf8')).credit.license).toBe(LICENSES[heading])
  })
})
