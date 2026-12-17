// tests: the problem workspace routes (GET, PUT .../canvas, PUT .../answer, DELETE under /v1/me/problems/:slug/workspace) with an in-memory MongoDB
const { test } = require('node:test')
const assert = require('node:assert')
const mongoose = require('mongoose')
const Progress = require('../models/Progress')
const Workspace = require('../models/Workspace')
const User = require('../models/User')
const { migrateOldWorkspaces } = require('../services/workspaceMigration')
const { ORIGIN, useDatabase, serveApp, signIn, call } = require('./helpers')

const servers = useDatabase()
const serve = (options) => serveApp(servers, options)

// a real problem slug, so the 404 tests are the only ones that use an unknown one
const SLUG = 'restaurant-search'
const route = (slug = SLUG, half = '') => `/problems/${slug}/workspace${half}`
const saveCanvas = (url, cookie, body, slug) => call(url, 'PUT', route(slug, '/canvas'), { cookie, body })
const saveAnswer = (url, cookie, body, slug) => call(url, 'PUT', route(slug, '/answer'), { cookie, body })
const get = (url, cookie, slug) => call(url, 'GET', route(slug), { cookie })
const progressOf = (slug = SLUG) => Progress.findOne({ kind: 'problem', slug }).lean()
const rowOf = () => Workspace.findOne({}).lean()

// a small valid canvas using real component ids, so the tests exercise the real validator and the real components file
const canvas = (extra = {}) => ({
  v: 1,
  nodes: [{ id: 'c1', component: 'client', pos: [0, 0, 0] }, { id: 'db', component: 'sql-database', pos: [4, 0, -2], label: 'Orders', parent: 'g1' }],
  groups: [{ id: 'g1', kind: 'region', label: 'Mumbai', pos: [0, 0, 0], size: [20, 12] }],
  edges: [{ from: 'c1', to: 'db', label: 'reads' }],
  ...extra,
})

// Intent: a signed-out request must never see or change anyone's work
test('workspace routes are 401 when signed out', async () => {
  const url = await serve()
  assert.strictEqual((await get(url)).status, 401)
  assert.strictEqual((await call(url, 'PUT', route(SLUG, '/canvas'), { body: { canvas: canvas(), version: 0 } })).status, 401)
  assert.strictEqual((await call(url, 'PUT', route(SLUG, '/answer'), { body: { answer: '', version: 0 } })).status, 401)
  assert.strictEqual((await call(url, 'DELETE', route())).status, 401)
})

// Intent: a cross-site page holding the reader's cookie must not be able to overwrite their work
test('PUT and DELETE with a wrong or missing Origin are 403 and change nothing', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  for (const origin of ['http://evil.example', null]) {
    for (const [half, body] of [['/canvas', { canvas: canvas(), version: 0 }], ['/answer', { answer: 'x', version: 0 }]]) {
      const put = await call(url, 'PUT', route(SLUG, half), { cookie, origin, body })
      assert.strictEqual(put.status, 403)
      assert.deepStrictEqual(await put.json(), { error: 'bad_origin' })
    }
    assert.strictEqual((await call(url, 'DELETE', route(), { cookie, origin })).status, 403)
  }
  assert.strictEqual(await Workspace.countDocuments({}), 0)
})

// Intent: slugs that are not problems must not create rows; GET and both PUTs refuse them (DELETE is covered by its own test)
test('an unknown problem slug is 404 on GET and on both PUTs', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  for (const res of [
    await get(url, cookie, 'ghost'),
    await saveCanvas(url, cookie, { canvas: canvas(), version: 0 }, 'ghost'),
    await saveAnswer(url, cookie, { answer: '', version: 0 }, 'ghost'),
  ]) {
    assert.strictEqual(res.status, 404)
    assert.deepStrictEqual(await res.json(), { error: 'Problem not found' })
  }
  assert.strictEqual(await Workspace.countDocuments({}), 0)
})

// Intent: the old combined save is gone, so a stale client gets a plain 404 instead of a half-working route
test('the old PUT .../workspace route no longer exists', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const res = await call(url, 'PUT', route(), { cookie, body: { answer: '', design: null, version: 0 } })
  assert.strictEqual(res.status, 404)
})

// Intent: "nothing saved yet" is the normal state of a new problem, so it is a 200 with null, not an error
test('GET returns null before anything is saved', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const res = await get(url, cookie)
  assert.strictEqual(res.status, 200)
  assert.deepStrictEqual(await res.json(), { workspace: null })
})

