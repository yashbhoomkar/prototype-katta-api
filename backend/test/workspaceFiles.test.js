// tests: PUT /v1/me/problems/:slug/workspace/files (the files half, JUDGE.md 9.1), the three-half workspace, and the files-half migration.
const { test } = require('node:test')
const assert = require('node:assert')
const Workspace = require('../models/Workspace')
const { addFilesHalf } = require('../services/workspaceMigration')
const { validateFiles } = require('../models/Files')
const { textProblem } = require('../models/rules')
const { useDatabase, serveApp, signIn, call } = require('./helpers')

// one app over the test database, with the routes this file tests
const servers = useDatabase()
const serve = () => serveApp(servers)

// a problem that exists in the loaded content, because the workspace routes refuse unknown ones
const SLUG = 'restaurant-search'
// the URL of one half (or of the whole workspace) of a problem
const route = (slug = SLUG, half = '') => `/problems/${slug}/workspace${half}`
const saveFiles = (url, cookie, body, slug) => call(url, 'PUT', route(slug, '/files'), { cookie, body })
const saveCanvas = (url, cookie, body) => call(url, 'PUT', route(SLUG, '/canvas'), { cookie, body })
const saveAnswer = (url, cookie, body) => call(url, 'PUT', route(SLUG, '/answer'), { cookie, body })
const get = (url, cookie) => call(url, 'GET', route(), { cookie })
// the one stored workspace row, for tests that look at what is really in the database
const rowOf = () => Workspace.findOne({}).lean()

// a small valid files document; `extra` is merged into the files object so a test changes one thing
const doc = (files = { 'api.py': 'def hello():\n    return 1\n' }, more = {}) => ({ language: 'python', files, ...more })
// a canvas with one part, small and valid, so a test can change one field of it
const canvas = () => ({ v: 1, nodes: [{ id: 'c1', component: 'client', pos: [0, 0, 0] }], groups: [], edges: [] })

// Intent: a signed-out or cross-site request must never change anyone's code
test('the files route is 401 signed out and 403 with a wrong or missing Origin, and changes nothing', async () => {
  const url = await serve()
  assert.strictEqual((await call(url, 'PUT', route(SLUG, '/files'), { body: { files: doc(), version: 0 } })).status, 401)
  const cookie = await signIn(url)
  for (const origin of ['http://evil.example', null]) {
    const res = await call(url, 'PUT', route(SLUG, '/files'), { cookie, origin, body: { files: doc(), version: 0 } })
    assert.strictEqual(res.status, 403)
    assert.deepStrictEqual(await res.json(), { error: 'bad_origin' })
  }
  assert.strictEqual(await Workspace.countDocuments({}), 0)
})

// Intent: a slug that is not a problem must not create a row
test('the files route is 404 for an unknown problem and creates no row', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.strictEqual((await saveFiles(url, cookie, { files: doc(), version: 0 }, 'no-such-problem')).status, 404)
  assert.strictEqual(await Workspace.countDocuments({}), 0)
})

// Intent: the first save creates the row, stores the canonical text, and GET shows all three halves with the files half as an object
test('a first files save (version 0) returns version 1 and GET shows the files half beside the other two', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  // files sent out of order and a note that is empty: the stored copy is sorted and drops the empty note
  const sent = doc({ 'b.py': 'x = 1\n', 'a.py': 'y = 2\n' }, { notes: { n2: 'second', n1: 'first', n3: '' } })
  const res = await saveFiles(url, cookie, { files: sent, version: 0 })
  assert.strictEqual(res.status, 200)
  const saved = await res.json()
  assert.deepStrictEqual(Object.keys(saved), ['files'])
  assert.deepStrictEqual(Object.keys(saved.files), ['doc', 'version', 'updatedAt'])
  assert.strictEqual(saved.files.version, 1)
  assert.deepStrictEqual(Object.keys(saved.files.doc.files), ['a.py', 'b.py'])
  assert.deepStrictEqual(saved.files.doc.notes, { n1: 'first', n2: 'second' })
  // the stored value is the canonical text itself, so the page's next GET is the same bytes
  assert.strictEqual((await rowOf()).files.doc, '{"language":"python","files":{"a.py":"y = 2\\n","b.py":"x = 1\\n"},"notes":{"n1":"first","n2":"second"}}')
  const { workspace } = await (await get(url, cookie)).json()
  assert.deepStrictEqual(Object.keys(workspace), ['answer', 'canvas', 'files'])
  assert.deepStrictEqual(workspace.files, saved.files)
  assert.deepStrictEqual(workspace.canvas, { doc: null, version: 0, updatedAt: null })
  // a second save at version 1 gives version 2
  const again = await (await saveFiles(url, cookie, { files: doc(), version: 1 })).json()
  assert.strictEqual(again.files.version, 2)
})

