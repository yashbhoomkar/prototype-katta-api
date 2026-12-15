// tests: the problem workspace routes (GET/PUT/DELETE /v1/me/problems/:slug/workspace) with an in-memory MongoDB
const { test } = require('node:test')
const assert = require('node:assert')
const mongoose = require('mongoose')
const Progress = require('../models/Progress')
const Workspace = require('../models/Workspace')
const User = require('../models/User')
const { ORIGIN, useDatabase, serveApp, signIn, call } = require('./helpers')

const servers = useDatabase()
const serve = (options) => serveApp(servers, options)

// a real problem slug, so the 404 tests are the only ones that use an unknown one
const SLUG = 'restaurant-search'
const route = (slug = SLUG) => `/problems/${slug}/workspace`
const save = (url, cookie, body, slug) => call(url, 'PUT', route(slug), { cookie, body })
const get = (url, cookie, slug) => call(url, 'GET', route(slug), { cookie })
const progressOf = (slug = SLUG) => Progress.findOne({ kind: 'problem', slug }).lean()

// Intent: a signed-out request must never see or change anyone's work
test('workspace routes are 401 when signed out', async () => {
  const url = await serve()
  assert.strictEqual((await get(url)).status, 401)
  assert.strictEqual((await call(url, 'PUT', route(), { body: { answer: '', design: null, version: 0 } })).status, 401)
  assert.strictEqual((await call(url, 'DELETE', route())).status, 401)
})

// Intent: a cross-site page holding the reader's cookie must not be able to overwrite their work
test('PUT and DELETE with a wrong or missing Origin are 403 and change nothing', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  for (const origin of ['http://evil.example', null]) {
    const put = await call(url, 'PUT', route(), { cookie, origin, body: { answer: 'x', design: null, version: 0 } })
    assert.strictEqual(put.status, 403)
    assert.deepStrictEqual(await put.json(), { error: 'bad_origin' })
    assert.strictEqual((await call(url, 'DELETE', route(), { cookie, origin })).status, 403)
  }
  assert.strictEqual(await Workspace.countDocuments({}), 0)
})

// Intent: slugs that are not problems must not create rows; GET and PUT refuse them (DELETE is covered by its own test)
test('an unknown problem slug is 404 on GET and PUT', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const body = { answer: '', design: null, version: 0 }
  for (const res of [await get(url, cookie, 'ghost'), await save(url, cookie, body, 'ghost')]) {
    assert.strictEqual(res.status, 404)
    assert.deepStrictEqual(await res.json(), { error: 'Problem not found' })
  }
  assert.strictEqual(await Workspace.countDocuments({}), 0)
})

// Intent: "nothing saved yet" is the normal state of a new problem, so it is a 200 with null, not an error
test('GET returns null before anything is saved', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const res = await get(url, cookie)
  assert.strictEqual(res.status, 200)
  assert.deepStrictEqual(await res.json(), { workspace: null })
})

// Intent: the first save is version 0 and creates version 1, with the exact fields the page needs and no internals
test('first save (version 0) creates version 1, and GET returns it', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const design = { nodes: [{ id: 'a' }], empty: {} }
  const res = await save(url, cookie, { answer: '# My design', design, version: 0 })
  assert.strictEqual(res.status, 200)
  const { workspace } = await res.json()
  assert.deepStrictEqual(Object.keys(workspace).sort(), ['answer', 'design', 'updatedAt', 'version'])
  assert.strictEqual(workspace.version, 1)
  assert.strictEqual(workspace.answer, '# My design')
  assert.deepStrictEqual(workspace.design, design)
  assert.ok(!Number.isNaN(Date.parse(workspace.updatedAt)))
  assert.deepStrictEqual((await (await get(url, cookie)).json()).workspace, workspace)
})

// Intent: an empty canvas {} is different from "nothing drawn" (null), so it must survive the round trip
test('an empty design object is stored as {}, not dropped to null', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await save(url, cookie, { answer: '', design: {}, version: 0 })
  assert.deepStrictEqual((await (await get(url, cookie)).json()).workspace.design, {})
})