// Intent: the first canvas save creates the row, and GET shows the canvas beside an untouched answer, with exactly the fields the page needs
test('first canvas save (version 0) creates the row, returns version 1, and GET shows all three halves', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const res = await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })
  assert.strictEqual(res.status, 200)
  const saved = await res.json()
  assert.deepStrictEqual(Object.keys(saved), ['canvas'])
  assert.deepStrictEqual(Object.keys(saved.canvas), ['doc', 'version', 'updatedAt'])
  assert.strictEqual(saved.canvas.version, 1)
  assert.deepStrictEqual(saved.canvas.doc, canvas())
  assert.ok(!Number.isNaN(Date.parse(saved.canvas.updatedAt)))

  const { workspace } = await (await get(url, cookie)).json()
  assert.deepStrictEqual(Object.keys(workspace), ['answer', 'canvas', 'files'])
  assert.deepStrictEqual(workspace.canvas, saved.canvas)
  // the files half is untouched too: no document, version 0, never saved
  assert.deepStrictEqual(workspace.files, { doc: null, version: 0, updatedAt: null })
  // an untouched answer is "" at version 0 and was never saved
  assert.deepStrictEqual(workspace.answer, { text: '', version: 0, updatedAt: null })
  assert.strictEqual(await Workspace.countDocuments({}), 1)
})

// Intent: the first answer save creates the row too, and GET shows a canvas that was never drawn as doc null
test('first answer save (version 0) creates the row, and the canvas half reads as null at version 0', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const res = await saveAnswer(url, cookie, { answer: '# My design', version: 0 })
  assert.strictEqual(res.status, 200)
  const saved = await res.json()
  assert.deepStrictEqual(Object.keys(saved), ['answer'])
  assert.deepStrictEqual(Object.keys(saved.answer), ['text', 'version', 'updatedAt'])
  assert.strictEqual(saved.answer.text, '# My design')
  assert.strictEqual(saved.answer.version, 1)
  const { workspace } = await (await get(url, cookie)).json()
  assert.deepStrictEqual(workspace.answer, saved.answer)
  assert.deepStrictEqual(workspace.canvas, { doc: null, version: 0, updatedAt: null })
})

// Intent: API-DESIGN 3.3: the save that creates the row counts as an attempt, whichever half it is
test('the first save of either half marks the problem attempted', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.strictEqual(await progressOf(), null)
  await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })
  assert.strictEqual((await progressOf()).status, 'attempted')
  await call(url, 'DELETE', route(), { cookie })
  await call(url, 'DELETE', '/progress/problems/restaurant-search', { cookie })
  assert.strictEqual(await progressOf(), null)
  await saveAnswer(url, cookie, { answer: 'x', version: 0 })
  assert.strictEqual((await progressOf()).status, 'attempted')
})

// Intent: the bug this design avoids: the other half's version is still 0, which must be a first save of that half, not a 409, and not a second "attempted"
test('the other half\'s first save after the row exists works (no 409) and does not re-mark the problem', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.strictEqual((await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })).status, 200)
  const first = await progressOf()
  // the reader unticks the problem; a save that is not the row's creation must not put the tick back
  await call(url, 'DELETE', '/progress/problems/restaurant-search', { cookie })

  const res = await saveAnswer(url, cookie, { answer: 'typed after drawing', version: 0 })
  assert.strictEqual(res.status, 200)
  assert.strictEqual((await res.json()).answer.version, 1)
  assert.strictEqual(await progressOf(), null)
  assert.ok(first)
  assert.strictEqual(await Workspace.countDocuments({}), 1)
  // and the same the other way round
  await call(url, 'DELETE', route(), { cookie })
  assert.strictEqual((await saveAnswer(url, cookie, { answer: 'first', version: 0 })).status, 200)
  assert.strictEqual((await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })).status, 200)
  const { workspace } = await (await get(url, cookie)).json()
  assert.strictEqual(workspace.answer.text, 'first')
  assert.deepStrictEqual(workspace.canvas.doc, canvas())
})

