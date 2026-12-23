'use strict'
// Why this file exists: CI only runs npm test, so this is what keeps the reference solutions true, and shows that the
// checker really refuses each kind of mistake.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const YAML = require('yaml')
const { checkSolutions } = require('../scripts/check-solutions')

// Why: the smallest solution that passes, so each case below breaks exactly one thing
const GOOD = {
  design: 'good-one',
  title: 'A table',
  summary: 'Keeps 100 rows in `store.sql`.',
  how: ['a', 'b', 'c'],
  why: ['a', 'b'],
  tradeoffs: ['a', 'b'],
}

// Why a temp folder: the real content is never edited by a test
function errorsFor(t, { solution = GOOD, code = '-- 100 rows\n' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'solutions-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), text)
  }
  put('p/problem.yaml', 'slug: p\n')
  put('p/lld/calibration.yaml', 'drawing: { parts: [], arrows: [], optional: [] }\n')
  put('p/lld/designs/correct/good-one/store.sql', code)
  put('p/lld/designs/wrong/bad-one/store.sql', '')
  if (solution !== null) put('p/lld/solution.yaml', typeof solution === 'string' ? solution : YAML.stringify(solution))
  return checkSolutions(root).join('\n')
}

// Why: the promise to readers is about the content that ships
test('every real problem has a reference solution that passes the check', () => {
  assert.deepStrictEqual(checkSolutions(), [])
})

// Why: without a passing base case, the cases below could fail for another reason
test('the small solution passes', (t) => assert.strictEqual(errorsFor(t), ''))

// Why one case per rule: a rule that stops working would otherwise go unseen
const CASES = [
  ['a missing file', { solution: null }, /is missing/],
  ['a file that is not YAML', { solution: 'a: [' }, /cannot be read/],
  ['an unknown key', { solution: { ...GOOD, extra: 'x' } }, /unknown key/],
  ['a missing key', { solution: { ...GOOD, why: undefined } }, /why: is required/],
  ['a short list', { solution: { ...GOOD, how: ['a'] } }, /how: must be a list/],
  ['an empty string', { solution: { ...GOOD, why: ['a', ' '] } }, /non-empty string/],
  ['a long title', { solution: { ...GOOD, title: 'x'.repeat(80) } }, /under 80/],
  ['a design that is not there', { solution: { ...GOOD, design: 'bad-one' } }, /not a folder in designs\/correct/],
  ['a design name with a path', { solution: { ...GOOD, design: '../wrong/bad-one' } }, /not a folder in designs\/correct/],
  ['a number from nowhere', { solution: { ...GOOD, summary: 'Keeps 7,000 rows.' } }, /number 7000/],
  ['a banned word in a text', { solution: { ...GOOD, summary: 'The judge accepts it.' } }, /must not see "judge"/],
  ['another design named', { solution: { ...GOOD, summary: 'Unlike bad-one.' } }, /must not see "bad-one"/],
  ['a test id in the code', { code: '-- 100 rows, see L-G15\n' }, /store\.sql: a reader must not see "L-G15"/],
  ['a file that is not there', { solution: { ...GOOD, summary: 'See `other.py`.' } }, /`other\.py` is not a file/],
]
for (const [name, broken, expected] of CASES) {
  test(`the check refuses ${name}`, (t) => assert.match(errorsFor(t, broken), expected))
}