// Intent: the normal autosave: the page sends the version it last saw and gets the next one
test('update with the current version (1 to 2) saves and bumps the version', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await save(url, cookie, { answer: 'one', design: null, version: 0 })
  const res = await save(url, cookie, { answer: 'two', design: { a: 1 }, version: 1 })
  assert.strictEqual(res.status, 200)
  const { workspace } = await res.json()
  assert.strictEqual(workspace.version, 2)
  assert.strictEqual(workspace.answer, 'two')
  assert.deepStrictEqual(workspace.design, { a: 1 })
})

// Intent: a stale tab must not overwrite newer work, and it must get the current copy to choose from
test('a stale version is 409 with the current workspace, and nothing is overwritten', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await save(url, cookie, { answer: 'one', design: null, version: 0 })
  await save(url, cookie, { answer: 'two', design: { shape: 'box' }, version: 1 })
  const res = await save(url, cookie, { answer: 'stale tab', design: null, version: 1 })
  assert.strictEqual(res.status, 409)
  const body = await res.json()
  assert.strictEqual(body.error, 'version_conflict')
  assert.strictEqual(body.workspace.answer, 'two')
  // the stored text is parsed back, so the conflict copy has the same object shape as every other response
  assert.deepStrictEqual(body.workspace.design, { shape: 'box' })
  assert.strictEqual(body.workspace.version, 2)
  assert.strictEqual((await Workspace.findOne({}).lean()).answer, 'two')
})

// Intent: a first save when one already exists means another tab got there first
test('a first save (version 0) over an existing workspace is 409 with the current copy', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await save(url, cookie, { answer: 'first', design: null, version: 0 })
  const res = await save(url, cookie, { answer: 'second tab', design: null, version: 0 })
  assert.strictEqual(res.status, 409)
  assert.strictEqual((await res.json()).workspace.answer, 'first')
})

// Intent: the workspace was deleted in another tab, so there is no copy to offer: workspace is null
test('updating a workspace that was deleted meanwhile is 409 with workspace null', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await save(url, cookie, { answer: 'one', design: null, version: 0 })
  await call(url, 'DELETE', route(), { cookie })
  const res = await save(url, cookie, { answer: 'late', design: null, version: 1 })
  assert.strictEqual(res.status, 409)
  assert.deepStrictEqual(await res.json(), { error: 'version_conflict', workspace: null })
})

// Intent: the race the unique index exists for: two tabs both send a first save at the same moment
test('two simultaneous first saves give one 200 and one 409, and one row', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const results = await Promise.all([
    save(url, cookie, { answer: 'tab one', design: null, version: 0 }),
    save(url, cookie, { answer: 'tab two', design: null, version: 0 }),
  ])
  assert.deepStrictEqual(results.map((r) => r.status).sort(), [200, 409])
  assert.strictEqual(await Workspace.countDocuments({}), 1)
})

// Intent: one row per person: someone else's work on the same problem is invisible and unaffected
test('workspaces are per user', async () => {
  const url = await serve()
  const a = await signIn(url, 'good')
  const b = await signIn(url, 'good-2')
  await save(url, a, { answer: 'mine', design: null, version: 0 })
  assert.deepStrictEqual(await (await get(url, b)).json(), { workspace: null })
  assert.strictEqual((await save(url, b, { answer: 'theirs', design: null, version: 0 })).status, 200)
  assert.strictEqual((await (await get(url, a)).json()).workspace.answer, 'mine')
})

// Intent: each rule names its field, so the page can tell the reader what to fix
test('invalid bodies are 400 and name the field', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const ok = { answer: 'x', design: null, version: 0 }
  const cases = {
    answer: [{ ...ok, answer: 5 }, { ...ok, answer: undefined }, { ...ok, answer: 'a'.repeat(50001) }],
    design: [{ ...ok, design: [] }, { ...ok, design: 'text' }, { ...ok, design: 7 }, { ...ok, design: undefined }, { ...ok, design: { blob: 'x'.repeat(200000) } }],
    version: [{ ...ok, version: -1 }, { ...ok, version: 1.5 }, { ...ok, version: '0' }, { ...ok, version: undefined }],
  }
  for (const [field, bodies] of Object.entries(cases)) {
    for (const body of bodies) {
      const res = await save(url, cookie, body)
      assert.strictEqual(res.status, 400, `${field}: ${JSON.stringify(body).slice(0, 60)}`)
      assert.match((await res.json()).error, new RegExp(`^${field} `))
    }
  }
  assert.strictEqual(await Workspace.countDocuments({}), 0)
})