// Intent: the point of splitting the halves: saving one never bumps or conflicts with the other
test('versions are independent: an answer save does not bump the canvas, and a canvas save does not bump the answer', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })
  await saveAnswer(url, cookie, { answer: 'one', version: 0 })
  await saveAnswer(url, cookie, { answer: 'two', version: 1 })
  let row = await rowOf()
  assert.strictEqual(row.answer.version, 2)
  assert.strictEqual(row.canvas.version, 1)
  const res = await saveCanvas(url, cookie, { canvas: canvas({ nodes: [] , edges: [] }), version: 1 })
  assert.strictEqual(res.status, 200)
  assert.strictEqual((await res.json()).canvas.version, 2)
  row = await rowOf()
  assert.strictEqual(row.answer.version, 2)
  assert.strictEqual(row.answer.text, 'two')
})

// Intent: a stale tab must not overwrite newer work, and it must get the current copy of both halves to choose from
test('a stale version is 409 with the current workspace (both halves), and nothing is overwritten', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await saveAnswer(url, cookie, { answer: 'one', version: 0 })
  await saveAnswer(url, cookie, { answer: 'two', version: 1 })
  await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })
  for (const res of [
    await saveAnswer(url, cookie, { answer: 'stale tab', version: 1 }),
    await saveCanvas(url, cookie, { canvas: canvas({ nodes: [], edges: [] }), version: 5 }),
  ]) {
    assert.strictEqual(res.status, 409)
    const body = await res.json()
    assert.strictEqual(body.error, 'version_conflict')
    assert.strictEqual(body.workspace.answer.text, 'two')
    assert.strictEqual(body.workspace.answer.version, 2)
    // the canvas comes back as an object, in the same shape as GET
    assert.deepStrictEqual(body.workspace.canvas.doc, canvas())
    assert.strictEqual(body.workspace.canvas.version, 1)
  }
  const row = await rowOf()
  assert.strictEqual(row.answer.text, 'two')
  assert.strictEqual(row.canvas.version, 1)
})

// Intent: a first save of a half that was already saved means another tab got there first
test('a second first save (version 0) of the same half is 409 with the current copy', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await saveAnswer(url, cookie, { answer: 'first', version: 0 })
  const res = await saveAnswer(url, cookie, { answer: 'second tab', version: 0 })
  assert.strictEqual(res.status, 409)
  assert.strictEqual((await res.json()).workspace.answer.text, 'first')
  await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })
  const again = await saveCanvas(url, cookie, { canvas: canvas({ nodes: [], edges: [] }), version: 0 })
  assert.strictEqual(again.status, 409)
  assert.deepStrictEqual((await again.json()).workspace.canvas.doc, canvas())
})

// Intent: the workspace was deleted in another tab, so there is no copy to offer: workspace is null
test('updating a workspace that was deleted meanwhile is 409 with workspace null, for both halves', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await saveAnswer(url, cookie, { answer: 'one', version: 0 })
  await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })
  await call(url, 'DELETE', route(), { cookie })
  for (const res of [await saveAnswer(url, cookie, { answer: 'late', version: 1 }), await saveCanvas(url, cookie, { canvas: canvas(), version: 1 })]) {
    assert.strictEqual(res.status, 409)
    assert.deepStrictEqual(await res.json(), { error: 'version_conflict', workspace: null })
  }
  assert.strictEqual(await Workspace.countDocuments({}), 0)
})

// Intent: the race the upsert and the unique index exist for: two tabs both send a first save at the same moment
test('two simultaneous first saves of the same half give one 200 and one 409, and one row', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  for (const save of [
    () => saveAnswer(url, cookie, { answer: 'tab', version: 0 }),
    () => saveCanvas(url, cookie, { canvas: canvas(), version: 0 }),
  ]) {
    await Workspace.deleteMany({})
    const results = await Promise.all([save(), save()])
    assert.deepStrictEqual(results.map((r) => r.status).sort(), [200, 409])
    assert.strictEqual(await Workspace.countDocuments({}), 1)
  }
})

// Intent: a fresh problem where the answer and the canvas are first saved together must not give either one a spurious 409
test('a first answer save and a first canvas save at the same moment both succeed, and the problem is marked attempted once', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  // repeated so the insert race is hit often enough to matter; each round starts from a fresh problem
  for (let round = 0; round < 5; round++) {
    await Promise.all([Workspace.deleteMany({}), Progress.deleteMany({})])
    const results = await Promise.all([saveAnswer(url, cookie, { answer: 'a', version: 0 }), saveCanvas(url, cookie, { canvas: canvas(), version: 0 })])
    assert.deepStrictEqual(results.map((r) => r.status), [200, 200])
    const row = await rowOf()
    assert.strictEqual(row.answer.version, 1)
    assert.strictEqual(row.canvas.version, 1)
    assert.strictEqual(row.answer.text, 'a')
    assert.deepStrictEqual(JSON.parse(row.canvas.doc), canvas())
    assert.strictEqual(await Workspace.countDocuments({}), 1)
    assert.strictEqual(await Progress.countDocuments({ kind: 'problem', slug: SLUG, status: 'attempted' }), 1)
  }
})

