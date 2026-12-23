// The two judges joined, with their real parts: a Submit for HLD stores its pass, and then the page's own LLD payload for that drawing ({ drawing, names,
// files }) opens the gate, is built into the judged canvas by the server and is Accepted by the real LLD judge; the Solved ring, the heat map and the streak
// count it. And nothing the reader sends can make the judged canvas differ from the drawing that passed.
const { test, before, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { useDatabase, serveApp, signIn, call } = require('./helpers')
const { createHldSubmit } = require('../judge2/hld/submit')
const HldSubmission = require('../judge2/hld/submit/model')
const { createNodeStore } = require('../judge2/hld/load/nodeStore')
const { createLldSubmit } = require('../judge2/lld/submit')
const { LldSubmission, LldPassed } = require('../judge2/lld/submit/model')
const { runLldJob } = require('../judge2/lld/submit/runner/job')
const { canvasFromDrawing } = require('../judge2/lld/submit/drawing')
const gates = require('../gates/hldPassed')
const UserActivity = require('../models/UserActivity')
const ProblemStat = require('../models/ProblemStat')
const { backfillStats } = require('../services/statsBackfill')
const { SLUG } = require('./judge2LldSubmitKit')
const { LB_YAML } = require('./judge2LldDesignKit')

const FILES = path.join(__dirname, '../../content/problems2', SLUG, 'lld/designs/correct/sql-cache-aside')
const read = (name) => fs.readFileSync(path.join(FILES, name), 'utf8')
const SERVES = ['GET /links/{code}', 'POST /links']
// Why written out: this is the drawing exactly as the page sends it to both routes (web judge2/hld/design.js): node ids, component ids (one of them a
// vendor's, aws.rds), sizes and Serves lists
const DRAWING = {
  parts: [
    { id: 'n1', kind: 'client', caller: 'customer' },
    { id: 'n2', kind: 'client', caller: 'marketing' },
    { id: 'n3', kind: 'load-balancer', sizes: { nodes: 3 } },
    { id: 'n4', kind: 'server', sizes: { copies: 64 }, serves: SERVES },
    { id: 'n5', kind: 'aws.rds', sizes: { replicas: 5 } },
    { id: 'n6', kind: 'cache', sizes: { nodes: 3 } },
  ],
  arrows: [['n1', 'n3'], ['n2', 'n3'], ['n3', 'n4'], ['n4', 'n5'], ['n4', 'n6']].map(([from, to]) => ({ from, to })),
}
const NAMES = { n3: 'lb', n4: 'link_server', n5: 'links_db', n6: 'link_cache' }
const PAYLOAD = { drawing: DRAWING, names: NAMES, files: { 'lb.yaml': LB_YAML, 'link_cache.yaml': read('link_cache.yaml'), 'link_server.py': read('link_server.py'), 'links_db.sql': read('links_db.sql') } }

const servers = useDatabase()
before(async () => { await Promise.all([HldSubmission.init(), gates.HldPassed.init(), LldSubmission.init(), LldPassed.init(), UserActivity.init(), ProblemStat.init()]) })
beforeEach(async () => { await Promise.all([HldSubmission, gates.HldPassed, LldSubmission, LldPassed, UserActivity, ProblemStat].map((m) => m.deleteMany({}))) })

// Both judges in one app. The runner stand-in hands the job the API built to the real worker, and keeps it for the asserts
const makeApp = async () => {
  const jobs = []
  const runner = async (socket, request) => {
    jobs.push(request.job)
    return { status: 'done', attempt: request.attempt, result: await runLldJob(request.job) }
  }
  const hldSubmit = createHldSubmit({ store: createNodeStore(), now: Date.now })
  const lldSubmit = createLldSubmit({ instances: ['sock-1'], now: Date.now, runner, log: () => {} })
  const url = await serveApp(servers, { hldSubmit, lldSubmit })
  return { url, jobs, queue: lldSubmit.queue }
}
const hld = (url, cookie, design = DRAWING) => call(url, 'POST', `/problems/${SLUG}/hld/submissions`, { cookie, body: { design } })
const lld = (url, cookie, body = PAYLOAD) => call(url, 'POST', `/problems/${SLUG}/lld/submissions`, { cookie, body })
const gate = async (url, cookie, drawing = DRAWING) => {
  const res = await call(url, 'POST', `/problems/${SLUG}/lld/gate`, { cookie, body: { drawing } })
  return [res.status, await res.json()]
}
const changed = (edit) => {
  const drawing = structuredClone(DRAWING)
  edit(drawing)
  return drawing
}
const part = (drawing, id) => drawing.parts.find((p) => p.id === id)
const stats = async (url, cookie) => ({
  profile: await (await call(url, 'GET', '/profile-stats', { cookie })).json(),
  activity: await (await call(url, 'GET', '/activity', { cookie })).json(),
})

test('an HLD pass opens the LLD gate for the same drawing, and the Submit is Accepted and counted', async () => {
  const { url, jobs, queue } = await makeApp()
  const cookie = await signIn(url)
  assert.deepEqual(await gate(url, cookie), [200, { open: false, reason: 'no_record', message: 'Finish the HLD first' }])

  const passed = await (await hld(url, cookie)).json()
  assert.equal(passed.submission.passed, true)
  assert.equal(passed.submission.drawingHash, gates.hashDrawing(DRAWING))
  assert.deepEqual(await gate(url, cookie), [200, { open: true }])
  assert.equal(await LldSubmission.countDocuments(), 0)

  const res = await lld(url, cookie)
  assert.equal(res.status, 202)
  const { submission } = await res.json()
  assert.equal(submission.drawingHash, passed.submission.drawingHash)
  await queue.kick()
  await queue.idle()
  const got = await (await call(url, 'GET', `/problems/${SLUG}/lld/submissions/${submission.id}`, { cookie })).json()
  assert.equal(got.submission.verdict, 'Accepted')

  // Why checked on the job: these are the drawing's parts, renamed, with the vendor component read as its block
  assert.deepEqual(jobs[0].canvas.parts.map((p) => [p.id, p.kind, p.file, p.sizes]), [
    ['client_n1', 'client', undefined, undefined], ['client_n2', 'client', undefined, undefined],
    ['lb', 'load-balancer', 'lb.yaml', { nodes: 3 }], ['link_server', 'server', 'link_server.py', { copies: 64 }],
    ['links_db', 'sql-database', 'links_db.sql', { replicas: 5 }], ['link_cache', 'cache', 'link_cache.yaml', { nodes: 3 }],
  ])

  // the ring, the day and the streak: one solved problem, and both Submits on the heat map as passes
  const { profile, activity } = await stats(url, cookie)
  assert.equal(profile.solved.all.solved, 1)
  assert.equal(profile.solved.easy.solved, 1)
  assert.deepEqual(profile.acceptance, { accepted: 2, submissions: 2, rate: 1 })
  assert.deepEqual([activity.totals.submissions, activity.totals.currentStreak, activity.days[0].accepted], [2, 1, 2])

  // Why: the repair job must count the same Submits from the stored rows, and running it over live counters changes nothing
  await backfillStats()
  assert.deepEqual((await stats(url, cookie)).activity.totals, activity.totals)
  await UserActivity.deleteMany({})
  await backfillStats()
  assert.deepEqual((await stats(url, cookie)).activity.days, activity.days)

  // Why: the problems list's acceptance column would stand still without the new judge, and the HLD half must not count as a second solve
  const column = async () => (await ProblemStat.find({}, { _id: 0, submissions: 1, accepted: 1 }).lean())
  assert.deepEqual(await column(), [{ submissions: 1, accepted: 1 }])
  await ProblemStat.deleteMany({})
  await backfillStats()
  assert.deepEqual(await column(), [{ submissions: 1, accepted: 1 }])
})

test('a failed HLD Submit counts its day but passes nothing', async () => {
  const { url } = await makeApp()
  const cookie = await signIn(url)
  const failed = changed((d) => { part(d, 'n4').sizes.copies = 1 })
  assert.equal((await (await hld(url, cookie, failed)).json()).submission.passed, false)
  assert.equal((await gate(url, cookie, failed))[1].open, false)
  const { profile, activity } = await stats(url, cookie)
  assert.deepEqual([profile.solved.all.solved, activity.totals.submissions, activity.days[0].accepted], [0, 1, 0])
})

// Intent: a reader must not be able to pass the HLD with one drawing and be judged on another
test('another drawing, or names that add or drop a part, are refused before anything is queued', async () => {
  const { url, jobs } = await makeApp()
  const cookie = await signIn(url)
  await hld(url, cookie)
  const others = {
    'a bigger size': changed((d) => { part(d, 'n4').sizes.copies = 65 }),
    'an added part': changed((d) => { d.parts.push({ id: 'n7', kind: 'cache', sizes: { nodes: 9 } }) }),
    'a moved arrow': changed((d) => { d.arrows[4] = { from: 'n3', to: 'n6' } }),
    'two parts with their kinds swapped': changed((d) => { [part(d, 'n5').kind, part(d, 'n6').kind] = ['cache', 'aws.rds'] }),
  }
  for (const [why, drawing] of Object.entries(others)) {
    const res = await lld(url, cookie, { ...PAYLOAD, drawing })
    assert.deepEqual([res.status, (await res.json()).reason], [409, 'design_changed'], why)
    assert.equal((await gate(url, cookie, drawing))[1].reason, 'design_changed', why)
  }
  const bad = {
    'a name for a part the drawing has not': { ...NAMES, n7: 'extra' },
    'a part with no name': { n3: 'lb', n4: 'link_server', n5: 'links_db' },
    'two parts with one name': { ...NAMES, n6: 'links_db' },
    'a name for a caller': { ...NAMES, n1: 'phone' },
    'the front door': { ...NAMES, n4: 'main' },
    'a path': { ...NAMES, n4: '../x' },
    'a part named like a caller': { ...NAMES, n4: 'client_n1' },
    'no names at all': undefined,
  }
  for (const [why, names] of Object.entries(bad)) assert.equal((await lld(url, cookie, { ...PAYLOAD, names })).status, 400, why)
  // Why: the old body, a canvas of the reader's own, is no longer read at all
  assert.equal((await lld(url, cookie, { canvas: DRAWING, files: PAYLOAD.files })).status, 400)
  assert.equal(await LldSubmission.countDocuments(), 0)
  assert.equal(jobs.length, 0)
})

// Intent: names only rename: what a part is and how big it is comes from the drawing whatever it is called and whatever else is sent with it
test('swapped names and smuggled fields change no size, kind or arrow of the judged canvas', () => {
  const blockOf = (kind) => (kind === 'aws.rds' ? 'sql-database' : kind)
  const build = (drawing, names) => canvasFromDrawing({ drawing, names, blockOf }).canvas
  const shape = (canvas) => canvas.parts.map((p) => [p.kind, p.sizes, p.zone])
  const honest = build(DRAWING, NAMES)
  const swapped = build(DRAWING, { ...NAMES, n4: 'links_db', n5: 'link_server' })
  assert.deepEqual(shape(swapped), shape(honest))
  assert.equal(swapped.parts.find((p) => p.id === 'link_server').file, 'link_server.sql')
  const smuggled = changed((d) => { Object.assign(part(d, 'n4'), { file: 'other.py', settings: { api_key: 'x' }, copies: 9000 }) })
  assert.deepEqual(build(smuggled, NAMES), honest)
})

// Intent: what a worker or function reads and what starts it are read from the arrows, and a part with no simulator is left out with its arrows
test('sources and triggers come from the drawing, and parts with no simulator are left out', () => {
  const drawing = {
    parts: ['queue', 'worker', 'pubsub', 'function', 'not-simulated'].map((kind, i) => ({ id: `n${i}`, kind })),
    arrows: [{ from: 'n0', to: 'n1' }, { from: 'n2', to: 'n3' }, { from: 'n4', to: 'n1' }],
  }
  const { canvas } = canvasFromDrawing({ drawing, names: { n0: 'jobs', n1: 'worker', n2: 'news', n3: 'fn' }, blockOf: () => undefined })
  assert.deepEqual(canvas.parts.map((p) => [p.id, p.settings]), [['jobs', undefined], ['worker', { source: 'jobs' }], ['news', undefined], ['fn', { trigger: 'pubsub' }]])
  assert.deepEqual(canvas.arrows, [{ from: 'jobs', to: 'worker' }, { from: 'news', to: 'fn' }])
})

// Why shuffled: the gate's hash sorts parts and arrows, so one HLD pass covers every order, and each order must be judged as the same design.
// Why two sources: the queue-fed function must take its trigger and source from that one queue, whichever arrow was drawn first
test('the order a drawing is sent in does not change the judged canvas', () => {
  const drawing = {
    parts: [['n1', 'client'], ['n2', 'pubsub'], ['n3', 'event-stream'], ['n4', 'queue'], ['n5', 'queue'], ['n6', 'function'], ['n7', 'worker']].map(([id, kind]) => ({ id, kind, ...(kind === 'client' && { caller: 'phone' }) })),
    arrows: [['n1', 'n6'], ['n2', 'n6'], ['n3', 'n6'], ['n4', 'n6'], ['n5', 'n6'], ['n5', 'n7'], ['n3', 'n7']].map(([from, to]) => ({ from, to })),
  }
  const names = { n2: 'news', n3: 'log', n4: 'jobs', n5: 'mail', n6: 'fn', n7: 'worker' }
  const build = (d) => JSON.stringify(canvasFromDrawing({ drawing: d, names, blockOf: () => undefined }))
  const first = build(drawing)
  // Why an arrow twice and empty sizes: the hash reads both as the same drawing
  const shuffled = { parts: [...drawing.parts].reverse().map((p) => ({ ...p, sizes: {} })), arrows: [...drawing.arrows, drawing.arrows[2]].reverse() }
  assert.equal(build(shuffled), first)
  const settings = Object.fromEntries(JSON.parse(first).canvas.parts.map((p) => [p.id, p.settings]))
  assert.deepEqual(settings.fn, { trigger: 'queue', source: 'jobs' })
  assert.deepEqual(settings.worker, { source: 'log' })
})

// Why: main.py lets a caller enter at one part, so two clients of it at different parts would be judged at whichever came first
test('two clients of one caller at different parts are refused, and at the same part judged', () => {
  const drawing = (second) => ({
    parts: [{ id: 'n1', kind: 'client', caller: 'phone' }, { id: 'n2', kind: 'client', caller: 'phone' }, { id: 'n3', kind: 'server' }, { id: 'n4', kind: 'server' }],
    arrows: [{ from: 'n1', to: 'n3' }, { from: 'n2', to: second }],
  })
  const build = (d) => canvasFromDrawing({ drawing: d, names: { n3: 'api', n4: 'other' }, blockOf: () => undefined })
  assert.match(build(drawing('n4')).error, /^Two clients of the caller "phone" have arrows to different parts/)
  assert.equal(build(drawing('n3')).error, undefined)
})
