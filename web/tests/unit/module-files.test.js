// Every web module's JSON description and glue file must be finished.
// scripts/new-web-module.fish writes "FILL IN" in each value it cannot read
// from the Rack module, and a "FILL IN: check" line in the glue header for
// each thing it is not sure of. So a scaffolded web module fails here until
// its author settles every one.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { validLatchChoices } from '../../src/lib/controls.js'

const DIR = join(import.meta.dirname, '../../modules')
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
})