// Intent: the race above made deterministic: the other half's insert lands just before ours and ours hits 11000; the retry must save without marking the problem
test('a first save that loses the insert race to the other half retries without upsert, saves, and does not mark attempted', async (t) => {
  const url = await serve()
  const cookie = await signIn(url)
  const me = await User.findOne({})
  const original = Workspace.findOneAndUpdate
  let calls = 0
  t.mock.method(Workspace, 'findOneAndUpdate', function (...args) {
    calls += 1
    if (calls > 1) return original.apply(this, args)
    // the first attempt: the canvas save creates the row (without ticking the problem), then our upsert reports the duplicate key
    return {
      lean: async () => {
        await Workspace.create({ userId: me._id, problem: SLUG, canvas: { doc: JSON.stringify(canvas()), version: 1, updatedAt: new Date() }, updatedAt: new Date() })
        throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 })
      },
    }
  })
  const res = await saveAnswer(url, cookie, { answer: 'raced', version: 0 })
  assert.strictEqual(res.status, 200)
  assert.strictEqual((await res.json()).answer.version, 1)
  assert.strictEqual(calls, 2)
  const row = await rowOf()
  assert.strictEqual(row.answer.text, 'raced')
  assert.strictEqual(row.canvas.version, 1)
  // the row was created by the other save, so this one must not have ticked the problem
  assert.strictEqual(await progressOf(), null)
})

// Intent: one row per person: someone else's work on the same problem is invisible and unaffected
test('workspaces are per user', async () => {
  const url = await serve()
  const a = await signIn(url, 'good')
  const b = await signIn(url, 'good-2')
  await saveAnswer(url, a, { answer: 'mine', version: 0 })
  assert.deepStrictEqual(await (await get(url, b)).json(), { workspace: null })
  assert.strictEqual((await saveAnswer(url, b, { answer: 'theirs', version: 0 })).status, 200)
  assert.strictEqual((await (await get(url, a)).json()).workspace.answer.text, 'mine')
})

// Intent: the stored text is canonical (fixed key order, view rounded, absent optionals left out), so the same drawing is always the same bytes
test('the canvas is stored canonical: key order, rounded view, optional fields omitted', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  // keys deliberately in the wrong order, and a view that needs rounding
  const messy = {
    view: { pitch: 32.456, yaw: -10.004, dist: 30.999, target: [1.234, 0, -5.5] },
    edges: [{ label: 'reads', to: 'db', from: 'c1' }, { to: 'c1', from: 'db' }],
    groups: [{ size: [20, 12], pos: [0, 0, 0], label: 'Mumbai', kind: 'region', id: 'g1' }],
    nodes: [{ parent: 'g1', label: 'Orders', pos: [4, 0, -2], component: 'sql-database', id: 'db' }, { pos: [0, 0, 0], component: 'client', id: 'c1' }],
    v: 1,
  }
  const res = await saveCanvas(url, cookie, { canvas: messy, version: 0 })
  assert.strictEqual(res.status, 200)
  const expected = '{"v":1,"nodes":[{"id":"db","component":"sql-database","pos":[4,0,-2],"label":"Orders","parent":"g1"},{"id":"c1","component":"client","pos":[0,0,0]}],'
    + '"groups":[{"id":"g1","kind":"region","label":"Mumbai","pos":[0,0,0],"size":[20,12]}],'
    + '"edges":[{"from":"c1","to":"db","label":"reads"},{"from":"db","to":"c1"}],'
    + '"view":{"target":[1.23,0,-5.5],"dist":31,"yaw":-10,"pitch":32.46}}'
  assert.strictEqual((await rowOf()).canvas.doc, expected)
  // the response is the canonical object too
  assert.strictEqual(JSON.stringify((await res.json()).canvas.doc), expected)
})

