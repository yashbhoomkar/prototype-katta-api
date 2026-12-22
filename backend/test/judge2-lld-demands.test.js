// "Every design must also..." (judge2/lld/demands.js) against the generic tests: each test has a line a reader can read, so no hidden test judges a rule
// the page never states.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')
const { demandsFor, LINES, GENERIC_IDS } = require('../judge2/lld/demands')

const PROBLEMS = path.join(__dirname, '..', '..', 'content', 'problems2')
const read = (...p) => YAML.parse(fs.readFileSync(path.join(PROBLEMS, ...p), 'utf8'))

test('every generic test is in exactly one line, and no line names a test that does not exist', () => {
  const named = LINES.flatMap((l) => l.tests)
  assert.deepEqual([...named].sort(), [...GENERIC_IDS].sort())
})

test('each line is short, plain and filled with numbers for every problem that has a code part', () => {
  const slugs = fs.readdirSync(PROBLEMS).filter((s) => fs.existsSync(path.join(PROBLEMS, s, 'lld', 'lld.yaml')))
  assert.ok(slugs.length)
  for (const slug of slugs) {
    for (const { text } of demandsFor(read(slug, 'lld', 'lld.yaml'), read(slug, 'problem.yaml'))) {
      assert.ok(text.length <= 170, `${slug}: ${text}`)
      assert.doesNotMatch(text, /undefined|NaN|null|\u2014|L-G/, `${slug}: ${text}`)
    }
  }
})

test('a problem\'s own numbers and skips show in the lines', () => {
  const lines = demandsFor({ generic: { settings: { 'L-G15c': { reason: 'r', multiplier: 5 } }, skips: [{ test: 'L-G15h', reason: 'r' }, { test: 'L-G03', reason: 'r' }] } }, { targets: { recover_within_s: 12 } })
  const text = lines.map((l) => l.text).join('\n')
  assert.match(text, /rush hour, 5 times the peak/)
  assert.match(text, /up to 12 seconds/)
  assert.doesNotMatch(text, /whole zone/)
  // a line stays while one of its tests still runs
  assert.ok(lines.some((l) => l.tests.includes('L-G04')))
})