// Intent: the three halves save and conflict on their own, so a stale code tab never blocks the canvas, and a 409 shows all three halves
test('each half has its own version, and a 409 carries all three halves', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  assert.strictEqual((await saveAnswer(url, cookie, { answer: 'a', version: 0 })).status, 200)
  assert.strictEqual((await saveCanvas(url, cookie, { canvas: canvas(), version: 0 })).status, 200)
  // the row exists and its files half is untouched at version 0: that is a first save, not a conflict
  assert.strictEqual((await saveFiles(url, cookie, { files: doc(), version: 0 })).status, 200)
  const stale = await saveFiles(url, cookie, { files: doc({ 'x.py': 'z = 1\n' }), version: 0 })
  assert.strictEqual(stale.status, 409)
  const body = await stale.json()
  assert.strictEqual(body.error, 'version_conflict')
  assert.deepStrictEqual(Object.keys(body.workspace), ['answer', 'canvas', 'files'])
  // the stored copy always has a notes object, even when none was sent
  assert.deepStrictEqual(body.workspace.files.doc, { ...doc(), notes: {} })
  assert.strictEqual(body.workspace.files.version, 1)
  assert.strictEqual(body.workspace.answer.text, 'a')
  assert.deepStrictEqual(body.workspace.canvas.doc, canvas())
  // the other halves' conflicts also carry the files half
  const answerStale = await (await saveAnswer(url, cookie, { answer: 'late', version: 0 })).json()
  assert.deepStrictEqual(answerStale.workspace.files.doc, { ...doc(), notes: {} })
  // and nothing was overwritten
  assert.strictEqual((await rowOf()).answer.text, 'a')
})

// Intent: the row was deleted in another tab, so there is no copy to offer
test('saving files to a workspace that was deleted meanwhile is 409 with workspace null', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await saveFiles(url, cookie, { files: doc(), version: 0 })
  await call(url, 'DELETE', route(), { cookie })
  const res = await saveFiles(url, cookie, { files: doc(), version: 1 })
  assert.strictEqual(res.status, 409)
  assert.deepStrictEqual(await res.json(), { error: 'version_conflict', workspace: null })
})

// Intent: two tabs saving the first copy at once must give exactly one winner
test('two simultaneous first files saves give one 200, one 409 and one row', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const results = await Promise.all([saveFiles(url, cookie, { files: doc(), version: 0 }), saveFiles(url, cookie, { files: doc({ 'x.py': 'q = 1\n' }), version: 0 })])
  assert.deepStrictEqual(results.map((r) => r.status).sort(), [200, 409])
  assert.strictEqual(await Workspace.countDocuments({}), 1)
})

// Intent: Start over clears the code with the rest, because it is one row
test('DELETE on the workspace clears the files half too', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await saveFiles(url, cookie, { files: doc(), version: 0 })
  assert.strictEqual((await call(url, 'DELETE', route(), { cookie })).status, 204)
  assert.strictEqual(await Workspace.countDocuments({}), 0)
  assert.deepStrictEqual(await (await get(url, cookie)).json(), { workspace: null })
})

