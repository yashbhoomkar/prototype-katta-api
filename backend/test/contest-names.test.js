'use strict'
// Why this file exists: names are public and unique, so what is refused and what counts as the same name is pinned.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { checkName } = require('../contest/names')

// Intent: spaces are tidied and the key ignores case and spaces, so near copies collide
test('tidied name and key', () => {
  assert.deepEqual(checkName('  Ada   Love_1 '), { name: 'Ada Love_1', key: 'adalove_1' })
  assert.equal(checkName('AB c').key, checkName('abc').key)
  assert.equal(checkName('x'.repeat(20)).name.length, 20)
})

// Intent: non-strings, wrong lengths, lookalike letters and markup are refused
test('refused names', () => {
  for (const raw of [undefined, 7, ['abc'], { toString: () => 'abc' }, '', 'ab', 'x'.repeat(21), 'a b', ' a  b ', 'аdmin', 'a\tbc', 'a\nbc', '<b>x', 'a.b.c']) {
    assert.deepEqual(checkName(raw), { error: 'bad_name' }, String(JSON.stringify(raw)))
  }
})
