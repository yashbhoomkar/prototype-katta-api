// tests: the problems passed on the HLD judge in GET /v1/me/progress (`hldPassed`), which the Problems, Dashboard and Profile pages mark.
// The models are stubbed, so no database is needed: what is checked is the shape, the filtering and that one query serves them all.
const { test } = require('node:test')
const assert = require('node:assert')
const Progress = require('../models/Progress')
const Submission = require('../models/Submission')
const { HldPassed } = require('../gates/hldPassed')
const { createProgressController } = require('../controllers/progressController')

const store = (...slugs) => ({ bySlug: new Map(slugs.map((s) => [s, {}])) })

// the old judge's marks are in every answer; no stored submission is the empty form of them
const NO_MARKS = { accepted: {}, solvedWithSolution: [], hldAccepted: {} }

// Why a helper: the controller only needs the reader's id and somewhere to put the answer
const read = async (options) => {
  let body = null
  const res = { status: () => ({ json: (b) => (body = b) }) }
  await createProgressController({ articleStore: store(), problemStore: store('news-feed', 'paste-bin'), ...options }).getProgress({ user: { _id: 'u1' } }, res)
  return body
}

// Intent: the marks come from one grouped read however many problems were passed; a removed problem has no mark
test('hldPassed lists the passed problems with their dates, from one query', async (t) => {
  const at = new Date('2026-12-22T10:00:00Z')
  t.mock.method(Progress, 'find', () => ({ lean: async () => [] }))
  t.mock.method(Submission, 'aggregate', async () => [])
  const query = t.mock.method(HldPassed, 'aggregate', async () => [{ _id: 'news-feed', at }, { _id: 'paste-bin', at }, { _id: 'gone', at }])
  assert.deepStrictEqual(await read({ withHldPassed: true }), { articles: {}, problems: {}, ...NO_MARKS, hldPassed: { 'news-feed': at, 'paste-bin': at } })
  assert.strictEqual(query.mock.callCount(), 1)
  assert.deepStrictEqual(query.mock.calls[0].arguments[0][0], { $match: { userId: 'u1' } })
})

// Intent: an app without the HLD Submit has no hldPassed, with no extra read
test('without the HLD judge there is no hldPassed and no extra query', async (t) => {
  t.mock.method(Progress, 'find', () => ({ lean: async () => [] }))
  t.mock.method(Submission, 'aggregate', async () => [])
  const query = t.mock.method(HldPassed, 'aggregate', async () => [])
  assert.deepStrictEqual(await read({}), { articles: {}, problems: {}, ...NO_MARKS })
  assert.strictEqual(query.mock.callCount(), 0)
})