// Intent: the limits are inclusive: exactly at the limit is accepted
test('an answer of 50,000 characters and a design just under 200,000 bytes are accepted', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  // {"b":"..."} is 8 bytes of JSON around the text
  const design = { b: 'y'.repeat(200000 - 8) }
  assert.strictEqual(Buffer.byteLength(JSON.stringify(design)), 200000)
  const res = await save(url, cookie, { answer: 'a'.repeat(50000), design, version: 0 })
  assert.strictEqual(res.status, 200)
})

// Intent: the route's own parser limit protects memory, and the global 100 KB default must not reject a legitimate 150 KB canvas first
test('a body over the route limit is 413, and a 150 KB canvas is not', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  // 600 KB is over the computed limit (about 510 KB)
  const big = await call(url, 'PUT', route(), { cookie, raw: JSON.stringify({ answer: 'a'.repeat(600 * 1024), design: null, version: 0 }) })
  assert.strictEqual(big.status, 413)
  const medium = await save(url, cookie, { answer: '', design: { b: 'z'.repeat(150000) }, version: 0 })
  assert.strictEqual(medium.status, 200)
})

// Intent: the bigger allowance is only for this route: every other write keeps the 100 KB default
test('other routes keep the default body limit', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const res = await call(url, 'PUT', '/progress/problems/restaurant-search', { cookie, raw: JSON.stringify({ status: 'solved', pad: 'p'.repeat(150000) }) })
  assert.strictEqual(res.status, 413)
})

// Intent: malformed JSON is the client's mistake: a 400 from the parser, never a crash or a 500
test('malformed JSON is 400', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.strictEqual((await call(url, 'PUT', route(), { cookie, raw: '{ nope' })).status, 400)
})

// Intent: "start over" must really clear it, and be safe to repeat
test('DELETE removes the workspace, then GET is null; repeating is still 204', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await save(url, cookie, { answer: 'x', design: null, version: 0 })
  assert.strictEqual((await call(url, 'DELETE', route(), { cookie })).status, 204)
  assert.deepStrictEqual(await (await get(url, cookie)).json(), { workspace: null })
  assert.strictEqual((await call(url, 'DELETE', route(), { cookie })).status, 204)
})

// Intent: the reader's tick is their own record: starting over clears the work, not the fact they tried
test('DELETE leaves the progress row as it is', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await save(url, cookie, { answer: 'x', design: null, version: 0 })
  await call(url, 'DELETE', route(), { cookie })
  assert.strictEqual((await progressOf()).status, 'attempted')
})

// Intent: API-DESIGN 3.3: the first save counts as an attempt, in the same request, and later saves leave the tick alone
test('the first save marks the problem attempted; later saves do not touch the row', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.strictEqual(await progressOf(), null)
  await save(url, cookie, { answer: 'x', design: null, version: 0 })
  const first = await progressOf()
  assert.strictEqual(first.status, 'attempted')
  await save(url, cookie, { answer: 'xy', design: null, version: 1 })
  const second = await progressOf()
  assert.strictEqual(await Progress.countDocuments({}), 1)
  // the tick keeps its first-attempt time, so a later autosave doesn't make "when I started" drift
  assert.strictEqual(second.at.getTime(), first.at.getTime())
})

// Intent: undo must hold: a reader who unticks a problem must not get the tick back from the next autosave
test('a later save after DELETE /progress does not re-add the tick', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await save(url, cookie, { answer: 'x', design: null, version: 0 })
  assert.strictEqual((await call(url, 'DELETE', '/progress/problems/restaurant-search', { cookie })).status, 204)
  assert.strictEqual((await save(url, cookie, { answer: 'xy', design: null, version: 1 })).status, 200)
  assert.strictEqual(await progressOf(), null)
})

