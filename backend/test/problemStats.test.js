// tests: the acceptance figures on GET /v1/problems and /v1/problems/:slug, and the backfill that rebuilds the counters from submission rows
const { test } = require('node:test')
const assert = require('node:assert')
const crypto = require('crypto')
const mongoose = require('mongoose')
const Submission = require('../models/Submission')
const ProblemStat = require('../models/ProblemStat')
const UserActivity = require('../models/UserActivity')
const { slotOf } = require('../models/UserActivity')
const { backfillStats } = require('../services/statsBackfill')
const { acceptanceOf } = require('../services/finalStats')
const { useDatabase, serveApp } = require('./helpers')

const servers = useDatabase()

const EASY = 'order-status-updates'
const MEDIUM = 'restaurant-search'
const USER = new mongoose.Types.ObjectId()
const row = (at, extra = {}) => ({
  userId: USER, problem: EASY, clientId: crypto.randomUUID(), status: 'done', canvas: '{}', files: '{}', verdict: 'Wrong Answer', createdAt: new Date(at), finishedAt: new Date(at), ...extra,
})
const get = async (url, route) => (await fetch(`${url}/v1/problems${route}`)).json()

// Intent: the figure is 0-100 with one decimal, and "no submissions" is null (not 0), so the page can show a dash
test('acceptanceOf rounds to one decimal and is null with no submissions', () => {
  assert.strictEqual(acceptanceOf(undefined), null)
  assert.strictEqual(acceptanceOf(null), null)
  assert.strictEqual(acceptanceOf({ submissions: 0, accepted: 0 }), null)
  assert.strictEqual(acceptanceOf({ submissions: 3, accepted: 0 }), 0)
  assert.strictEqual(acceptanceOf({ submissions: 3, accepted: 1 }), 33.3)
  assert.strictEqual(acceptanceOf({ submissions: 3, accepted: 2 }), 66.7)
  assert.strictEqual(acceptanceOf({ submissions: 1, accepted: 1 }), 100)
})

// Intent: the list and the detail carry submissions and acceptance, null for a problem nobody has submitted to, and the list reads the counters in ONE query for all rows
test('the list and the detail return submissions and acceptance, the list with one counter read', async () => {
  const url = await serveApp(servers)
  let list = await get(url, '')
  assert.ok(list.problems.every((p) => p.submissions === 0 && p.acceptance === null))
  assert.deepStrictEqual(await get(url, `/${EASY}`).then((b) => [b.submissions, b.acceptance]), [0, null])

  await ProblemStat.create({ slug: EASY, submissions: 8, accepted: 3 })
  const ops = []
  mongoose.set('debug', (collection, method) => ops.push(`${collection}.${method}`))
  try {
    list = await get(url, '')
  } finally {
    mongoose.set('debug', false)
  }
  assert.deepStrictEqual(ops, ['problemstats.find'])
  const easy = list.problems.find((p) => p.slug === EASY)
  assert.deepStrictEqual([easy.submissions, easy.acceptance], [8, 37.5])
  assert.deepStrictEqual([list.problems.find((p) => p.slug === MEDIUM).submissions, list.problems.find((p) => p.slug === MEDIUM).acceptance], [0, null])
  const detail = await get(url, `/${EASY}`)
  assert.deepStrictEqual([detail.submissions, detail.acceptance, detail.problem.slug], [8, 37.5, EASY])
  // the detail's other fields are still the precomputed body
  assert.ok(detail.nav && detail.links)
})

// Intent: the validators clients use must follow the figures: a new count changes the ETag, an unchanged one gets a 304
test('the ETag follows the counters', async () => {
  const url = await serveApp(servers)
  const first = await fetch(`${url}/v1/problems/${EASY}`)
  const etag = first.headers.get('etag')
  assert.strictEqual((await fetch(`${url}/v1/problems/${EASY}`, { headers: { 'If-None-Match': etag } })).status, 304)
  await ProblemStat.create({ slug: EASY, submissions: 1, accepted: 1 })
  assert.strictEqual((await fetch(`${url}/v1/problems/${EASY}`, { headers: { 'If-None-Match': etag } })).status, 200)
})

