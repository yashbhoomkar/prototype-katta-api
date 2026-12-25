'use strict'
// Why this file exists: the rules of 36-CONTEST-PLAN.md section 2 decide who wins, so each one has a test. Pure, so no database; the problems are made up.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { scoreEntry, rankEntries, placeOf } = require('../contest/scoring')

const START = Date.UTC(2027, 0, 1, 10)
const PROBLEMS = [{ slug: 'p-one', hld: 100, lld: 200 }, { slug: 'p-two', hld: 100, lld: 200 }]
// one Submit, sec seconds after the start
const sub = (problem, half, sec, state, entry) => ({ problem, half, state, entry, receivedAt: new Date(START + sec * 1000) })
const score = (submits) => scoreEntry({ problems: PROBLEMS, submits, start: START })
const person = (id, joined = 0) => ({ _id: id, name: id, joinedAt: new Date(START + joined) })

// Intent: points are the solved halves and time runs from the start to the last scoring Submit
test('points and time of solved halves', () => {
  const r = score([sub('p-one', 'hld', 60, 'right'), sub('p-one', 'lld', 300, 'right')])
  assert.equal(r.points, 300)
  assert.equal(r.seconds, 300)
  assert.deepEqual(r.halves[0].hld, { solvedAt: 60, wrong: 0, pending: 0 })
})

// Intent: a wrong Submit costs 5 minutes only on a half solved later
test('penalty on a solved half, none on an unsolved one', () => {
  const r = score([sub('p-one', 'hld', 10, 'wrong'), sub('p-one', 'hld', 20, 'wrong'), sub('p-one', 'hld', 30, 'right'), sub('p-two', 'hld', 40, 'wrong')])
  assert.equal(r.seconds, 30 + 600)
  assert.equal(r.halves[1].hld.wrong, 1)
})

// Intent: our judge's failure costs nothing, and an unjudged Submit counts for nothing yet
test('void costs nothing and pending is ignored', () => {
  const r = score([sub('p-one', 'hld', 10, 'void'), sub('p-one', 'hld', 20, 'right'), sub('p-two', 'hld', 30, 'pending')])
  assert.equal(r.seconds, 20)
  assert.equal(r.points, 100)
  assert.equal(r.halves[1].hld.pending, 1)
})

// Intent: a half pays once, at its earliest right Submit whatever the judging order, and later Submits change nothing
test('same pass counted once, earliest right wins, wrong after solved is free', () => {
  const r = score([sub('p-one', 'hld', 90, 'right'), sub('p-one', 'hld', 50, 'right'), sub('p-one', 'hld', 70, 'wrong')])
  assert.deepEqual([r.points, r.seconds, r.halves[0].hld.wrong], [100, 50, 0])
})

// Intent: the order of rule 1 holds in the score itself, not only in the route's check: an LLD from before the HLD pass neither pays nor costs
test('an LLD received before its HLD was solved is ignored', () => {
  const early = [sub('p-one', 'lld', 1, 'right'), sub('p-one', 'lld', 2, 'wrong'), sub('p-one', 'hld', 5, 'right')]
  assert.deepEqual([score(early).points, score(early).seconds], [100, 5])
  const later = score([...early, sub('p-one', 'lld', 9, 'right')])
  assert.deepEqual([later.points, later.seconds, later.halves[0].lld.wrong], [300, 9, 0])
})

// Intent: an LLD without its HLD solved in this contest gives nothing; a Submit outside the draw is ignored
test('LLD without HLD and unknown problems give nothing', () => {
  const r = score([sub('p-one', 'lld', 10, 'right'), sub('not-drawn', 'hld', 20, 'right')])
  assert.deepEqual([r.points, r.seconds, r.halves[0].lld.solvedAt], [0, null, null])
})

// Intent: more points beat speed, equal results share a rank (1, 1, 3), and no points means last, unranked, without a time
test('ranking, ties and readers without points', () => {
  const entries = [person('none2', 2), person('slow', 1), person('tieB', 5), person('tieA', 4), person('none1', 1), person('top', 9)]
  const submits = [
    sub('p-one', 'hld', 100, 'right', 'top'), sub('p-two', 'hld', 500, 'right', 'top'),
    sub('p-one', 'hld', 50, 'right', 'tieA'), sub('p-one', 'hld', 50, 'right', 'tieB'),
    sub('p-one', 'hld', 80, 'right', 'slow'), sub('p-one', 'hld', 1, 'wrong', 'none2'),
  ]
  const rows = rankEntries({ problems: PROBLEMS, entries, submits, start: START })
  assert.deepEqual(rows.map((r) => [r.entry._id, r.rank, r.seconds]), [
    ['top', 1, 500], ['tieA', 2, 50], ['tieB', 2, 50], ['slow', 4, 80], ['none1', null, null], ['none2', null, null],
  ])
  const first = rankEntries({ problems: PROBLEMS, entries: [person('b'), person('a'), person('c')], submits: ['a', 'b'].map((e) => sub('p-one', 'hld', 5, 'right', e)).concat(sub('p-one', 'hld', 6, 'right', 'c')), start: START })
  // same join time, so the id decides the order
  assert.deepEqual(first.map((r) => [r.entry._id, r.rank]), [['a', 1], ['b', 1], ['c', 3]])
})

// Intent: a virtual result is placed among the live rows without joining them
test('placeOf', () => {
  const rows = [{ points: 300, seconds: 100 }, { points: 100, seconds: 50 }, { points: 0, seconds: null }]
  assert.equal(placeOf(rows, { points: 300, seconds: 100 }), 1)
  assert.equal(placeOf(rows, { points: 100, seconds: 60 }), 3)
  assert.equal(placeOf(rows, { points: 0, seconds: null }), null)
})