// Intent: "solved" is the reader's word and must never go back to attempted, whether they keep editing or start over and save a first time again
test('saving after solved keeps solved', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await save(url, cookie, { answer: 'x', design: null, version: 0 })
  const put = await call(url, 'PUT', '/progress/problems/restaurant-search', { cookie, body: { status: 'solved' } })
  assert.strictEqual(put.status, 200)
  assert.strictEqual((await save(url, cookie, { answer: 'xy', design: null, version: 1 })).status, 200)
  assert.strictEqual((await progressOf()).status, 'solved')
  // "start over" then a new first save runs the attempted upsert again; it must not downgrade
  await call(url, 'DELETE', route(), { cookie })
  assert.strictEqual((await save(url, cookie, { answer: 'again', design: null, version: 0 })).status, 200)
  assert.strictEqual((await progressOf()).status, 'solved')
})

// Intent: a rejected save did not change the work, so it must not tick the problem
test('a 409 or a 400 does not mark the problem attempted', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.strictEqual((await save(url, cookie, { answer: 5, design: null, version: 0 })).status, 400)
  assert.strictEqual((await save(url, cookie, { answer: 'x', design: null, version: 3 })).status, 409)
  assert.strictEqual(await progressOf(), null)
})

// Intent: a 40,000-character non-Latin answer (3 bytes a character) plus a 190 KB canvas is over 300 KB and must still save
test('a Devanagari answer of 40,000 characters and a 190 KB canvas are accepted', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const answer = '\u092e\u0930\u093e\u0920\u0940'.repeat(8000)
  assert.strictEqual(answer.length, 40000)
  const design = { b: 'y'.repeat(190000 - 8) }
  const body = JSON.stringify({ answer, design, version: 0 })
  assert.ok(Buffer.byteLength(body) > 300 * 1024, 'the case must exceed the old 300 KB limit')
  const res = await call(url, 'PUT', route(), { cookie, raw: body })
  assert.strictEqual(res.status, 200)
  assert.strictEqual((await (await get(url, cookie)).json()).workspace.answer, answer)
})

// Intent: canvas keys starting with $ or containing a dot are legal JSON; MongoDB rejects them inside $set, so the canvas is stored as text and every autosave must keep working
test('a design with $ and dotted keys survives versions 0, 1 and 2 unchanged', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const design = { $type: 'rect', 'a.b': 1, nested: { $x: [{ 'c.d': 2 }] } }
  const first = await save(url, cookie, { answer: '', design, version: 0 })
  assert.strictEqual(first.status, 200)
  assert.deepStrictEqual((await first.json()).workspace.design, design)
  const second = await save(url, cookie, { answer: '', design, version: 1 })
  assert.strictEqual(second.status, 200)
  assert.strictEqual((await second.json()).workspace.version, 2)
  const third = await save(url, cookie, { answer: 'again', design: { ...design, $more: true }, version: 2 })
  assert.strictEqual(third.status, 200)
  assert.deepStrictEqual((await (await get(url, cookie)).json()).workspace.design, { ...design, $more: true })
})

// Intent: Express routing ignores case, so a mixed-case path reaches the workspace route and must get its bigger body limit too, not the 100 KB default
test('a mixed-case workspace path still accepts a 150 KB canvas', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const res = await fetch(`${url}/V1/ME/problems/restaurant-search/WorkSpace`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: ORIGIN },
    body: JSON.stringify({ answer: '', design: { b: 'z'.repeat(150000) }, version: 0 }),
  })
  assert.strictEqual(res.status, 200)
})

// Intent: a reader must be able to delete saved work for a problem that was later removed from the content
test('DELETE works for a slug that is no longer a problem, and a malformed slug is 404', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const me = await mongoose.model('User').findOne({})
  await Workspace.create({ userId: me._id, problem: 'removed-problem', version: 1, updatedAt: new Date() })
  assert.strictEqual((await call(url, 'DELETE', route('removed-problem'), { cookie })).status, 204)
  assert.strictEqual(await Workspace.countDocuments({ problem: 'removed-problem' }), 0)
  // GET and PUT still refuse it, so nothing new can be saved for it
  assert.strictEqual((await get(url, cookie, 'removed-problem')).status, 404)
  const bad = await call(url, 'DELETE', route('bad_slug'), { cookie })
  assert.strictEqual(bad.status, 404)
})

