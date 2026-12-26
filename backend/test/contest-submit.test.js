'use strict'
// Why this file exists: Submit inside a contest: what counts, from when, and that nothing is left behind (36-CONTEST-PLAN.md sections 2 and 5).
// The clock is moved by the test, the two judges are stand-ins except where their own behaviour matters, and the draw is made by the code
// from a made-up pool.
const { test, before, beforeEach, mock } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const mongoose = require('mongoose')
const { ORIGIN, useDatabase, serveApp, signIn } = require('./helpers')
const { createContests } = require('../contest')
const repo = require('../contest/repo')
const { ContestDraw, ContestEntry, ContestSubmit } = require('../contest/model')
const { HOLD_MS, LONGEST_JUDGING_MS, RANKING_CACHE_MS } = require('../contest/limits')
const { createHldSubmit, limits: hldLimits } = require('../judge2/hld/submit')
const { createNodeStore } = require('../judge2/hld/load/nodeStore')
const { parseYaml } = require('../judge2/hld/load')
const { judgeHld } = require('../judge2/hld')
const HldSubmission = require('../judge2/hld/submit/model')
const { createLldSubmit, limits: lldLimits } = require('../judge2/lld/submit')
const { LldSubmission, LldPassed } = require('../judge2/lld/submit/model')
const lldRepo = require('../judge2/lld/submit/repo')
const gates = require('../gates/hldPassed')
const { deleteAccount } = require('../services/accountDeletion')
const User = require('../models/User')
const { SLUG, design: lldDesign, bodyOf, result } = require('./judge2LldSubmitKit')

const servers = useDatabase()
const MODELS = [ContestDraw, ContestEntry, ContestSubmit, HldSubmission, gates.HldPassed, LldSubmission, LldPassed]
before(() => Promise.all(MODELS.map((m) => m.init())))

const START = Date.parse('2027-01-01T10:00:00Z')
const END = START + 2 * 60 * 60 * 1000
let t = START
const queues = []
beforeEach(async () => {
  t = START + 1000
  queues.splice(0).forEach((q) => q.stop())
  await Promise.all(MODELS.map((m) => m.deleteMany({})))
})

// SLUG is there because the real judges have it; the other problem exists only for the fakes. randomInt 0 draws them in this order
const OTHER = 'second-problem'
const pool = [{ slug: SLUG, difficulty: 'easy' }, { slug: OTHER, difficulty: 'easy' }]
const round = { id: 'round-one', title: 'Round one', start: START, end: END, pick: [{ difficulty: 'easy', hld: 100, lld: 200 }, { difficulty: 'easy', hld: 300, lld: 400 }] }
const contests = { list: [round], byId: { [round.id]: round } }

const PASS = { design: { pass: true } }
const FAIL = { design: { pass: false } }
const judged = ({ body }) => ({ status: 200, body: { submission: { verdict: 'x' } }, outcome: { passed: body.design.pass === true } })
const queued = ({ submissionId }) => ({ status: 202, body: { submission: { id: String(submissionId), status: 'queued' } } })

// one app; `hld` and `lld` stand in for the judges' submit and may be swapped per test through `judge`
const makeApp = async ({ hld = judged, lld = queued, lldJudge, hldSubmit } = {}) => {
  const judge = { hld, lld }
  const judges = {
    hld: { submit: hldSubmit ? hldSubmit.controller.submit : async (args) => judge.hld(args), bodyLimit: hldLimits.BODY_LIMIT },
    lld: lldJudge
      ? { submit: lldJudge.controller.submit, bodyLimit: lldLimits.BODY_LIMIT, problems: lldJudge.problems, repo: lldRepo }
      : { submit: async (args) => judge.lld(args), bodyLimit: lldLimits.BODY_LIMIT, problems: { load: () => ({}) }, repo: lldRepo },
  }
  const made = createContests({ contests, pool, now: () => t, randomInt: () => 0, judges })
  if (lldJudge) lldJudge.queue.onEnd(made.onLldEnd)
  const url = await serveApp(servers, { contests: made, ...(lldJudge && { lldSubmit: lldJudge }) })
  return { url, judge, made }
}