// Intent: reads must never parse the canvas: the stored text goes out byte for byte (this text is deliberately not what JSON.stringify would write)
test('GET sends the stored canvas text unchanged', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const me = await User.findOne({})
  const text = '{"v":1,  "nodes":[ ],"groups":[],"edges":[]}'
  await Workspace.create({ userId: me._id, problem: SLUG, canvas: { doc: text, version: 3, updatedAt: new Date() }, updatedAt: new Date() })
  const raw = await (await get(url, cookie)).text()
  assert.ok(raw.includes(`"doc":${text},"version":3`), raw)
  assert.strictEqual(JSON.parse(raw).workspace.canvas.version, 3)
})

// Intent: a rejected save did not change the work, so it must not tick the problem and must not store anything
test('invalid answer bodies are 400 and name the field', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const ok = { answer: 'x', version: 0 }
  const cases = {
    answer: [{ ...ok, answer: 5 }, { ...ok, answer: undefined }, { ...ok, answer: null }, { ...ok, answer: 'a'.repeat(50001) }],
    version: [{ ...ok, version: -1 }, { ...ok, version: 1.5 }, { ...ok, version: '0' }, { ...ok, version: undefined }],
  }
  for (const [field, bodies] of Object.entries(cases)) {
    for (const body of bodies) {
      const res = await saveAnswer(url, cookie, body)
      assert.strictEqual(res.status, 400, `${field}: ${JSON.stringify(body).slice(0, 60)}`)
      assert.match((await res.json()).error, new RegExp(`^${field} `))
    }
  }
  assert.strictEqual(await Workspace.countDocuments({}), 0)
  assert.strictEqual(await progressOf(), null)
})

// Intent: the canvas route reports the validator's path-first message, and the version rule is the same as the answer's
test('invalid canvas bodies are 400 with a path-first message, and nothing is stored', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const nullRes = await saveCanvas(url, cookie, { canvas: null, version: 0 })
  assert.strictEqual(nullRes.status, 400)
  // clearing is DELETE, and the message says so
  assert.match((await nullRes.json()).error, /^canvas must be an object, not null .*DELETE/)
  const bad = await saveCanvas(url, cookie, { canvas: canvas({ nodes: [{ id: 'a', component: 'client', pos: [0, 0] }] }), version: 0 })
  assert.strictEqual(bad.status, 400)
  assert.match((await bad.json()).error, /^canvas\.nodes\[0\]\.pos must be 3 whole numbers/)
  assert.strictEqual((await saveCanvas(url, cookie, { canvas: canvas({ nodes: [{ id: 'a', component: 'no-such-thing', pos: [0, 0, 0] }] }), version: 0 })).status, 400)
  const missing = await saveCanvas(url, cookie, { version: 0 })
  assert.strictEqual(missing.status, 400)
  assert.match((await missing.json()).error, /^canvas /)
  for (const version of [-1, 1.5, '0', undefined]) {
    const res = await saveCanvas(url, cookie, { canvas: canvas(), version })
    assert.strictEqual(res.status, 400)
    assert.match((await res.json()).error, /^version /)
  }
  assert.strictEqual(await Workspace.countDocuments({}), 0)
  assert.strictEqual(await progressOf(), null)
})

// Intent: the answer limit is inclusive, and a long non-Latin answer (3 bytes a character, over the 100 KB default body limit) must still save
test('an answer of 50,000 characters and a 40,000-character Devanagari answer are accepted', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.strictEqual((await saveAnswer(url, cookie, { answer: 'a'.repeat(50000), version: 0 })).status, 200)
  const answer = 'मराठी'.repeat(8000)
  assert.strictEqual(answer.length, 40000)
  const body = JSON.stringify({ answer, version: 1 })
  assert.ok(Buffer.byteLength(body) > 100 * 1024, 'the case must exceed the default 100 KB body limit')
  const res = await call(url, 'PUT', route(SLUG, '/answer'), { cookie, raw: body })
  assert.strictEqual(res.status, 200)
  assert.strictEqual((await (await get(url, cookie)).json()).workspace.answer.text, answer)
})