// Intent: the tick is secondary: if it fails after the workspace is stored, the save must still answer 200, or a retry would 409 on its own save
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
    const res = await save(url, cookie, { answer: 'kept', design: null, version: 0 })
    assert.strictEqual(res.status, 200)
    assert.strictEqual((await res.json()).workspace.version, 1)
  } finally {
    Progress.updateOne = original
    console.error = origError
  }
  assert.strictEqual(calls, 1)
  assert.strictEqual((await Workspace.findOne({}).lean()).answer, 'kept')
  // only the error's name is logged, never its message or any user data
  assert.deepStrictEqual(logged, ['Marking a problem attempted failed: MongoServerError'])
})

// Intent: a user deleted between a save's write and its existence check must leave no row behind (the race the check closes), and the client is told it is signed out
test('a save for a user deleted mid-request removes its own rows and answers 401', async (t) => {
  const url = await serve()
  const cookie = await signIn(url)
  const original = User.exists
  // the deletion lands exactly between the writes and the check: the user (and, as account deletion would, nothing else yet) is gone
  t.mock.method(User, 'exists', async function (...args) {
    await User.deleteMany({})
    return original.apply(this, args)
  })
  // first save (insert plus tick), then an update, both hit the check
  const first = await save(url, cookie, { answer: 'x', design: null, version: 0 })
  assert.strictEqual(first.status, 401)
  assert.deepStrictEqual(await first.json(), { error: 'Signed out' })
  assert.strictEqual(await Workspace.countDocuments({}), 0)
  assert.strictEqual(await Progress.countDocuments({}), 0)
})

// Intent: the same guard covers the update path (version above 0), which is a different write
test('an update for a user deleted mid-request removes the row and answers 401', async (t) => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.strictEqual((await save(url, cookie, { answer: 'x', design: null, version: 0 })).status, 200)
  const original = User.exists
  t.mock.method(User, 'exists', async function (...args) {
    await User.deleteMany({})
    return original.apply(this, args)
  })
  const res = await save(url, cookie, { answer: 'y', design: null, version: 1 })
  assert.strictEqual(res.status, 401)
  assert.strictEqual(await Workspace.countDocuments({}), 0)
})

// Intent: the check is one query per write and none on reads, so it cannot become per-request overhead on GET
test('a save checks the user once, and a GET not at all', async (t) => {
  const url = await serve()
  const cookie = await signIn(url)
  const exists = t.mock.method(User, 'exists')
  await save(url, cookie, { answer: 'x', design: null, version: 0 })
  assert.strictEqual(exists.mock.callCount(), 1)
  await get(url, cookie)
  assert.strictEqual(exists.mock.callCount(), 1)
})

// Intent: a canvas nested deeper than the stack makes JSON.stringify throw; that must be a 400 naming the field, not a 500
test('a design nested 100,000 levels deep is 400 design is too deeply nested', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const depth = 100000
  // built as text, not with JSON.stringify, which is the very call that cannot handle it
  const raw = `{"answer":"","design":{"a":${'['.repeat(depth)}${']'.repeat(depth)}},"version":0}`
  const res = await call(url, 'PUT', route(), { cookie, raw })
  assert.strictEqual(res.status, 400)
  assert.deepStrictEqual(await res.json(), { error: 'design is too deeply nested' })
  assert.strictEqual(await Workspace.countDocuments({}), 0)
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
    const res = await save(url, cookie, { answer: 'kept', design: null, version: 0 })
    assert.strictEqual(res.status, 200)
    assert.strictEqual((await res.json()).workspace.version, 1)
  } finally {
    console.error = origError
  }
  assert.strictEqual((await Workspace.findOne({}).lean()).answer, 'kept')
  // only the error's name is logged
  assert.ok(logged.some((l) => l.includes('MongoNetworkError') && !l.includes('db down')))
})
