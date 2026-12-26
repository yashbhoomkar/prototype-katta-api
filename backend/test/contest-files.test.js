'use strict'
// Why this file exists: a bad contest file must stop the start, and the first and last instant of a contest must be exact. Files and pool are made up.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { loadContests, contestPool } = require('../contest/files')
const { stateAt, windowOf, accepts } = require('../contest/clock')

const POOL = [{ slug: 'e1', difficulty: 'easy' }, { slug: 'm1', difficulty: 'medium' }, { slug: 'm2', difficulty: 'medium' }]
const GOOD = { title: 'First', start: '2027-01-01T10:00:00Z', end: '2027-01-01T12:00:00Z', pick: [{ difficulty: 'easy', hld: 100, lld: 200 }, { difficulty: 'medium', hld: 200, lld: 300 }] }
// a folder of its own per case; text is written as it is so broken JSON can be tried
const dirWith = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contests-'))
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body))
  return dir
}
const errorOf = (files) => {
  try {
    loadContests(dirWith(files), POOL)
  } catch (err) {
    return err.message
  }
  return ''
}

// Intent: good files load sorted by start, in ms, and nothing in them can be changed by a request
test('valid files', () => {
  const later = { ...GOOD, start: '2027-02-01T10:00:00Z', end: '2027-02-01T11:00:00Z' }
  const { list, byId } = loadContests(dirWith({ 'a-later.json': later, 'b-first.json': GOOD, '.DS_Store': 'x' }), POOL)
  assert.deepEqual(list.map((c) => c.id), ['b-first', 'a-later'])
  assert.equal(byId['b-first'].start, Date.parse(GOOD.start))
  assert.equal(byId.constructor, undefined)
  assert.ok(Object.isFrozen(byId['b-first'].pick[0]) && Object.isFrozen(list))
})

// Intent: each rule of the file is refused by file and field
test('each error names the file and field', () => {
  const pick = GOOD.pick
  const cases = [
    [{ title: '' }, /title/], [{ title: 'x'.repeat(81) }, /title/], [{ start: '2027-01-01T10:00:00+05:30' }, /start/],
    [{ start: '2027-02-30T10:00:00Z' }, /start/], [{ end: 'soon' }, /end/], [{ end: GOOD.start }, /after start/],
    [{ end: '2027-01-02T10:00:01Z' }, /24 hours/], [{ pick: [pick[0]] }, /2 to 4/], [{ pick: Array(5).fill(pick[0]) }, /2 to 4/],
    [{ pick: [pick[0], 'x'] }, /pick\[1\]/], [{ pick: [pick[0], { ...pick[1], difficulty: 'Medium' }] }, /pick\[1\]\.difficulty/],
    [{ pick: [pick[0], { ...pick[1], hld: 0 }] }, /pick\[1\]\.hld/], [{ pick: [pick[0], { ...pick[1], lld: 1001 }] }, /pick\[1\]\.lld/],
    [{ pick: [pick[0], { ...pick[1], slug: 'm1' }] }, /unknown key "slug"/], [{ problems: [] }, /unknown key "problems"/],
    [{ pick: [pick[0], pick[0]] }, /2 easy problems, only 1/],
  ]
  for (const [change, expected] of cases) {
    const message = errorOf({ 'c.json': { ...GOOD, ...change } })
    assert.match(message, expected)
    assert.match(message, /c\.json/)
  }
})

// Intent: a contest named like a route of its own would be unreachable, so the start stops
test('reserved id is refused', () => {
  assert.match(errorOf({ 'mine.json': GOOD }), /mine\.json: id .*reserved/)
})

// Intent: one failed start shows every broken file at once
test('all errors of all files in one', () => {
  const message = errorOf({ 'Bad_Id.json': GOOD, 'broken.json': '{', 'notes.txt': 'x', 'list.json': [] })
  for (const name of ['Bad_Id.json', 'broken.json', 'notes.txt', 'list.json']) assert.match(message, new RegExp(name))
})

// Intent: no folder is the normal state before the first contest
test('missing folder is no contests', () => {
  assert.deepEqual(loadContests(path.join(os.tmpdir(), 'no-such-contests-folder'), POOL).list, [])
})

// Intent: only problems with a server judge can be drawn
test('contestPool keeps judged problems', () => {
  const store = { list: [{ slug: 'a', data: { difficulty: 'easy' } }, { slug: 'b', data: { difficulty: 'hard' } }] }
  assert.deepEqual(contestPool(store, (slug) => slug === 'b'), [{ slug: 'b', difficulty: 'hard' }])
})

// Intent: received one second before the end counts, at the end does not; nothing counts before the start
test('clock boundaries', () => {
  const contest = { start: 1000000, end: 2000000 }
  const live = windowOf(contest, { kind: 'live', startedAt: new Date(1500000), endsAt: new Date(3000000) })
  assert.deepEqual(live, { start: 1000000, end: 2000000 })
  assert.ok(accepts(live, contest.end - 1000))
  assert.ok(accepts(live, contest.end - 1))
  assert.ok(!accepts(live, contest.end))
  assert.ok(!accepts(live, contest.start - 1))
  assert.deepEqual([contest.start - 1, contest.start, contest.end - 1, contest.end].map((t) => stateAt(contest, t)), ['before', 'running', 'running', 'ended'])
  assert.deepEqual(windowOf(contest, { kind: 'virtual', startedAt: new Date(5000), endsAt: new Date(9000) }), { start: 5000, end: 9000 })
})