// Intent: each route's own parser limit protects memory: the canvas route stops just over 63 KB + 1 KB slack (64 KiB, keepalive's cap), the answer route far above that
test('a body over the route limit is 413 on each save route', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  // 63 KB + 1 KB slack is 65,536 bytes; this is over it
  const bigCanvas = await call(url, 'PUT', route(SLUG, '/canvas'), { cookie, raw: JSON.stringify({ canvas: { v: 1, pad: 'x'.repeat(67000) }, version: 0 }) })
  assert.strictEqual(bigCanvas.status, 413)
  // worst case 6 bytes a character plus 1 KB is 301,024 bytes; 600 KB is over it
  const bigAnswer = await call(url, 'PUT', route(SLUG, '/answer'), { cookie, raw: JSON.stringify({ answer: 'a'.repeat(600 * 1024), version: 0 }) })
  assert.strictEqual(bigAnswer.status, 413)
  assert.strictEqual(await Workspace.countDocuments({}), 0)
})

// Intent: the bigger allowance is only for the two save routes: every other write keeps the 100 KB default
test('other routes keep the default body limit', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const res = await call(url, 'PUT', '/progress/problems/restaurant-search', { cookie, raw: JSON.stringify({ status: 'solved', pad: 'p'.repeat(150000) }) })
  assert.strictEqual(res.status, 413)
})

// Intent: Express routing ignores case, so a mixed-case path reaches the answer route and must get its bigger body limit too, not the 100 KB default
test('a mixed-case answer path still accepts a 120 KB answer', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const res = await fetch(`${url}/V1/ME/problems/restaurant-search/WorkSpace/Answer`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: ORIGIN },
    // 50,000 escaped characters is a body of about 300 KB, over the default limit
    body: JSON.stringify({ answer: 'é'.repeat(50000).replace(/./g, (c) => c), version: 0 }),
  })
  assert.strictEqual(res.status, 200)
})

// Intent: malformed JSON is the client's mistake: a 400 from the parser, never a crash or a 500
test('malformed JSON is 400 on both save routes', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.strictEqual((await call(url, 'PUT', route(SLUG, '/canvas'), { cookie, raw: '{ nope' })).status, 400)
  assert.strictEqual((await call(url, 'PUT', route(SLUG, '/answer'), { cookie, raw: '{ nope' })).status, 400)
})

// Intent: "start over" must really clear both halves, and be safe to repeat
test('DELETE removes both halves, then GET is null; repeating is still 204', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await saveAnswer(url, cookie, { answer: 'x', version: 0 })
  await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })
  assert.strictEqual((await call(url, 'DELETE', route(), { cookie })).status, 204)
  assert.deepStrictEqual(await (await get(url, cookie)).json(), { workspace: null })
  assert.strictEqual((await call(url, 'DELETE', route(), { cookie })).status, 204)
})

// Intent: the reader's tick is their own record: starting over clears the work, not the fact they tried
test('DELETE leaves the progress row as it is', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })
  await call(url, 'DELETE', route(), { cookie })
  assert.strictEqual((await progressOf()).status, 'attempted')
})

// Intent: after "start over" the next save creates a row again, so it counts as a first attempt again (API-DESIGN 3.3)
test('after DELETE, the next first save marks the problem attempted again', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })
  await call(url, 'DELETE', '/progress/problems/restaurant-search', { cookie })
  await call(url, 'DELETE', route(), { cookie })
  assert.strictEqual(await progressOf(), null)
  assert.strictEqual((await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })).status, 200)
  assert.strictEqual((await progressOf()).status, 'attempted')
})

// Intent: later saves leave the tick alone, so "when I started" does not drift and an unticked problem stays unticked
test('later saves do not touch the progress row', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })
  const first = await progressOf()
  await saveCanvas(url, cookie, { canvas: canvas({ nodes: [], edges: [] }), version: 1 })
  await saveAnswer(url, cookie, { answer: 'x', version: 0 })
  const second = await progressOf()
  assert.strictEqual(await Progress.countDocuments({}), 1)
  assert.strictEqual(second.at.getTime(), first.at.getTime())
  assert.strictEqual((await call(url, 'DELETE', '/progress/problems/restaurant-search', { cookie })).status, 204)
  assert.strictEqual((await saveAnswer(url, cookie, { answer: 'xy', version: 1 })).status, 200)
  assert.strictEqual(await progressOf(), null)
})

