'use strict'
// Why this file exists: H7 (22 section 10), Submit for HLD on the server: sign-in, the one-at-a-time line, the limits, the stored result, the "HLD passed" record,
// and the promise that nothing hidden reaches the reader. It uses the real URL shortener files and its calibration drawings, and the in-memory MongoDB of helpers.js.
const { test, before, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { useDatabase, serveApp, signIn, ORIGIN } = require('./helpers')
const { createHldSubmit } = require('../judge2/hld/submit')
const { createHldQueue, QueueRefusal } = require('../judge2/hld/submit/queue')
const { bandResult } = require('../judge2/hld/submit/band')
const HldSubmission = require('../judge2/hld/submit/model')
const gates = require('../gates/hldPassed')
const { createNodeStore } = require('../judge2/hld/load/nodeStore')
const { parseYaml } = require('../judge2/hld/load')
const { judgeHld } = require('../judge2/hld')

const { HldPassed } = gates
const SLUG = 'url-shortener'
const DESIGNS = path.join(__dirname, '..', '..', 'content', 'problems2', SLUG, 'hld', 'designs')

// Why only parts and arrows: that is what the page sends (the judged format); the calibration files also carry expect/why/must_fail
const design = (kind, name) => {
  const doc = parseYaml(fs.readFileSync(path.join(DESIGNS, kind, `${name}.yaml`), 'utf8'), name)
  return { parts: doc.parts, arrows: doc.arrows }
}
const clone = (x) => JSON.parse(JSON.stringify(x))

const servers = useDatabase()
before(async () => {
  // the two collections of H7 get their indexes before the first test, as server.js does at startup
  await Promise.all([HldSubmission.init(), HldPassed.init()])
})
beforeEach(async () => {
  await Promise.all([HldSubmission.deleteMany({}), HldPassed.deleteMany({})])
})

// one app per test with its own queue, counters and a clock the test can move
const makeApp = async (options = {}) => {
  const clock = { t: Date.UTC(2026, 11, 21, 12, 0, 0) }
  const hldSubmit = createHldSubmit({ store: createNodeStore(), now: () => clock.t, ...options })
  const url = await serveApp(servers, { hldSubmit })
  return { url, clock, hldSubmit }
}
const post = (url, cookie, body, { slug = SLUG, origin = ORIGIN, raw } = {}) =>
  fetch(`${url}/v1/me/problems/${slug}/hld/submissions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }), ...(origin && { Origin: origin }) },
    body: raw !== undefined ? raw : JSON.stringify(body),
  })
const latest = (url, cookie, slug = SLUG) => fetch(`${url}/v1/me/problems/${slug}/hld/submissions/latest`, { headers: { ...(cookie && { Cookie: cookie }) } })

// ---- sign-in and guards -------------------------------------------------------------------------------------------------------------------

// Intent: 21 section 11, "Sign-in: yes". A signed-out request is refused before any judging, for Submit and for the read
test('signed out is refused, for Submit and for the last result', async () => {
  const { url } = await makeApp()
  const res = await post(url, null, { design: design('correct', 'cdn-sql-cache') })
  assert.equal(res.status, 401)
  assert.equal((await latest(url, null)).status, 401)
  assert.equal(await HldSubmission.countDocuments(), 0)
  assert.equal(await HldPassed.countDocuments(), 0)
})

// Intent: the cookie is SameSite=Lax, so a write must come from our own frontend (the same rule as every /v1/me write)
test('a Submit from another origin is refused', async () => {
  const { url } = await makeApp()
  const cookie = await signIn(url)
  assert.equal((await post(url, cookie, { design: design('correct', 'cdn-sql-cache') }, { origin: 'https://evil.example' })).status, 403)
})

// Intent: a problem with no HLD files (or a junk slug) is "not found", with the same words as the old judge, and costs no body buffering
test('an unknown problem or a junk slug is a 404', async () => {
  const { url } = await makeApp()
  const cookie = await signIn(url)
  assert.equal((await post(url, cookie, { design: design('correct', 'cdn-sql-cache') }, { slug: 'no-such-problem' })).status, 404)
  assert.equal((await post(url, cookie, { design: design('correct', 'cdn-sql-cache') }, { slug: '..%2F..%2Fetc' })).status, 404)
})

// Intent: a body that is not a drawing is a 400 that uses no quota and no judge time; a drawing the judge cannot read is NOT a 400, it is a Design Error result
test('a body that is not a drawing is a 400; an unreadable drawing is a stored Design Error', async () => {
  const { url } = await makeApp()
  const cookie = await signIn(url)
  for (const body of [{}, { design: 'x' }, { design: { parts: [] } }, { design: { parts: [], arrows: {} } }, { design: { parts: new Array(301).fill({}), arrows: [] } }]) {
    assert.equal((await post(url, cookie, body)).status, 400, JSON.stringify(body).slice(0, 40))
  }
  assert.equal((await post(url, cookie, null, { raw: '{not json' })).status, 400)
  assert.equal(await HldSubmission.countDocuments(), 0)
  // the judge reads it and says Design Error (an unreadable drawing still ends in a verdict)
  const res = await post(url, cookie, { design: { parts: [{ id: 'x', kind: 'not a kind' }], arrows: [] } })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.result.verdict, 'design_error')
  assert.equal(body.submission.passed, false)
  assert.equal(await HldPassed.countDocuments(), 0)
})

// Intent: the body limit is the route's own (100 KB); a bigger body is refused without being judged
test('a body over the limit is refused', async () => {
  const { url } = await makeApp()
  const cookie = await signIn(url)
  const big = { design: { parts: [{ id: 'a', kind: 'server', name: 'x'.repeat(120 * 1024) }], arrows: [] } }
  assert.equal((await post(url, cookie, big)).status, 413)
})

// ---- the result and the record --------------------------------------------------------------------------------------------------------------

// Intent: 22 section 10, H7 "done when": a Submit from a test account stores its result and the "HLD passed" record
test('a Submit that is Design Accepted stores its result and the HLD passed record', async () => {
  const { url, clock } = await makeApp()
  const cookie = await signIn(url, 'good-a')
  const d = design('correct', 'cdn-sql-cache')
  const res = await post(url, cookie, { design: d })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.result.verdict, 'design_accepted')
  assert.equal(body.result.verdictTitle, 'Design Accepted')
  assert.equal(body.result.mode, 'submit')
  assert.equal(body.result.complete, true)
  assert.equal(body.submission.passed, true)
  assert.equal(body.hldDone, true)

  const rows = await HldSubmission.find().lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].passed, true)
  assert.equal(rows[0].problem, SLUG)
  assert.equal(rows[0].drawingHash, gates.hashDrawing(d))
  assert.equal(rows[0].createdAt.getTime(), clock.t)
  assert.deepEqual(JSON.parse(rows[0].result), body.result, 'what is stored is what the reader was shown')

  const records = await HldPassed.find().lean()
  assert.equal(records.length, 1)
  assert.deepEqual(Object.keys(records[0]).sort(), ['_id', 'drawingHash', 'passedAt', 'problem', 'problemVersion', 'testsVersion', 'userId'])
  assert.equal(records[0].problem, SLUG)
  assert.equal(records[0].drawingHash, gates.hashDrawing(d))
  assert.equal(records[0].testsVersion, body.result.testsVersion)
  assert.equal(records[0].passedAt.getTime(), clock.t)
  assert.equal(String(records[0].userId), String(rows[0].userId))

  // the gate's own read (what the LLD judge calls) finds exactly this design for exactly this reader
  const found = await gates.findPassed({ userId: records[0].userId, problem: SLUG, drawingHash: gates.hashDrawing(d) })
  assert.equal(String(found._id), String(records[0]._id))
  assert.equal(await gates.findPassed({ userId: records[0].userId, problem: SLUG, drawingHash: gates.hashDrawing(design('wrong', 'single-zone')) }), null)
  assert.equal(await gates.hasPassedProblem(records[0].userId, SLUG), true)

  // the read gives the same result back
  const again = await (await latest(url, cookie)).json()
  assert.equal(again.hldDone, true)
  assert.deepEqual(again.result, body.result)
  assert.equal(again.submission.id, body.submission.id)
})

// Intent: a Submit that fails stores its result (the reader sees it again) but writes NO record, so the LLD gate stays shut
test('a failed Submit stores its result and writes no record', async () => {
  const { url } = await makeApp()
  const cookie = await signIn(url)
  const res = await post(url, cookie, { design: design('wrong', 'single-zone') })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.notEqual(body.result.verdict, 'design_accepted')
  assert.equal(body.submission.passed, false)
  assert.equal(body.hldDone, false)
  assert.equal(await HldSubmission.countDocuments({ passed: false }), 1)
  assert.equal(await HldPassed.countDocuments(), 0)
  const again = await (await latest(url, cookie)).json()
  assert.equal(again.hldDone, false)
  assert.equal(again.result.verdict, body.result.verdict)
})

// Intent: a reader with nothing submitted gets nulls, not an error: "nothing yet" is a normal state of the page
test('the last result of a reader with no Submit is empty, and one reader never sees another\'s', async () => {
  const { url } = await makeApp()
  const a = await signIn(url, 'good-a')
  const b = await signIn(url, 'good-b')
  assert.deepEqual(await (await latest(url, a)).json(), { hldDone: false, submission: null, result: null })
  await post(url, a, { design: design('correct', 'cdn-sql-cache') })
  assert.deepEqual(await (await latest(url, b)).json(), { hldDone: false, submission: null, result: null })
})

// Intent: a later failing Submit leaves the earlier pass in force (the record is about a design that did pass), and "newest" is by time
test('a pass then a fail: the record stays, the newest result is the fail', async () => {
  const { url, clock } = await makeApp()
  const cookie = await signIn(url)
  await post(url, cookie, { design: design('correct', 'cdn-sql-cache') })
  clock.t += 1000
  await post(url, cookie, { design: design('wrong', 'single-zone') })
  const again = await (await latest(url, cookie)).json()
  assert.equal(again.hldDone, true)
  assert.equal(again.submission.passed, false)
  assert.equal(await HldPassed.countDocuments(), 1)
})

// Intent: the same design passing again (with a moved label, a new order) refreshes the ONE record, so the table does not grow with presses
test('passing the same design again refreshes the one record', async () => {
  const { url, clock } = await makeApp()
  const cookie = await signIn(url)
  const d = design('correct', 'cdn-sql-cache')
  await post(url, cookie, { design: d })
  clock.t += 60 * 1000
  const e = clone(d)
  e.parts.reverse()
  e.arrows.reverse()
  e.parts[0].name = 'Renamed'
  const res = await post(url, cookie, { design: e })
  assert.equal((await res.json()).result.verdict, 'design_accepted')
  const records = await HldPassed.find().lean()
  assert.equal(records.length, 1)
  assert.equal(records[0].passedAt.getTime(), clock.t)
  assert.equal(await HldSubmission.countDocuments(), 2)
})

// Intent: the lists mark a pass from the progress read, per reader: the passed problem and its date, and nothing for anyone else
test('a pass appears in the reader\'s own progress as hldPassed', async () => {
  const { url, clock } = await makeApp()
  const cookie = await signIn(url, 'good-a')
  await post(url, cookie, { design: design('correct', 'cdn-sql-cache') })
  const mine = await (await fetch(`${url}/v1/me/progress`, { headers: { Cookie: cookie } })).json()
  assert.deepEqual(mine.hldPassed, { [SLUG]: new Date(clock.t).toISOString() })
  const other = await signIn(url, 'good-b')
  assert.deepEqual((await (await fetch(`${url}/v1/me/progress`, { headers: { Cookie: other } })).json()).hldPassed, {})
})

// Intent: the history per reader and problem is bounded with no job (limits.MAX_PER_PROBLEM), and the record table is bounded per reader and problem too
test('histories are bounded', async () => {
  const { url, clock } = await makeApp({ limit: { perMinute: 1000, perDay: 1000 } })
  const cookie = await signIn(url)
  // a cheap drawing the judge refuses at once, so 22 Submits are fast
  const junk = { design: { parts: [{ id: 'x', kind: 'not a kind' }], arrows: [] } }
  for (let i = 0; i < 22; i += 1) {
    clock.t += 1000
    assert.equal((await post(url, cookie, junk)).status, 200)
  }
  assert.equal(await HldSubmission.countDocuments(), 20)
  const userId = (await HldSubmission.findOne().lean()).userId
  for (let i = 0; i < gates.MAX_RECORDS_PER_PROBLEM + 3; i += 1) {
    await gates.recordPassed({ userId, problem: SLUG, drawingHash: `h${i}`, testsVersion: 1, passedAt: new Date(clock.t + i) })
  }
  assert.equal(await HldPassed.countDocuments({ userId }), gates.MAX_RECORDS_PER_PROBLEM)
  assert.equal(await gates.findPassed({ userId, problem: SLUG, drawingHash: 'h0' }), null, 'the oldest went')
  assert.ok(await gates.findPassed({ userId, problem: SLUG, drawingHash: `h${gates.MAX_RECORDS_PER_PROBLEM + 2}` }))
})

// ---- the drawing hash -----------------------------------------------------------------------------------------------------------------------

// Intent: 21 section 8 (owner, 2026-12-20): positions, labels and the camera are left out, so moving a part never asks for a new Submit for HLD
test('the hash ignores positions, labels, the camera, order and a repeated arrow', () => {
  const d = design('correct', 'cdn-sql-cache')
  const base = gates.hashDrawing(d)
  assert.match(base, /^[0-9a-f]{64}$/)
  const moved = clone(d)
  moved.parts.forEach((p, i) => Object.assign(p, { x: i * 10, y: i * 7, position: { x: 1, y: 2 }, label: `L${i}`, name: `renamed ${i}` }))
  moved.camera = { x: 5, y: 9, zoom: 2 }
  assert.equal(gates.hashDrawing(moved), base, 'positions, labels, names and camera')
  const shuffled = clone(d)
  shuffled.parts.reverse()
  shuffled.arrows.reverse()
  assert.equal(gates.hashDrawing(shuffled), base, 'order')
  const twice = clone(d)
  twice.arrows.push({ ...twice.arrows[0] })
  assert.equal(gates.hashDrawing(twice), base, 'an arrow drawn twice counts once, as in the judge')
  const keys = clone(d)
  keys.parts = keys.parts.map((p) => Object.fromEntries(Object.entries(p).reverse()))
  assert.equal(gates.hashDrawing(keys), base, 'key order')
  const noZone = clone(d)
  const client = noZone.parts.find((p) => p.kind === 'client')
  client.zone = null
  assert.equal(gates.hashDrawing(noZone), base, 'zone null and no zone are the same')
})

// Intent: everything judged DOES change the hash, so a changed design needs a new Submit for HLD
test('the hash changes with every judged field', () => {
  const d = design('correct', 'cdn-sql-cache')
  const base = gates.hashDrawing(d)
  const server = (x) => x.parts.find((p) => p.serves && p.serves.length)
  const changes = {
    size: (x) => { server(x).sizes.copies += 1 },
    kind: (x) => { x.parts.find((p) => p.kind === 'cache').kind = 'key-value-store' },
    zone: (x) => { server(x).zone = 'zone-z' },
    serves: (x) => { server(x).serves = server(x).serves.slice(1) },
    arrow: (x) => { x.arrows.pop() },
    part: (x) => { x.parts.pop() },
    id: (x) => { x.parts[0].id = `${x.parts[0].id}2` },
    caller: (x) => { x.parts[0].caller = 'someone_else' },
    direction: (x) => { const a = x.arrows[0]; x.arrows[0] = { from: a.to, to: a.from } },
  }
  const seen = new Set([base])
  for (const [name, change] of Object.entries(changes)) {
    const x = clone(d)
    change(x)
    const h = gates.hashDrawing(x)
    assert.notEqual(h, base, name)
    assert.ok(!seen.has(h), `${name} collides with another change`)
    seen.add(h)
  }
})

// Intent: the hash is a pure function of judged content, so the LLD judge can compute the same one; a thing that is not a drawing is refused, not hashed
test('the hash is deterministic and refuses a non-drawing', () => {
  const d = design('correct', 'kv-cache-three-zones')
  assert.equal(gates.hashDrawing(d), gates.hashDrawing(clone(d)))
  assert.throws(() => gates.hashDrawing({ parts: [] }), TypeError)
  assert.throws(() => gates.hashDrawing(null), TypeError)
  assert.doesNotThrow(() => gates.hashDrawing({ parts: [1, null, 'x'], arrows: [null, 5] }))
})

// Intent: gates/hldPassed.js belongs to neither judge, so it keeps its own list of sizes; this fails the day the judge's schema gains a size the hash would ignore
test('the hash covers every size the drawing schema allows', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'judge2', 'hld', 'schema', 'design.schema.json'), 'utf8'))
  assert.deepEqual([...gates.SIZE_KEYS].sort(), Object.keys(schema.$defs.part.properties.sizes.properties).sort())
})

// Intent: D14, nothing shared: the gate module imports no judge, and the Submit code imports neither the old judge nor the LLD judge (the load test covers the rest of judge2/hld)
test('the gate module and submit/ import no other judge', () => {
  const files = [path.join(__dirname, '..', 'gates', 'hldPassed.js'), ...fs.readdirSync(path.join(__dirname, '..', 'judge2', 'hld', 'submit')).map((f) => path.join(__dirname, '..', 'judge2', 'hld', 'submit', f))]
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8').replace(/\/\/[^\n]*/g, '')
    assert.ok(!/require\(['"][./]*\/?judge\//.test(text) && !/judge2\/lld|\.\.\/lld/.test(text), `${f} imports another judge`)
    if (f.endsWith('hldPassed.js')) assert.ok(!/judge2/.test(text), 'the gate module imports nothing from judge2')
  }
})

// ---- limits and the line --------------------------------------------------------------------------------------------------------------------

// Intent: 10 a minute (here 2), counted per reader, with a Retry-After; the window moves with the clock; a refused or invalid request uses none
test('the per-minute limit is enforced per reader and clears with time', async () => {
  const { url, clock } = await makeApp({ limit: { perMinute: 2, perDay: 100 } })
  const a = await signIn(url, 'good-a')
  const b = await signIn(url, 'good-b')
  const junk = { design: { parts: [{ id: 'x', kind: 'not a kind' }], arrows: [] } }
  assert.equal((await post(url, a, { design: 'bad' })).status, 400, 'invalid requests are free')
  assert.equal((await post(url, a, junk)).status, 200)
  assert.equal((await post(url, a, junk)).status, 200)
  const refused = await post(url, a, junk)
  assert.equal(refused.status, 429)
  assert.deepEqual(await refused.json(), { error: 'too_many_requests' })
  assert.ok(Number(refused.headers.get('retry-after')) >= 1)
  assert.equal((await post(url, b, junk)).status, 200, 'another reader has their own count')
  clock.t += 61 * 1000
  assert.equal((await post(url, a, junk)).status, 200)
})

// Intent: 100 a day (here 3) is a separate counter from the minute one: a reader who waits out the minute is still stopped by the day
test('the per-day limit is a separate counter', async () => {
  const { url, clock } = await makeApp({ limit: { perMinute: 100, perDay: 3 } })
  const cookie = await signIn(url)
  const junk = { design: { parts: [{ id: 'x', kind: 'not a kind' }], arrows: [] } }
  for (let i = 0; i < 3; i += 1) assert.equal((await post(url, cookie, junk)).status, 200)
  assert.equal((await post(url, cookie, junk)).status, 429)
  clock.t += 61 * 1000
  assert.equal((await post(url, cookie, junk)).status, 429, 'a minute later the day still holds')
  clock.t += 24 * 60 * 60 * 1000
  assert.equal((await post(url, cookie, junk)).status, 200)
})

// Intent: the defaults are the owner's numbers (21 section 11): 10 a minute, 100 a day
test('the default limits are 10 a minute and 100 a day', () => {
  const { limits } = require('../judge2/hld/submit')
  assert.equal(limits.PER_MINUTE, 10)
  assert.equal(limits.PER_DAY, 100)
})

// a judge that waits until the test lets it go, so a Submit can be held "running"
const gatedJudge = () => {
  const waiting = []
  const judge = (args) => new Promise((resolve, reject) => waiting.push(() => judgeHld(args).then(resolve, reject)))
  return { judge, waiting, release: () => waiting.shift()() }
}
const until = async (fn) => {
  for (let i = 0; i < 200 && !fn(); i += 1) await new Promise((r) => setTimeout(r, 5))
  assert.ok(fn(), 'timed out')
}

// Intent: 21 section 11, "one at a time": while a reader's Submit is running, their second is refused (and costs no quota); once it ends they can go again
test('a reader has one Submit at a time', async () => {
  const gate = gatedJudge()
  const { url } = await makeApp({ judge: gate.judge, limit: { perMinute: 2, perDay: 100 } })
  const cookie = await signIn(url)
  const first = post(url, cookie, { design: design('correct', 'cdn-sql-cache') })
  await until(() => gate.waiting.length === 1)
  const second = await post(url, cookie, { design: design('correct', 'cdn-sql-cache') })
  assert.equal(second.status, 429)
  assert.deepEqual(await second.json(), { error: 'submission_pending' })
  assert.ok(second.headers.get('retry-after'))
  gate.release()
  assert.equal((await first).status, 200)
  // the refused press used no quota: two more are allowed under a limit of 2 in all
  const third = post(url, cookie, { design: design('wrong', 'single-zone') })
  await until(() => gate.waiting.length === 1)
  gate.release()
  assert.equal((await third).status, 200)
  assert.equal(await HldSubmission.countDocuments(), 2)
})

// Intent: other readers are queued behind the running one, not refused, and run one after another
test('different readers are served in turn', async () => {
  const gate = gatedJudge()
  const { url, hldSubmit } = await makeApp({ judge: gate.judge })
  const cookies = [await signIn(url, 'good-a'), await signIn(url, 'good-b'), await signIn(url, 'good-c')]
  const calls = cookies.map((c) => post(url, c, { design: design('wrong', 'single-zone') }))
  await until(() => gate.waiting.length === 1)
  // the other two requests reach the line on their own schedule; wait for them instead of racing them (on a slow CI runner they had not arrived yet)
  await until(() => hldSubmit.queue.waiting() === 2)
  assert.equal(hldSubmit.queue.waiting(), 2, 'the other two wait')
  // one judge call at a time: the next one starts only after the previous finished
  for (let i = 0; i < 3; i += 1) {
    await until(() => gate.waiting.length === 1)
    assert.equal(gate.waiting.length, 1)
    gate.release()
  }
  for (const r of await Promise.all(calls)) assert.equal(r.status, 200)
  assert.equal(await HldSubmission.countDocuments(), 3)
})

// Intent: a full line is "judge busy" (503 with a Retry-After), not a hang
test('a full line answers judge_busy', async () => {
  const gate = gatedJudge()
  const { url, hldSubmit } = await makeApp({ judge: gate.judge, maxWaiting: 1 })
  const hldSubmitWaiting = () => hldSubmit.queue.waiting()
  const cookies = [await signIn(url, 'good-a'), await signIn(url, 'good-b'), await signIn(url, 'good-c')]
  const d = { design: design('wrong', 'single-zone') }
  const a = post(url, cookies[0], d)
  await until(() => gate.waiting.length === 1)
  const b = post(url, cookies[1], d)
  // b is now waiting in the line (a is running); give its request time to reach the queue
  await until(() => hldSubmitWaiting() === 1)
  const c = await post(url, cookies[2], d)
  assert.equal(c.status, 503)
  assert.deepEqual(await c.json(), { error: 'judge_busy' })
  assert.ok(c.headers.get('retry-after'))
  gate.release()
  await until(() => gate.waiting.length === 1)
  gate.release()
  assert.equal((await a).status, 200)
  assert.equal((await b).status, 200)
})

// Intent: a judge that throws is a 500 with no detail, uses no quota, writes nothing, and frees the reader and the line for the next Submit
test('a judge failure is a plain 500, writes nothing and frees the reader', async () => {
  let fail = true
  const judge = async (args) => {
    if (fail) throw Object.assign(new Error('secret drawing detail'), { name: 'BoomError' })
    return judgeHld(args)
  }
  const { url } = await makeApp({ judge, limit: { perMinute: 1, perDay: 100 } })
  const cookie = await signIn(url)
  const logged = []
  const orig = console.error
  console.error = (...a) => logged.push(a.join(' '))
  let res
  try {
    res = await post(url, cookie, { design: design('wrong', 'single-zone') })
  } finally {
    console.error = orig
  }
  assert.equal(res.status, 500)
  assert.deepEqual(await res.json(), { error: 'judge_error' })
  assert.ok(logged.some((l) => l.includes('BoomError')))
  assert.ok(!logged.some((l) => l.includes('secret drawing detail')), 'the error message is never logged')
  assert.equal(await HldSubmission.countDocuments(), 0)
  fail = false
  assert.equal((await post(url, cookie, { design: design('wrong', 'single-zone') })).status, 200, 'the reader is free and no quota was used (limit 1)')
})

// Intent: the queue by itself: the reader is in the line until the job ends, a failing job does not stop the next, and the refusals are typed
test('the queue runs one job at a time, refuses by reader and by size, and survives a failing job', async () => {
  const q = createHldQueue({ maxWaiting: 1 })
  const order = []
  let open
  const held = new Promise((r) => { open = r })
  const first = q.enqueue('u1', async () => { order.push('1 start'); await held; order.push('1 end'); return 'one' })
  assert.throws(() => q.enqueue('u1', async () => 'again'), (e) => e instanceof QueueRefusal && e.code === 'pending')
  // one turn of the event loop: the first job leaves the waiting count when it starts, so the line has room for one more
  await new Promise((r) => setImmediate(r))
  const second = q.enqueue('u2', async () => { order.push('2'); throw new Error('boom') })
  assert.throws(() => q.enqueue('u3', async () => 'late'), (e) => e instanceof QueueRefusal && e.code === 'busy')
  assert.equal(q.has('u1'), true)
  open()
  assert.equal(await first, 'one')
  await assert.rejects(second, /boom/)
  assert.deepEqual(order, ['1 start', '1 end', '2'])
  assert.equal(q.has('u1'), false)
  assert.equal(await q.enqueue('u1', async () => 'ok'), 'ok', 'after a failed job the next one runs')
})

// ---- nothing hidden -------------------------------------------------------------------------------------------------------------------------

// Intent: 21 section 6 and 11: on Submit the reader sees that a hidden test failed and the busiest part, never its numbers, its text or its kind's settings
test('hidden details never appear in the response, the stored row or the read', async () => {
  const { url } = await makeApp()
  const cookie = await signIn(url)
  // fails the hidden "viral link" test (and only that, by its calibration witness)
  const res = await post(url, cookie, { design: design('wrong', 'no-cache-hot-partition') })
  assert.equal(res.status, 200)
  const text = await res.text()
  const body = JSON.parse(text)
  const hiddenTests = body.result.tests.filter((t) => t.shown === 'hidden')
  assert.ok(hiddenTests.length >= 1)
  assert.ok(hiddenTests.some((t) => t.status === 'fail'), 'a hidden test did fail')
  for (const t of hiddenTests) assert.equal(t.details, null, `${t.id} carries no details`)

  // nothing of the hidden files' text: their reasons, their loads, their hidden numbers
  const root = path.join(__dirname, '..', '..', 'content', 'problems2', SLUG, 'hld')
  const hiddenRows = parseYaml(fs.readFileSync(path.join(root, 'tests.hidden.yaml'), 'utf8'), 'hidden')
  const hld = parseYaml(fs.readFileSync(path.join(root, 'hld.yaml'), 'utf8'), 'hld')
  const secrets = [
    ...hiddenRows.flatMap((r) => [r.why, r.load && JSON.stringify(r.load), r.expect && JSON.stringify(r.expect)]),
    ...Object.values(hld.hidden).map((h) => h.why),
  ].filter(Boolean)
  assert.ok(secrets.length >= 3)
  const rowText = (await HldSubmission.findOne().lean()).result
  const readText = JSON.stringify(await (await latest(url, cookie)).json())
  for (const secret of secrets) for (const where of [text, rowText, readText]) assert.ok(!where.includes(secret), `leaked: ${secret.slice(0, 40)}`)

  // exact numbers are bands on Submit: no busy fraction, no measured time, no rate anywhere in the result
  for (const field of ['"busy"', '"p99Ms"', '"errorRate"', '"rate"', '"multiplier"', '"busiest"']) assert.ok(!text.includes(field), `${field} is withheld on Submit`)
  assert.ok(body.result.parts.every((p) => typeof p.band === 'string' && !('busy' in p)))
  assert.ok(body.result.tests.every((t) => t.stage === 'shape' || t.details === null), 'only shape findings keep details')
})

// Intent: the banding is a whitelist, so a field a future judge version adds to its result stays out of Submit until it is added to band.js on purpose
test('bandResult passes only the fields it names', () => {
  const result = {
    format: 1, judge: 'hld', problem: 'p', mode: 'submit', complete: true, testsVersion: 1, problemVersion: 1, verdict: 'design_accepted', verdictTitle: 'Design Accepted', stage: null,
    secretTopLevel: 'x',
    tests: [{ id: 'H-S-1', title: 't', layer: 'specific', shown: 'hidden', stage: 'chaos', status: 'fail', verdict: 'not_fault_tolerant', summary: 's', details: { text: 'n' }, extra: 1 }],
    designErrors: [{ rule: 'H-G01', title: 't', message: 'm', secret: 1 }],
    warnings: [{ code: 'c', part: null, message: 'm', secret: 1 }],
    parts: [{ id: 'a', kind: 'server', units: 2, busy: 0.4, band: 'under 70 %', limit: 'rps', over: false }],
    endpoints: [{ key: 'GET /x', p99Ms: 12, targetMs: 100, errorRate: 0, withinTarget: true, served: true }],
  }
  const text = JSON.stringify(bandResult(result))
  for (const leak of ['secret', 'extra', 'busy', 'p99Ms', 'errorRate', '"limit"', '"text":"n"']) assert.ok(!text.includes(leak), leak)
  assert.ok(text.includes('under 70 %'))
})

// ---- account deletion -----------------------------------------------------------------------------------------------------------------------

// Intent: the stored results and the record are the reader's data, so deleting the account removes them (and one reader's deletion leaves the other's)
test('deleting the account removes the HLD results and records', async () => {
  const { url } = await makeApp()
  const a = await signIn(url, 'good-a')
  const b = await signIn(url, 'good-b')
  await post(url, a, { design: design('correct', 'cdn-sql-cache') })
  await post(url, b, { design: design('correct', 'cdn-sql-cache') })
  assert.equal(await HldPassed.countDocuments(), 2)
  const res = await fetch(`${url}/v1/me`, { method: 'DELETE', headers: { Cookie: a, Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: 'delete my account' }) })
  assert.ok(res.status === 200 || res.status === 204, `status ${res.status}`)
  assert.equal(await HldSubmission.countDocuments(), 1)
  assert.equal(await HldPassed.countDocuments(), 1)
})

// Why (first-user test): past Submits were nowhere to be seen. The list is the reader's own, newest first, at most the 20 kept, with only what a row shows
test('the list gives a reader\'s own past Submits, newest first, with counts and failed titles only', async () => {
  const { url, clock } = await makeApp({ limit: { perMinute: 100 } })
  const cookie = await signIn(url)
  const listOf = async (who, slug = SLUG) => fetch(`${url}/v1/me/problems/${slug}/hld/submissions`, { headers: { ...(who && { Cookie: who }) } })
  assert.equal((await listOf(null)).status, 401)
  assert.deepEqual(await (await listOf(cookie)).json(), { submissions: [] })
  assert.equal((await post(url, cookie, { design: design('correct', 'cdn-sql-cache') })).status, 200)
  clock.t += 60000
  const failing = await (await post(url, cookie, { design: { parts: [{ id: 'a', kind: 'client', caller: 'customer' }], arrows: [] } })).json()
  const { submissions } = await (await listOf(cookie)).json()
  assert.deepEqual(submissions.map((s) => s.passed), [false, true])
  assert.deepEqual(Object.keys(submissions[0]).sort(), ['createdAt', 'failed', 'id', 'ok', 'passed', 'ran', 'title', 'verdict'])
  assert.equal(submissions[0].id, failing.submission.id)
  assert.deepEqual(submissions[0].failed, failing.result.tests.filter((t) => t.status === 'fail').map((t) => t.title).slice(0, 10))
  assert.equal(submissions[1].ok, submissions[1].ran)
  // a row stored before the list existed has no brief and reads the same
  await HldSubmission.updateMany({}, { $unset: { brief: '' } })
  assert.deepEqual((await (await listOf(cookie)).json()).submissions, submissions)
  assert.deepEqual(await (await listOf(await signIn(url, 'good-other'))).json(), { submissions: [] })
})