const api = async (url, method, route, { cookie, body, raw } = {}) => {
  const res = await fetch(`${url}/v1/contests/round-one${route}`, {
    method,
    headers: { Origin: ORIGIN, ...(cookie && { Cookie: cookie }), ...((body || raw) && { 'Content-Type': 'application/json' }) },
    ...((body || raw) && { body: raw || JSON.stringify(body) }),
  })
  return { status: res.status, headers: res.headers, body: await res.json() }
}
const submit = (url, cookie, body = PASS, half = 'hld', slug = SLUG) => api(url, 'POST', `/problems/${slug}/${half}`, { cookie, body })
const join = async (url, who = 'good', route = 'join') => {
  const cookie = await signIn(url, who)
  const res = await api(url, 'POST', `/${route}`, { cookie, body: { name: who } })
  assert.equal(res.status, 201)
  return cookie
}
const ranking = async (url, cookie) => (await api(url, 'GET', '/ranking', { cookie })).body
const rows = () => ContestSubmit.find({}).sort({ receivedAt: 1, _id: 1 }).lean()
const userOf = async (who) => (await User.findOne({ googleSub: `g-${who}` }))._id
// a promise a test resolves by hand, to hold a judge in the middle of its work
const gate = () => {
  let open
  const wait = new Promise((resolve) => { open = resolve })
  return { wait, open }
}
const until = async (ready) => {
  for (let i = 0; i < 300; i++) {
    if (await ready()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('timed out')
}

// Intent: rule 3: the time a Submit arrived counts, however long the judge takes; at the end it is too late and nothing is written
test('received one second before the end counts, exactly at the end is refused', async () => {
  const { url, judge } = await makeApp()
  const cookie = await join(url)
  t = END - 1000
  judge.hld = async (args) => { t = END + 60000; return judged(args) }
  const res = await submit(url, cookie)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.ok(res.body.now && res.body.submission)
  t = END
  const late = await submit(url, cookie, PASS, 'hld', OTHER)
  assert.deepEqual([late.status, late.body.error], [409, 'contest_over'])
  assert.deepEqual((await rows()).map((r) => [Number(r.receivedAt), r.state]), [[END - 1000, 'right']])
  t = END + HOLD_MS
  const table = await ranking(url, cookie)
  assert.deepEqual([table.own.points, table.own.seconds, table.provisional], [100, (END - 1000 - START) / 1000, false])
})

// Intent: who may submit, when and for what: each refusal in its own words, and none leaves a row or reaches a judge
test('not joined, before the start, outside the draw, signed out', async () => {
  let asked = 0
  const { url } = await makeApp({ hld: (args) => { asked++; return judged(args) } })
  t = START - 1
  const cookie = await join(url)
  const stranger = await signIn(url, 'good-x')
  assert.equal((await submit(url, cookie)).body.error, 'contest_not_started')
  t = START
  assert.deepEqual([(await submit(url, stranger)).status, (await submit(url, stranger)).body.error], [403, 'not_joined'])
  assert.equal((await submit(url, null)).status, 401)
  assert.equal((await submit(url, cookie, PASS, 'hld', 'not-drawn')).status, 404)
  assert.equal((await submit(url, cookie, PASS, 'lld', 'not-drawn')).status, 404)
  assert.equal((await api(url, 'POST', `/problems/${SLUG}/hld`, { cookie, raw: '{bad' })).status, 400)
  assert.equal((await api(url, 'POST', `/problems/${SLUG}/hld`, { cookie, body: { design: 'x'.repeat(hldLimits.BODY_LIMIT) } })).status, 413)
  assert.equal(await ContestSubmit.countDocuments() + asked, 0)
})

// Intent: rule 4: what the judge refused was never a Submit; what it failed to judge costs nothing
test('a refused Submit leaves no row; a judge failure is void', async () => {
  const { url, judge } = await makeApp()
  const cookie = await join(url)
  for (const status of [400, 401, 409, 429, 503]) {
    judge.hld = () => ({ status, body: { error: 'no' }, retryAfter: 7 })
    const res = await submit(url, cookie)
    assert.deepEqual([res.status, res.body.error, res.headers.get('retry-after')], [status, 'no', '7'])
    assert.equal(await ContestSubmit.countDocuments(), 0, String(status))
  }
  judge.hld = () => ({ status: 500, body: { error: 'judge_error' } })
  assert.equal((await submit(url, cookie)).status, 500)
  judge.hld = () => { throw new Error('boom') }
  assert.equal((await submit(url, cookie)).status, 500)
  assert.deepEqual((await rows()).map((r) => r.state), ['void', 'void'])
  judge.hld = judged
  await submit(url, cookie)
  const own = (await api(url, 'GET', '', { cookie })).body.problems[0].own.live.hld
  assert.deepEqual([own.state, own.wrong], ['solved', 0])

  // an LLD that threw after reaching the queue will still be judged, so it stays pending
  judge.lld = async ({ userId, submissionId }) => {
    await LldSubmission.create({ _id: submissionId, userId, problem: SLUG, status: 'queued', pending: true, testsVersion: 1, drawingHash: 'h', createdAt: new Date(t) })
    throw new Error('after the insert')
  }
  assert.equal((await submit(url, cookie, {}, 'lld')).status, 500)
  judge.lld = () => { throw new Error('before the insert') }
  assert.equal((await submit(url, cookie, {}, 'lld')).status, 500)
  assert.deepEqual((await ContestSubmit.find({ half: 'lld' }).sort({ _id: 1 }).lean()).map((r) => r.state), ['pending', 'void'])
})

// Intent: an HLD judge that fails after storing its verdict has judged, so a wrong Submit keeps its penalty and a right one its points
test('an HLD error after the verdict was stored settles by that verdict', async () => {
  const { url, judge } = await makeApp()
  const cookie = await join(url)
  judge.hld = async ({ userId, slug, submissionId, body }) => {
    const { passed } = judged({ body }).outcome
    await HldSubmission.create({ _id: submissionId, userId, problem: slug, verdict: 'x', passed, testsVersion: 1, drawingHash: 'h', result: '{}', createdAt: new Date(t) })
    throw new Error('after the insert')
  }
  assert.equal((await submit(url, cookie, FAIL)).status, 500)
  t += 1000
  assert.equal((await submit(url, cookie, PASS)).status, 500)
  assert.deepEqual((await rows()).map((r) => r.state), ['wrong', 'right'])
})

// one of the problem's calibration drawings, as the page would send it
const hldDesign = (kind, name) => {
  const doc = parseYaml(fs.readFileSync(path.join(__dirname, '..', '..', 'content', 'problems2', SLUG, 'hld', 'designs', kind, `${name}.yaml`), 'utf8'), name)
  return { design: { parts: doc.parts, arrows: doc.arrows } }
}

// Intent: two presses at once go through the judge's own line: one is judged, the other is refused and leaves nothing
test('two HLD Submits at once; two problems both count', async () => {
  const held = gate()
  // the real line and storage; only the judging is held, and it judges the one problem that has files whatever the URL says
  const hldSubmit = createHldSubmit({ store: createNodeStore(), now: () => t, judge: async (args) => { await held.wait; return judgeHld({ ...args, problem: SLUG }) } })
  const { url } = await makeApp({ hldSubmit })
  const cookie = await join(url)
  const design = hldDesign('correct', 'cdn-sql-cache')
  const first = submit(url, cookie, design)
  await until(async () => (await ContestSubmit.countDocuments()) === 1)
  const second = await submit(url, cookie, design, 'hld', OTHER)
  assert.deepEqual([second.status, second.body.error], [429, 'submission_pending'])
  assert.equal(await ContestSubmit.countDocuments(), 1)
  held.open()
  assert.equal((await first).status, 200)
  assert.equal((await submit(url, cookie, design, 'hld', OTHER)).status, 200)
  assert.equal((await ranking(url, cookie)).own.points, 400)
})

// Intent: the real HLD judge through a contest: its verdict settles the row, and the row and the judge's history share one id
test('the real HLD judge', async () => {
  const hldSubmit = createHldSubmit({ store: createNodeStore(), now: () => t })
  const { url } = await makeApp({ hldSubmit })
  const cookie = await join(url)
  const wrong = await submit(url, cookie, hldDesign('wrong', 'single-zone'))
  t += 1000
  const right = await submit(url, cookie, hldDesign('correct', 'cdn-sql-cache'))
  assert.deepEqual([wrong.status, wrong.body.submission.passed, right.status, right.body.submission.passed], [200, false, 200, true])
  const made = await rows()
  assert.deepEqual(made.map((r) => r.state), ['wrong', 'right'])
  assert.deepEqual(made.map((r) => String(r.submissionId)), [wrong.body.submission.id, right.body.submission.id])
  assert.equal(await HldSubmission.countDocuments({ _id: { $in: made.map((r) => r.submissionId) } }), 2)
})

// Intent: rules 1, 2 and 5 end to end, for a late joiner: one pass counts once, wrong tries before it cost time, and the body cannot set
// the time, the result or the points
test('late joiner, penalties, the same pass twice, a faked body', async () => {
  const { url } = await makeApp()
  t = START + 3600000
  const cookie = await join(url)
  const faked = { design: { pass: false }, receivedAt: START, passed: true, points: 999, time: 0, outcome: { passed: true } }
  await submit(url, cookie, faked)
  t += 10000
  await submit(url, cookie, { ...PASS, receivedAt: START, now: START })
  t += 10000
  await submit(url, cookie)
  await submit(url, cookie, FAIL)
  // never solved: costs nothing
  await submit(url, cookie, FAIL, 'hld', OTHER)
  assert.equal(Number((await rows())[1].receivedAt), START + 3610000)
  const table = await ranking(url, cookie)
  assert.deepEqual([table.own.points, table.own.seconds], [100, 3610 + 300])
})

// Intent: rule 1: an HLD pass from before the contest does not open the LLD; the pass inside it does, and only for that problem
test('LLD only after the HLD solved in this contest', async () => {
  const { url } = await makeApp()
  const cookie = await join(url)
  await gates.recordPassed({ userId: await userOf('good'), problem: SLUG, drawingHash: 'h', testsVersion: 1, passedAt: new Date(START - 1000) })
  assert.deepEqual((await submit(url, cookie, {}, 'lld')).body.error, 'hld_first')
  await submit(url, cookie, FAIL)
  assert.equal((await submit(url, cookie, {}, 'lld')).status, 409)
  await submit(url, cookie)
  assert.equal((await submit(url, cookie, {}, 'lld', OTHER)).status, 409)
  assert.equal((await submit(url, cookie, {}, 'lld')).status, 202)
  assert.deepEqual((await rows()).filter((r) => r.half === 'lld').map((r) => r.state), ['pending'])
})

// Intent: the queue's callback settles right, wrong and Judge Error (void); the poll is the reader's own only and settles too
test('LLD settling and the poll', async () => {
  const { url, made } = await makeApp()
  const cookie = await join(url)
  await submit(url, cookie)
  for (let i = 0; i < 4; i++) { t += 1000; await submit(url, cookie, {}, 'lld') }
  const [a, b, c, d] = (await rows()).filter((r) => r.half === 'lld')
  await made.onLldEnd({ _id: a.submissionId }, { passed: false, unjudged: false })
  await made.onLldEnd({ _id: b.submissionId }, { passed: false, unjudged: true })
  await made.onLldEnd({ _id: c.submissionId }, { passed: true, unjudged: false })
  await made.onLldEnd({ _id: c.submissionId }, { passed: false, unjudged: false })
  assert.deepEqual((await rows()).filter((r) => r.half === 'lld').map((r) => r.state), ['wrong', 'void', 'right', 'pending'])

  const userId = await userOf('good')
  await LldSubmission.create({ _id: d.submissionId, userId, problem: SLUG, status: 'done', verdict: 'Judge Error', result: '{}', testsVersion: 1, drawingHash: 'h', createdAt: new Date(t) })
  const route = `/problems/${SLUG}/lld/${d.submissionId}`
  const other = await signIn(url, 'good-b')
  assert.equal((await api(url, 'GET', route, { cookie: other })).status, 404)
  assert.equal((await api(url, 'GET', `/problems/${SLUG}/lld/junk`, { cookie })).status, 404)
  assert.equal((await api(url, 'GET', route)).status, 401)
  const got = await api(url, 'GET', route, { cookie })
  assert.deepEqual([got.status, got.body.submission.status, got.body.submission.verdict, !!got.body.now], [200, 'done', 'Judge Error', true])
  assert.equal((await ContestSubmit.findById(d._id)).state, 'void')
})

// Intent: code that does not compile costs in C++ what a syntax error costs in Python: one wrong Submit (S31, correction 8)
test('a Compile Error counts as a wrong Submit, the same in both languages', async () => {
  const design = lldDesign('correct/sql-unique-catch')
  const body = bodyOf(design)
  const inCpp = { ...body, language: 'cpp', files: Object.fromEntries(Object.entries(body.files).map(([name, text]) => (name.endsWith('.py') ? [name.replace(/\.py$/, '.cpp'), 'x'] : [name, text]))) }
  const states = []
  for (const [i, sent] of [body, inCpp].entries()) {
    const lldJudge = createLldSubmit({
      instances: ['sock'], now: () => t, log: () => {}, languages: ['python', 'cpp'], compilerSocket: 'compiler',
      runner: async (socket, request) => ({ status: 'done', attempt: request.attempt, result: { ...result({ verdict: 'Compile Error', stage: 'build' }), results: [] } }),
      compilerRunner: async () => ({ status: 'done', result: { ok: false, errors: [{ file: 'link_server.cpp', line: 1, column: 1, message: 'unknown type name' }] } }),
    })
    queues.push(lldJudge.queue)
    const { url } = await makeApp({ lldJudge })
    const who = `good-${i}`
    const cookie = await join(url, who)
    await gates.recordPassed({ userId: await userOf(who), problem: SLUG, drawingHash: gates.hashDrawing(design.canvas), testsVersion: 3, passedAt: new Date() })
    await submit(url, cookie)
    t += 1000
    const res = await submit(url, cookie, sent, 'lld')
    assert.equal(res.status, 202, JSON.stringify(res.body))
    await lldJudge.queue.idle()
    const row = await LldSubmission.findById(res.body.submission.id).lean()
    assert.equal(row.verdict, 'Compile Error')
    states.push((await rows()).find((r) => r.half === 'lld' && String(r.submissionId) === String(row._id)).state)
  }
  assert.deepEqual(states, ['wrong', 'wrong'])
})

// Intent: the contest's poll shows only a job the contest itself sent: not one from the normal page, not one of a replaced private run
test('the poll knows only the contest jobs', async () => {
  const { url } = await makeApp()
  t = END + 1000
  const cookie = await join(url, 'good', 'virtual')
  const userId = await userOf('good')
  const job = (_id) => LldSubmission.create({ _id, userId, problem: SLUG, status: 'done', verdict: 'Accepted', passed: true, result: '{}', testsVersion: 1, drawingHash: 'h', createdAt: new Date(t) })
  const poll = async (id) => (await api(url, 'GET', `/problems/${SLUG}/lld/${id}`, { cookie })).status

  const normal = new mongoose.Types.ObjectId()
  await job(normal)
  assert.equal(await poll(normal), 404)

  await submit(url, cookie)
  assert.equal((await submit(url, cookie, {}, 'lld')).status, 202)
  const sent = (await rows()).find((r) => r.half === 'lld').submissionId
  await job(sent)
  assert.equal(await poll(sent), 200)

  // a new run takes the old one's rows with it; the judge keeps its own record
  t += 1000
  await join(url, 'good', 'virtual')
  assert.equal(await poll(sent), 404)
})

// Intent: a Submit refused as busy keeps its time for a retry of the same content, even after the end, and the ranking waits for it
test('busy, then the same content again', async () => {
  const { url, judge } = await makeApp()
  const cookie = await join(url)
  const busy = () => ({ status: 503, body: { error: 'judge_busy' }, retryAfter: 5 })
  const content = { design: { pass: true, a: 1, b: { c: 2, d: 3 } } }
  const reordered = { design: { b: { d: 3, c: 2 }, a: 1, pass: true }, receivedAt: 0 }
  t = END - 5000
  judge.hld = busy
  assert.equal((await submit(url, cookie, content)).status, 503)
  assert.equal(await ContestSubmit.countDocuments(), 0)
  // refused again: the first time stays and the 2 minutes start over
  t = END + 100000
  assert.equal((await submit(url, cookie, content)).status, 503)
  assert.equal((await ranking(url, cookie)).provisional, true)
  t = END + HOLD_MS + 60000
  assert.equal((await ranking(url, cookie)).provisional, true)
  // other content is a normal Submit with its own time, which is too late
  assert.equal((await submit(url, cookie, PASS)).body.error, 'contest_over')
  judge.hld = judged
  assert.equal((await submit(url, cookie, reordered)).status, 200)
  assert.deepEqual((await rows()).map((r) => [Number(r.receivedAt), r.state, r.kind]), [[END - 5000, 'right', 'live']])
  t += RANKING_CACHE_MS
  const table = await ranking(url, cookie)
  assert.deepEqual([table.provisional, table.own.points], [false, 100])
  // the hold is used up
  assert.equal((await submit(url, cookie, content)).body.error, 'contest_over')
})

// Intent: a database error while the refused row is removed must cost the reader neither the judge's answer nor the time of the press
test('busy, and the row cannot be removed: the time is still kept', async () => {
  const { url, judge } = await makeApp()
  const cookie = await join(url)
  t = END - 1000
  judge.hld = () => ({ status: 503, body: { error: 'judge_busy' }, retryAfter: 5 })
  const failing = mock.method(repo, 'removeSubmit', async () => { throw new Error('no database') })
  try {
    const res = await submit(url, cookie)
    assert.deepEqual([res.status, res.body.error, res.headers.get('retry-after')], [503, 'judge_busy', '5'])
  } finally {
    failing.mock.restore()
  }
  judge.hld = judged
  t = END + 1000
  assert.equal((await submit(url, cookie)).status, 200)
  // the row left behind is voided by heal and never counts
  t = END + LONGEST_JUDGING_MS + 1000
  assert.equal((await ranking(url, cookie)).own.points, 100)
  assert.deepEqual((await rows()).map((r) => [Number(r.receivedAt), r.state]), [[END - 1000, 'void'], [END - 1000, 'right']])
})

// Intent: a hold lasts 2 minutes and no longer
test('busy, and the retry comes too late', async () => {
  const { url, judge } = await makeApp()
  const cookie = await join(url)
  t = END - 1000
  judge.hld = () => ({ status: 503, body: { error: 'judge_busy' } })
  await submit(url, cookie)
  t += HOLD_MS
  judge.hld = judged
  assert.equal((await submit(url, cookie)).body.error, 'contest_over')
  assert.equal(await ContestSubmit.countDocuments(), 0)
})

// Intent: a Submit that arrived in time may still be writing when others read: the ranking stays provisional until it is done
test('not final while a Submit is in progress', async () => {
  const held = gate()
  const { url } = await makeApp({ hld: async (args) => { await held.wait; return judged(args) } })
  const cookie = await join(url)
  t = END - 1000
  const running = submit(url, cookie)
  await until(async () => (await ContestSubmit.countDocuments()) === 1)
  t = END + LONGEST_JUDGING_MS + HOLD_MS
  // older than any judging, but a request still has it, so it is not voided
  assert.equal((await ranking(url, cookie)).provisional, true)
  assert.equal((await rows())[0].state, 'pending')
  held.open()
  assert.equal((await running).status, 200)
  t += RANKING_CACHE_MS
  assert.equal((await ranking(url, cookie)).provisional, false)
})

// Intent: a process that died between two writes heals at the next read: from the judge's record, or void when there is none after the
// longest judging time
test('healing at a read', async () => {
  const { url } = await makeApp()
  const cookie = await join(url)
  await api(url, 'GET', '')
  const userId = await userOf('good')
  const [entry] = await repo.findEntries(round.id, userId)
  const row = (half, problem, submissionId = new mongoose.Types.ObjectId()) =>
    repo.insertSubmit({ entry: entry._id, contest: round.id, userId, kind: 'live', problem, half, receivedAt: new Date(t), state: 'pending', submissionId })
  const [hld, lld, lost, waiting] = [await row('hld', SLUG), await row('lld', SLUG), await row('hld', OTHER), await row('lld', OTHER)]
  const stored = { userId, problem: SLUG, testsVersion: 1, drawingHash: 'h', createdAt: new Date(t) }
  await HldSubmission.create({ ...stored, _id: hld.submissionId, verdict: 'design_accepted', passed: true, result: '{}' })
  await LldSubmission.create({ ...stored, _id: lld.submissionId, status: 'done', verdict: 'Wrong Answer', passed: false, result: '{}' })
  await LldSubmission.create({ ...stored, _id: waiting.submissionId, status: 'queued', pending: true })
  const states = async () => Object.fromEntries((await rows()).map((r) => [String(r._id), r.state]))
  const expect = (...list) => Object.fromEntries([hld, lld, lost, waiting].map((r, i) => [String(r._id), list[i]]))

  t += LONGEST_JUDGING_MS
  await api(url, 'GET', '', { cookie })
  assert.deepEqual(await states(), expect('right', 'wrong', 'pending', 'pending'))
  t += 1
  await api(url, 'GET', '', { cookie })
  assert.deepEqual(await states(), expect('right', 'wrong', 'void', 'pending'))
})

// Intent: after the end a private run has its own window, its own HLD-first rule, and never enters the ranking
test('a virtual run end to end', async () => {
  const { url, made } = await makeApp()
  const live = await join(url, 'good-live')
  await submit(url, live)
  t = END + 60000
  const cookie = await join(url, 'good', 'virtual')
  const from = t
  assert.equal((await submit(url, live)).body.error, 'contest_over')
  assert.equal((await submit(url, cookie, {}, 'lld')).body.error, 'hld_first')
  t += 1000
  assert.equal((await submit(url, cookie)).status, 200)
  t += 1000
  assert.equal((await submit(url, cookie, {}, 'lld')).status, 202)
  const [lld] = (await rows()).filter((r) => r.half === 'lld')
  await made.onLldEnd({ _id: lld.submissionId }, { passed: true, unjudged: false })
  const own = (await api(url, 'GET', '', { cookie })).body
  assert.deepEqual([own.virtual.points, own.virtual.seconds], [300, 2])
  assert.equal((await ranking(url)).total, 1)
  t = from + (END - START)
  assert.equal((await submit(url, cookie, PASS, 'hld', OTHER)).body.error, 'contest_over')
})

// Intent: an account deleted while its Submit is being judged leaves no contest row
test('account deleted during judging', async () => {
  const { url, judge } = await makeApp()
  const cookie = await join(url)
  const userId = await userOf('good')
  judge.hld = async (args) => { await deleteAccount(userId); return judged(args) }
  const res = await submit(url, cookie)
  assert.deepEqual([res.status, res.body.error], [401, 'Signed out'])
  assert.equal(await ContestSubmit.countDocuments() + await ContestEntry.countDocuments(), 0)
})

// a real LLD judge with a stand-in runner, and a reader who has solved the HLD in the contest and at the judge's gate
const DESIGN = lldDesign('correct/sql-unique-catch')
const lldJudgeWith = (runner, log = () => {}) => {
  const made = createLldSubmit({ instances: ['sock-1'], now: () => t, runner, log, busyRetryMs: 5, failedRetryMs: 5 })
  queues.push(made.queue)
  return made
}
const accepted = async (socket, request) => ({ status: 'done', attempt: request.attempt, result: result() })
const readyForLld = async (url) => {
  const cookie = await join(url)
  await submit(url, cookie)
  await gates.recordPassed({ userId: await userOf('good'), problem: SLUG, drawingHash: gates.hashDrawing(DESIGN.canvas), testsVersion: 1, passedAt: new Date(t) })
  return cookie
}
const lldRow = async () => (await rows()).find((r) => r.half === 'lld')

// Intent: a restart while an LLD Submit is running: the next process judges it again and its contest row is settled
test('API restart with an LLD Submit pending', async () => {
  const first = lldJudgeWith(() => new Promise(() => {}))
  const one = await makeApp({ lldJudge: first })
  const cookie = await readyForLld(one.url)
  const sent = await submit(one.url, cookie, bodyOf(DESIGN), 'lld')
  assert.equal(sent.status, 202)
  await until(async () => (await LldSubmission.findOne({}).lean()).status === 'running')
  assert.equal((await lldRow()).state, 'pending')
  first.queue.stop()

  const second = lldJudgeWith(accepted)
  const two = await makeApp({ lldJudge: second })
  await second.queue.start()
  await second.queue.idle()
  const row = await lldRow()
  assert.equal(row.state, 'right')
  assert.equal(String(row.submissionId), sent.body.submission.id)
  assert.equal((await ranking(two.url, cookie)).own.points, 300)
})

// Intent: the queue's new callback: a failing listener is logged by name and changes nothing, and nobody is told about a deleted account
test('queue.onEnd', async () => {
  const logs = []
  let during = async () => {}
  const lld = lldJudgeWith(async (socket, request) => { await during(); return accepted(socket, request) }, (line) => logs.push(line))
  const told = []
  lld.queue.onEnd(async () => { throw new TypeError('secret detail') })
  const { url } = await makeApp({ lldJudge: lld })
  lld.queue.onEnd((row, outcome) => told.push(outcome))
  const cookie = await readyForLld(url)
  await submit(url, cookie, bodyOf(DESIGN), 'lld')
  await lld.queue.idle()
  assert.deepEqual(told, [{ passed: true, unjudged: false }])
  assert.equal((await lldRow()).state, 'right')
  assert.ok(logs.includes('LLD end listener failed: TypeError') && !logs.join().includes('secret'))

  // gone without the queue hearing of it, so the run finishes and only the post-write guard stands
  during = () => User.deleteMany({})
  await submit(url, cookie, bodyOf(DESIGN), 'lld')
  await lld.queue.idle()
  assert.equal(told.length, 1)
})