// Intent: "solved" is the reader's word and must never go back to attempted, whether they keep editing or start over and save a first time again
test('saving after solved keeps solved', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })
  assert.strictEqual((await call(url, 'PUT', '/progress/problems/restaurant-search', { cookie, body: { status: 'solved' } })).status, 200)
  assert.strictEqual((await saveAnswer(url, cookie, { answer: 'xy', version: 0 })).status, 200)
  assert.strictEqual((await progressOf()).status, 'solved')
  // "start over" then a new first save runs the attempted upsert again; it must not downgrade
  await call(url, 'DELETE', route(), { cookie })
  assert.strictEqual((await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })).status, 200)
  assert.strictEqual((await progressOf()).status, 'solved')
})

// Intent: a rejected save did not change the work, so it must not tick the problem
test('a 409 or a 400 does not mark the problem attempted', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.strictEqual((await saveAnswer(url, cookie, { answer: 5, version: 0 })).status, 400)
  assert.strictEqual((await saveAnswer(url, cookie, { answer: 'x', version: 3 })).status, 409)
  assert.strictEqual((await saveCanvas(url, cookie, { canvas: canvas(), version: 3 })).status, 409)
  assert.strictEqual(await progressOf(), null)
  assert.strictEqual(await Workspace.countDocuments({}), 0)
})

// Intent: a reader must be able to delete saved work for a problem that was later removed from the content
test('DELETE works for a slug that is no longer a problem, and a malformed slug is 404', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const me = await mongoose.model('User').findOne({})
  await Workspace.create({ userId: me._id, problem: 'removed-problem', updatedAt: new Date() })
  assert.strictEqual((await call(url, 'DELETE', route('removed-problem'), { cookie })).status, 204)
  assert.strictEqual(await Workspace.countDocuments({ problem: 'removed-problem' }), 0)
  // GET and PUT still refuse it, so nothing new can be saved for it
  assert.strictEqual((await get(url, cookie, 'removed-problem')).status, 404)
  const bad = await call(url, 'DELETE', route('bad_slug'), { cookie })
  assert.strictEqual(bad.status, 404)
})

// Intent: the tick is secondary: if it fails after the work is stored, the save must still answer 200, or a retry would 409 on its own save
test('a first save still answers 200 when marking the problem attempted fails', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const original = Progress.updateOne
  const origError = console.error
  let calls = 0
  Progress.updateOne = function (...args) {
    calls += 1
    return calls === 1 ? Promise.reject(Object.assign(new Error('boom'), { name: 'MongoServerError' })) : original.apply(this, args)
  }
  const logged = []
  console.error = (...args) => logged.push(args.join(' '))
  try {
    const res = await saveAnswer(url, cookie, { answer: 'kept', version: 0 })
    assert.strictEqual(res.status, 200)
    assert.strictEqual((await res.json()).answer.version, 1)
  } finally {
    Progress.updateOne = original
    console.error = origError
  }
  assert.strictEqual(calls, 1)
  assert.strictEqual((await rowOf()).answer.text, 'kept')
  // only the error's name is logged, never its message or any user data
  assert.deepStrictEqual(logged, ['Marking a problem attempted failed: MongoServerError'])
})

// Intent: a user deleted between a save's write and its existence check must leave no row behind (the race the check closes), and the client is told it is signed out
test('a first save for a user deleted mid-request removes its own rows and answers 401', async (t) => {
  const url = await serve()
  const cookie = await signIn(url)
  const original = User.exists
  // the deletion lands exactly between the writes and the check: the user (and, as account deletion would, nothing else yet) is gone
  t.mock.method(User, 'exists', async function (...args) {
    await User.deleteMany({})
    return original.apply(this, args)
  })
  const first = await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })
  assert.strictEqual(first.status, 401)
  assert.deepStrictEqual(await first.json(), { error: 'Signed out' })
  assert.strictEqual(await Workspace.countDocuments({}), 0)
  assert.strictEqual(await Progress.countDocuments({}), 0)
})

// Intent: the same guard covers the update path (version above 0), which is a different write
test('an update for a user deleted mid-request removes the row and answers 401', async (t) => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.strictEqual((await saveAnswer(url, cookie, { answer: 'x', version: 0 })).status, 200)
  const original = User.exists
  t.mock.method(User, 'exists', async function (...args) {
    await User.deleteMany({})
    return original.apply(this, args)
  })
  const res = await saveAnswer(url, cookie, { answer: 'y', version: 1 })
  assert.strictEqual(res.status, 401)
  assert.strictEqual(await Workspace.countDocuments({}), 0)
})