// Intent: folders (JUDGE.md 3.4) are saved and read back like flat files: sorted by path, byte for byte, with the longest path the rule allows
test('files in folders are stored sorted by path and read back as saved', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const longest = `${'a'.repeat(41)}/${'b'.repeat(41)}.py`
  const sent = doc({ 'link_server/routes.py': 'x = 1\n', 'link_db/tables.py': 'y = 2\n', 'link_server/codes.py': 'z = 3\n', 'flat.py': 'w = 4\n', [longest]: 'v = 5\n' })
  const saved = await (await saveFiles(url, cookie, { files: sent, version: 0 })).json()
  assert.deepStrictEqual(Object.keys(saved.files.doc.files), ['flat.py', 'link_db/tables.py', 'link_server/codes.py', 'link_server/routes.py', longest].sort())
  const { workspace } = await (await get(url, cookie)).json()
  assert.deepStrictEqual(workspace.files.doc.files, saved.files.doc.files)
  assert.strictEqual(workspace.files.doc.files['link_server/routes.py'], 'x = 1\n')
})

// Intent: forty files at the longest path and the 200 KB in all still fit the route's body limit, so a folder-heavy save is never refused for its size
test('40 files with the longest folder paths and 200 KB in all are accepted', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`${'f'.repeat(38)}${String(i).padStart(2, '0')}/${'g'.repeat(39)}${String(i).padStart(2, '0')}.py`, 'a'.repeat(5000)]))
  const res = await saveFiles(url, cookie, { files: doc(files), version: 0 })
  assert.strictEqual(res.status, 200)
})

// Intent: a bad request must be a 400 that names what to fix, and must never reach the row
test('bad bodies are 400 and name the problem, and nothing is stored', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const many = Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`f${i}.py`, 'x = 1\n']))
  const wide = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`w${i}.py`, 'a'.repeat(19000)]))
  const cases = [
    ['no version', { files: doc() }, /version/],
    ['a negative version', { files: doc(), version: -1 }, /version/],
    ['no files', { version: 0 }, /files must be an object/],
    ['null files', { files: null, version: 0 }, /not null/],
    ['a language that is not python', { files: { ...doc(), language: 'java' }, version: 0 }, /files\.language must be "python"/],
    ['an unknown field', { files: { ...doc(), extra: 1 }, version: 0 }, /files\.extra is not a known field/],
    ['a path with a capital', { files: doc({ 'Api.py': 'x = 1\n' }), version: 0 }, /path "Api\.py"/],
    ['a path two folders deep', { files: doc({ 'a/b/c.py': 'x = 1\n' }), version: 0 }, /path "a\/b\/c\.py"/],
    ['a path that leaves the folder', { files: doc({ '../a.py': 'x = 1\n' }), version: 0 }, /path "\.\.\/a\.py"/],
    ['a path inside ..', { files: doc({ 'a/../b.py': 'x = 1\n' }), version: 0 }, /path "a\/\.\.\/b\.py"/],
    ['a path with a leading slash', { files: doc({ '/a.py': 'x = 1\n' }), version: 0 }, /path "\/a\.py"/],
    ['a path with an empty folder name', { files: doc({ '/b.py': 'x = 1\n', 'a//b.py': 'x = 1\n' }), version: 0 }, /path "\/b\.py"/],
    ['a folder with a capital', { files: doc({ 'Link/routes.py': 'x = 1\n' }), version: 0 }, /path "Link\/routes\.py"/],
    ['a folder name that starts with a digit', { files: doc({ '1a/routes.py': 'x = 1\n' }), version: 0 }, /path "1a\/routes\.py"/],
    ['a folder and a file with no name', { files: doc({ 'a/.py': 'x = 1\n' }), version: 0 }, /path "a\/\.py"/],
    ['a path that is not .py', { files: doc({ 'a.txt': 'x = 1\n' }), version: 0 }, /path "a\.txt"/],
    ['41 files', { files: doc(many), version: 0 }, /at most 40 files/],
    ['a file of 20 KB and one byte', { files: doc({ 'big.py': 'a'.repeat(20 * 1024 + 1) }), version: 0 }, /files\.files\["big\.py"\] must be at most 20480 bytes/],
    ['200 KB in all', { files: doc(wide), version: 0 }, /at most 204800 bytes in all/],
    ['a file that is not a string', { files: doc({ 'a.py': 5 }), version: 0 }, /files\.files\["a\.py"\] must be a string/],
    ['a note of 2 KB and one byte', { files: doc({ 'a.py': '' }, { notes: { n1: 'a'.repeat(2049) } }), version: 0 }, /files\.notes\["n1"\] must be at most 2048 bytes/],
    ['a note id that is not an id', { files: doc({ 'a.py': '' }, { notes: { 'bad id': 'x' } }), version: 0 }, /files\.notes has the id "bad id"/],
    ['notes of 40 KB in all', { files: doc({ 'a.py': '' }, { notes: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`n${i}`, 'a'.repeat(2000)])) }), version: 0 }, /files\.notes must be at most 40960 bytes in all/],
    ['a control character, with its line', { files: doc({ 'a.py': 'x = 1\ny = 2\u0007\n' }), version: 0 }, /files\.files\["a\.py"\] line 2 /],
    ['a control character in a note', { files: doc({ 'a.py': '' }, { notes: { n1: 'ok\u0000' } }), version: 0 }, /files\.notes\["n1"\] line 1 /],
  ]
  for (const [what, body, pattern] of cases) {
    const res = await saveFiles(url, cookie, body)
    assert.strictEqual(res.status, 400, what)
    assert.match((await res.json()).error, pattern, what)
  }
  // a lone surrogate cannot be stored as valid text, so it is refused with its line (sent raw, since JSON.stringify keeps it as an escape)
  const lone = await call(url, 'PUT', route(SLUG, '/files'), { cookie, raw: '{"files":{"language":"python","files":{"a.py":"x\\n\\ud800"}},"version":0}' })
  assert.strictEqual(lone.status, 400)
  assert.match((await lone.json()).error, /files\.files\["a\.py"\] line 2 /)
  assert.strictEqual(await Workspace.countDocuments({}), 0)
})