// Intent: an unknown slug is still the plain 404 and costs no counter query
test('an unknown problem is 404 without reading the counters', async () => {
  const url = await serveApp(servers)
  const ops = []
  mongoose.set('debug', (collection, method) => ops.push(`${collection}.${method}`))
  try {
    assert.strictEqual((await fetch(`${url}/v1/problems/ghost`)).status, 404)
  } finally {
    mongoose.set('debug', false)
  }
  assert.deepStrictEqual(ops, [])
})

// Intent: the backfill rebuilds both counters from finished rows only (queued and running rows are not final), keeps the judge's own failures out of a problem's totals
// but in the reader's slot as `unjudged`, and groups into the same 15-minute slots the live path writes
test('the backfill counts finished rows into slots and problems', async () => {
  await Submission.insertMany([
    row('2026-12-01T10:00:00Z', { verdict: 'Accepted' }),
    row('2026-12-01T10:14:59Z'),
    row('2026-12-01T10:15:00Z', { verdict: 'Accepted' }),
    row('2026-12-01T10:20:00Z', { verdict: 'Judge Error' }),
    row('2026-12-01T10:21:00Z', { status: 'queued', verdict: undefined, pending: true }),
    row('2026-12-01T10:22:00Z', { problem: MEDIUM, status: 'running', verdict: undefined }),
  ])
  assert.deepStrictEqual(await backfillStats(), { activity: 2, problems: 1 })
  const slots = await UserActivity.find({}).sort({ slot: 1 }).lean()
  assert.deepStrictEqual(slots.map((s) => [s.slot.toISOString(), s.submissions, s.accepted, s.unjudged]), [
    ['2026-12-01T10:00:00.000Z', 2, 1, 0],
    ['2026-12-01T10:15:00.000Z', 2, 1, 1],
  ])
  assert.deepStrictEqual(slots[0].slot, slotOf('2026-12-01T10:14:59Z'))
  const stat = await ProblemStat.findOne({ slug: EASY }).lean()
  assert.deepStrictEqual([stat.submissions, stat.accepted], [3, 2])
  assert.strictEqual(await ProblemStat.countDocuments({ slug: MEDIUM }), 0)
})

// Intent: safe to run twice: the second run changes nothing, and it never lowers or doubles a counter the live path has already moved
test('the backfill is idempotent and never lowers or doubles a live counter', async () => {
  await Submission.insertMany([row('2026-12-01T10:00:00Z', { verdict: 'Accepted' }), row('2026-12-01T10:01:00Z')])
  await backfillStats()
  await backfillStats()
  const snapshot = async () => [await UserActivity.find({}, { _id: 0 }).lean(), await ProblemStat.find({}, { _id: 0 }).lean()]
  const [slots, stats] = await snapshot()
  assert.deepStrictEqual([slots[0].submissions, slots[0].accepted, stats[0].submissions, stats[0].accepted], [2, 1, 2, 1])
  // the live path counts a new submission (row and counters), then the backfill runs again: still exactly what the rows show
  await Submission.create(row('2026-12-01T10:02:00Z'))
  await UserActivity.updateOne({ userId: USER, slot: slotOf('2026-12-01T10:02:00Z') }, { $inc: { submissions: 1 } })
  await ProblemStat.updateOne({ slug: EASY }, { $inc: { submissions: 1 } })
  await backfillStats()
  const [slots2, stats2] = await snapshot()
  assert.deepStrictEqual([slots2[0].submissions, stats2[0].submissions], [3, 3])
  // trimmed rows: the live counter (5) is higher than the rows (3) and stays
  await UserActivity.updateOne({ userId: USER }, { $set: { submissions: 5 } })
  await backfillStats()
  assert.strictEqual((await UserActivity.findOne({ userId: USER }).lean()).submissions, 5)
})

// Intent: a counter the live path lost (a crash between the row and the bump) is raised to what the rows show, never left low
test('the backfill raises a counter that missed an increment', async () => {
  await Submission.insertMany([row('2026-12-01T10:00:00Z', { verdict: 'Accepted' }), row('2026-12-01T10:01:00Z')])
  await UserActivity.create({ userId: USER, slot: slotOf('2026-12-01T10:00:00Z'), submissions: 1, accepted: 1 })
  await backfillStats()
  assert.deepStrictEqual((await UserActivity.findOne({ userId: USER }).lean()).submissions, 2)
})
