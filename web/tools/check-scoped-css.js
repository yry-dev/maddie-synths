// Check that a built embed stylesheet has no rule outside the widget root.
//
//   node tools/check-scoped-css.js dist-embed/maddie-synths.css
//
// Exits 1 and lists the selectors if any rule could reach the host page.
// CI runs this after the embed build (.github/workflows/_web.yml).
import { readFileSync } from 'node:fs'
import { unscopedSelectors } from './scope-selectors.js'

const SCOPE = '.maddie-web-module'

const file = process.argv[2]
if (!file) {
  console.error('usage: node tools/check-scoped-css.js <stylesheet>')
  process.exit(2)
}

const bad = unscopedSelectors(readFileSync(file, 'utf8'), SCOPE)
if (bad.length > 0) {
  console.error(`${file}: ${bad.length} selector(s) not under ${SCOPE}:`)
  for (const sel of bad) console.error(`  ${sel}`)
  process.exit(1)
}
console.log(`${file}: every selector is under ${SCOPE}`)