// Intent: tab, newline and carriage return are ordinary source; the exact limits are allowed, so a limit is not off by one
test('tabs and line breaks are fine, and files exactly at a limit are accepted', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const exact = { 'a.py': 'a'.repeat(20 * 1024), 'b.py': 'if x:\r\n\ty = 1\n', 'c.py': 'é'.repeat(10 * 1024) }
  const res = await saveFiles(url, cookie, { files: doc(exact, { notes: { n1: 'n'.repeat(2048) } }), version: 0 })
  assert.strictEqual(res.status, 200)
  // the byte limit counts UTF-8 bytes, so 10,241 two-byte letters is over
  const over = await saveFiles(url, cookie, { files: doc({ 'c.py': 'é'.repeat(10 * 1024 + 1) }), version: 1 })
  assert.strictEqual(over.status, 400)
})

// Intent: the files route has its own, bigger body limit than the canvas (512 KB), and a body past it is refused before it is parsed
test('the files route takes a body of 300 KB that the canvas route would refuse, and refuses one over 512 KB', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  // 300 KB of JSON that is a valid-shaped body but over the file limits: a 400 from the validator proves the parser let it in
  const mid = await call(url, 'PUT', route(SLUG, '/files'), { cookie, raw: JSON.stringify({ files: doc({ 'a.py': 'x'.repeat(300 * 1024) }), version: 0 }) })
  assert.strictEqual(mid.status, 400)
  const big = await call(url, 'PUT', route(SLUG, '/files'), { cookie, raw: JSON.stringify({ files: doc({ 'a.py': 'x'.repeat(520 * 1024) }), version: 0 }) })
  assert.strictEqual(big.status, 413)
  assert.strictEqual(await Workspace.countDocuments({}), 0)
})

// Intent: rows saved before the files half existed must get it once, in one write, and a second run must change nothing, or a first files save would 409 forever
test('addFilesHalf adds the half to rows that lack it, is idempotent, and a first save then works', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  // a row as it was saved before the files half existed: written below the schema, so it truly has no `files` key
  await saveAnswer(url, cookie, { answer: 'old', version: 0 })
  await Workspace.collection.updateMany({}, { $unset: { files: '' } })
  assert.strictEqual('files' in (await Workspace.collection.findOne({})), false)
  assert.strictEqual(await addFilesHalf(), 1)
  assert.deepStrictEqual((await rowOf()).files, { doc: null, version: 0, updatedAt: null })
  assert.strictEqual(await addFilesHalf(), 0)
  // the half is at version 0, so a first save matches it
  assert.strictEqual((await saveFiles(url, cookie, { files: doc(), version: 0 })).status, 200)
  assert.strictEqual((await rowOf()).answer.text, 'old')
})