// Intent: the check is one query per write and none on reads, so it cannot become per-request overhead on GET
test('a save checks the user once, and a GET not at all', async (t) => {
  const url = await serve()
  const cookie = await signIn(url)
  const exists = t.mock.method(User, 'exists')
  await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })
  assert.strictEqual(exists.mock.callCount(), 1)
  await get(url, cookie)
  assert.strictEqual(exists.mock.callCount(), 1)
})

// Intent: the write succeeded, so a failed post-write check must answer 200 (not 500, which would make a first-save client retry into a 409 against its own content) and keep the row
test('a save answers 200 and keeps its row when the post-write user check throws', async (t) => {
  const url = await serve()
  const cookie = await signIn(url)
  t.mock.method(User, 'exists', () => Promise.reject(Object.assign(new Error('db down'), { name: 'MongoNetworkError' })))
  const origError = console.error
  const logged = []
  console.error = (...args) => logged.push(args.join(' '))
  try {
    const res = await saveAnswer(url, cookie, { answer: 'kept', version: 0 })
    assert.strictEqual(res.status, 200)
    assert.strictEqual((await res.json()).answer.version, 1)
  } finally {
    console.error = origError
  }
  assert.strictEqual((await rowOf()).answer.text, 'kept')
  // only the error's name is logged
  assert.ok(logged.some((l) => l.includes('MongoNetworkError') && !l.includes('db down')))
})

// the row as the old combined PUT wrote it, inserted with the native collection so Mongoose's new schema cannot reshape it
const insertOldRow = async (userId, problem = SLUG) => {
  const at = new Date('2026-12-10T10:00:00Z')
  await Workspace.collection.insertOne({ userId, problem, answer: 'old answer', design: '{"nodes":[{"id":"a"}]}', version: 4, updatedAt: at })
  return at
}

// Intent: a row written before the split must not 500 while it waits for the migration: a missing half reads as untouched
test('an old-shape row reads as an untouched half instead of failing', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const me = await User.findOne({})
  await insertOldRow(me._id)
  const res = await get(url, cookie)
  assert.strictEqual(res.status, 200)
  const { workspace } = await res.json()
  assert.deepStrictEqual(workspace.canvas, { doc: null, version: 0, updatedAt: null })
  assert.strictEqual(workspace.answer.version, 0)
})

// Intent: the startup migration turns old rows into the two-half shape in one batched write, keeping the answer and its version and dropping the old design
test('the migration converts old rows: answer kept, canvas empty, design and version removed, and saves work at the right versions', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const me = await User.findOne({})
  const at = await insertOldRow(me._id)
  // a second old row and a new-shape row, so the count proves it is one write over exactly the old ones
  await insertOldRow(me._id, 'order-status-updates')
  await Workspace.create({ userId: me._id, problem: 'some-new-row', updatedAt: new Date() })

  assert.strictEqual(await migrateOldWorkspaces(), 2)
  const row = await Workspace.collection.findOne({ problem: SLUG })
  assert.deepStrictEqual(row.answer, { text: 'old answer', version: 4, updatedAt: at })
  assert.deepStrictEqual(row.canvas, { doc: null, version: 0, updatedAt: null })
  assert.strictEqual(row.updatedAt.getTime(), at.getTime())
  assert.ok(!('design' in row) && !('version' in row))

  const { workspace } = await (await get(url, cookie)).json()
  assert.strictEqual(workspace.answer.text, 'old answer')
  assert.strictEqual(workspace.answer.version, 4)
  assert.deepStrictEqual(workspace.canvas, { doc: null, version: 0, updatedAt: null })
  // the first canvas save (version 0) and an answer save at the old version both succeed on the migrated row
  assert.strictEqual((await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })).status, 200)
  const answer = await saveAnswer(url, cookie, { answer: 'edited', version: 4 })
  assert.strictEqual(answer.status, 200)
  assert.strictEqual((await answer.json()).answer.version, 5)
})

// Intent: the migration runs at every start, so a second run (or a second server starting at once) must change nothing
test('the migration is idempotent', async () => {
  const me = await mongoose.model('User').create({ googleSub: 'g-mig', email: 'mig@example.com', name: 'mig' })
  await insertOldRow(me._id)
  assert.strictEqual(await migrateOldWorkspaces(), 1)
  const first = await Workspace.collection.findOne({})
  assert.strictEqual(await migrateOldWorkspaces(), 0)
  assert.deepStrictEqual(await Workspace.collection.findOne({}), first)
})
