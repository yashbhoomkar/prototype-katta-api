'use strict'
// Why this file exists: the draw keeps the problems secret until the start and gives every server the same set (section 3). The pool is made up.
const { test, before, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const { useDatabase } = require('./helpers')
const { createDraws, pickProblems } = require('../contest/draw')
const repo = require('../contest/repo')
const { ContestDraw } = require('../contest/model')

useDatabase()
before(() => ContestDraw.init())
beforeEach(() => ContestDraw.deleteMany({}))

const POOL = [...Array(8)].map((_, i) => ({ slug: `easy-${i}`, difficulty: 'easy' })).concat([...Array(8)].map((_, i) => ({ slug: `hard-${i}`, difficulty: 'hard' })))
const PICK = [{ difficulty: 'easy', hld: 100, lld: 200 }, { difficulty: 'hard', hld: 300, lld: 400 }]
const contest = (id, start = 1000) => ({ id, start, end: start + 1000, pick: PICK })
const make = (now = () => 5000) => createDraws({ pool: POOL, now })
const slugs = (draw) => draw.problems.map((p) => p.slug)

// Intent: nobody can learn the problems early, and nothing is written early
test('null before the start and nothing stored', async () => {
  assert.equal(await make(() => 999).get(contest('c1')), null)
  assert.equal(await ContestDraw.countDocuments(), 0)
})

// Intent: two servers asked at the same moment store one draw and give the same answer
test('two servers agree', async () => {
  const [a, b] = [make(), make()]
  const results = await Promise.all([a.get(contest('c1')), b.get(contest('c1')), a.get(contest('c1'))])
  assert.equal(await ContestDraw.countDocuments(), 1)
  assert.deepEqual(slugs(results[0]), slugs(results[1]))
  assert.deepEqual(slugs(results[0]), slugs(results[2]))
})

// Intent: a restart keeps the set, and the points of the draw, even if the file was edited since
test('restart reads the stored draw with its points', async () => {
  const first = await make().get(contest('c1'))
  const edited = { ...contest('c1'), pick: PICK.map((p) => ({ ...p, hld: 1 })) }
  const again = await make().get(edited)
  assert.deepEqual(slugs(again), slugs(first))
  assert.deepEqual(again.problems.map((p) => [p.hld, p.lld]), [[100, 200], [300, 400]])
})

// Intent: the last contests' problems are not repeated while others exist; older ones may return
test('avoids recent draws', async () => {
  const draws = createDraws({ pool: POOL, now: () => 5000, randomInt: () => 0 })
  const seen = []
  for (const id of ['c1', 'c2', 'c3', 'c4']) seen.push(slugs(await draws.get(contest(id)))[0])
  assert.equal(new Set(seen).size, 4)
})

// Intent: a small pool must still give a full set, using recent ones only for what is missing, and never one twice
test('falls back to avoided problems', () => {
  const pool = [{ slug: 'a', difficulty: 'easy' }, { slug: 'b', difficulty: 'easy' }]
  const pick = [PICK[0], PICK[0]]
  const got = pickProblems({ pick, pool, avoid: new Set(['a', 'b']) }).map((p) => p.slug)
  assert.deepEqual(got.sort(), ['a', 'b'])
  assert.equal(pickProblems({ pick, pool, avoid: new Set(['a']) })[0].slug, 'b')
  assert.throws(() => pickProblems({ pick: [...pick, PICK[0]], pool }))
})

// Intent: a database fault at the start must not leave the contest without problems until a restart
test('a failed attempt is retried', async (t) => {
  const draws = make()
  const mock = t.mock.method(repo, 'findDraw', async () => { throw new Error('down') })
  await assert.rejects(draws.get(contest('c1')), /down/)
  mock.mock.restore()
  assert.equal((await draws.get(contest('c1'))).problems.length, 2)
})