// Intent: the validator is plain code, so its canonical output and its edge cases are checked directly
test('validateFiles sorts files and notes, drops empty notes and survives a note called __proto__', () => {
  const r = validateFiles({ language: 'python', files: { 'b.py': '', 'a.py': 'x' }, notes: { z: 'z', a: 'a', e: '', ['__proto__']: 'p' } })
  assert.strictEqual(r.error, undefined)
  assert.deepStrictEqual(Object.keys(r.doc.files), ['a.py', 'b.py'])
  // the empty note is dropped and `__proto__` is kept as an own key, not lost to a prototype assignment
  assert.deepStrictEqual(Object.keys(r.doc.notes).sort(), ['__proto__', 'a', 'z'])
  assert.ok(Object.hasOwn(r.doc.notes, '__proto__'))
  assert.strictEqual(JSON.parse(r.text).notes.a, 'a')
  // the text round-trips to the same document
  assert.deepStrictEqual(JSON.parse(r.text), JSON.parse(JSON.stringify(r.doc)))
  assert.deepStrictEqual(validateFiles({ language: 'python', files: {} }).doc, { language: 'python', files: {}, notes: {} })
})

// Intent: the text check decides what is refused as unreadable, so its line numbers and its allowed characters are fixed here
test('textProblem finds control characters and lone surrogates with their line', () => {
  assert.strictEqual(textProblem('plain\ttext\r\nand\nmore'), null)
  assert.strictEqual(textProblem('a\nb\n\u0001').line, 3)
  assert.strictEqual(textProblem('ok\n\u007f').line, 2)
  assert.strictEqual(textProblem('\ud800').line, 1)
  assert.strictEqual(textProblem('\ud83d\ude00 fine'), null)
})

// Intent: a reader who tries C++ must never lose the Python they wrote, nor the other way round
test('the C++ draft is saved beside the Python one, each with its own version', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  const save = (body) => call(url, 'PUT', route(SLUG, '/filesCpp'), { cookie, body })
  const cpp = (text) => ({ language: 'cpp', files: { 'lld/n1/shop.cpp': text, 'lld/own/money.h': '#pragma once\n', 'lld/n2/db.sql': '-- t\n' } })
  // as the first save of all, it makes the row; a second first save conflicts
  const made = await (await save({ filesCpp: cpp('a'), version: 0 })).json()
  assert.deepStrictEqual([Object.keys(made), made.filesCpp.version], [['filesCpp'], 1])
  assert.strictEqual((await save({ filesCpp: cpp('b'), version: 0 })).status, 409)
  assert.strictEqual((await saveFiles(url, cookie, { files: doc(), version: 0 })).status, 200)
  assert.strictEqual((await (await save({ filesCpp: cpp('c'), version: 1 })).json()).filesCpp.version, 2)
  const { workspace } = await (await get(url, cookie)).json()
  assert.deepStrictEqual([workspace.files.doc, workspace.files.version], [{ ...doc(), notes: {} }, 1])
  assert.deepStrictEqual([workspace.filesCpp.doc.files['lld/n1/shop.cpp'], workspace.filesCpp.version], ['c', 2])
  // a draft of one language is refused in the other's place, and so is the other's file
  assert.strictEqual((await save({ filesCpp: doc(), version: 2 })).status, 400)
  assert.strictEqual((await saveFiles(url, cookie, { files: cpp('d'), version: 1 })).status, 400)
  assert.strictEqual((await save({ filesCpp: { language: 'cpp', files: { 'lld/n1/shop.py': '' } }, version: 2 })).status, 400)
})

// Intent: the other order: a row that exists already gets its first C++ draft
test('a first C++ save on a row with Python work leaves that work alone', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  await saveFiles(url, cookie, { files: doc(), version: 0 })
  assert.deepStrictEqual(Object.keys((await (await get(url, cookie)).json()).workspace), ['answer', 'canvas', 'files'])
  const res = await call(url, 'PUT', route(SLUG, '/filesCpp'), { cookie, body: { filesCpp: { language: 'cpp', files: {} }, version: 0 } })
  assert.strictEqual(res.status, 200)
  assert.strictEqual((await rowOf()).files.version, 1)
})
