// tests: the reference solutions (content/solutions/*.json) and GET /v1/problems/:slug/solution
// Why they exist: a solution is the one file of a problem that readers are shown on purpose, so these tests keep three promises: only a signed-in reader gets it, what is served is
// what the judge calibration proves is Accepted, and a bad file stops the start instead of reaching a reader
const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { loadSolutions } = require('../services/solutionStore')
const { validateCanvas } = require('../models/Canvas')
const { validateFiles } = require('../models/Files')
const { useDatabase, serveApp, signIn, problemStore, componentStore } = require('./helpers')

const servers = useDatabase()
const contentRoot = path.join(__dirname, '..', '..', 'content')
const realDir = path.join(contentRoot, 'solutions')
// the real files loaded the way the server loads them: a bad committed file fails here too
const solutionStore = loadSolutions(realDir, problemStore, componentStore.lookup)

const SLUG = 'order-status-updates'
const get = (url, slug, cookie) => fetch(`${url}/v1/problems/${slug}/solution`, { headers: cookie ? { Cookie: cookie } : {} })

// a folder holding one solution file (a copy of a real one, changed by `edit`), for the tests of bad files
const tmpDirs = []
const withFile = (name, edit) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'katta-solutions-'))
  tmpDirs.push(dir)
  const data = JSON.parse(fs.readFileSync(path.join(realDir, `${SLUG}.json`), 'utf8'))
  fs.writeFileSync(path.join(dir, name), JSON.stringify(edit(data)))
  return dir
}
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }) })

// Intent: every problem the site ships has a solution (the Solution tab would otherwise be empty for it), no more and no fewer
test('every problem has a solution file, and every solution file is of a problem', () => {
  assert.deepEqual([...solutionStore.bySlug.keys()].sort(), [...problemStore.bySlug.keys()].sort())
})

// Intent: what readers can copy to their canvas must be saveable as it is, so each file passes the very validators of the workspace saves, with nothing rewritten
test('every solution is a canvas and files the workspace would store as they are', () => {
  for (const { data } of solutionStore.list) {
    const canvas = validateCanvas(data.canvas, componentStore.lookup)
    assert.equal(canvas.error, undefined, `${data.slug}: ${canvas.error}`)
    assert.equal(canvas.text, JSON.stringify(data.canvas), `${data.slug}: canvas is canonical`)
    const files = validateFiles(data.files)
    assert.equal(files.error, undefined, `${data.slug}: ${files.error}`)
    assert.equal(files.text, JSON.stringify(data.files), `${data.slug}: files are canonical`)
  }
})

// Intent: the preview draws from the saved positions, so a solution whose parts all sit on one spot would be a pile; every part has its own place
test('the parts of a solution are laid out, none on top of another', () => {
  for (const { data } of solutionStore.list) {
    const spots = data.canvas.nodes.map((n) => n.pos.join(','))
    assert.equal(new Set(spots).size, spots.length, `${data.slug}: two parts share a position`)
  }
})

// Intent: signed out is 401 whether or not the slug exists, so the route says nothing about which problems have a solution
test('GET /problems/:slug/solution is 401 signed out, for a real slug and an unknown one', async () => {
  const url = await serveApp(servers, { solutionStore })
  assert.equal((await get(url, SLUG)).status, 401)
  assert.equal((await get(url, 'no-such-problem')).status, 401)
})

// Intent: signed in, the reader gets the canvas, the files and the empty write-up slot, byte for byte what is in the file, and it is never cached
test('GET /problems/:slug/solution returns { canvas, files, writeup: null } to a signed-in reader, uncached', async () => {
  const url = await serveApp(servers, { solutionStore })
  const cookie = await signIn(url)
  const res = await get(url, SLUG, cookie)
  assert.equal(res.status, 200)
  assert.match(res.headers.get('cache-control'), /no-store/)
  assert.match(res.headers.get('content-type'), /application\/json/)
  const body = await res.json()
  assert.deepEqual(Object.keys(body), ['canvas', 'files', 'writeup'])
  assert.equal(body.writeup, null)
  const file = JSON.parse(fs.readFileSync(path.join(realDir, `${SLUG}.json`), 'utf8'))
  assert.deepEqual(body.canvas, file.canvas)
  assert.deepEqual(body.files, file.files)
  assert.ok(Object.keys(body.files.files).length >= 2, 'one Python file per part')
})

// Intent: an unknown slug is 404 for a signed-in reader (a typo is told apart from a signed-out reader)
test('GET /problems/:slug/solution is 404 for an unknown slug when signed in', async () => {
  const url = await serveApp(servers, { solutionStore })
  const cookie = await signIn(url)
  assert.equal((await get(url, 'no-such-problem', cookie)).status, 404)
})

// Intent: an app built without solutions (older tests, previews) answers 404 to a signed-in reader and never throws
test('an app built without a solution store answers 404, not 500', async () => {
  const url = await serveApp(servers)
  const cookie = await signIn(url)
  assert.equal((await get(url, SLUG, cookie)).status, 404)
})

// Intent: the files are read once at startup, so a request does no file reading: the same string is sent every time
test('the body is built once at startup and served as the same text each time', async () => {
  const url = await serveApp(servers, { solutionStore })
  const cookie = await signIn(url)
  const a = await (await get(url, SLUG, cookie)).text()
  const b = await (await get(url, SLUG, cookie)).text()
  assert.equal(a, b)
  assert.equal(a, solutionStore.bySlug.get(SLUG).json)
})

// Intent: a bad file must stop the start naming the file and the field, like every other content file
test('a bad solution file stops loading and names the file and the problem', () => {
  const load = (dir) => loadSolutions(dir, problemStore, componentStore.lookup)
  assert.throws(() => load(withFile(`${SLUG}.json`, (d) => ({ ...d, extra: 1 }))), /order-status-updates\.json: extra is not a known field/)
  assert.throws(() => load(withFile(`${SLUG}.json`, (d) => ({ ...d, slug: 'other' }))), /slug "other" must equal the file name/)
  assert.throws(() => load(withFile('no-such-problem.json', (d) => ({ ...d, slug: 'no-such-problem' }))), /there is no problem called "no-such-problem"/)
  assert.throws(() => load(withFile(`${SLUG}.json`, (d) => { d.canvas.nodes[0].component = 'not-a-part'; return d })), /canvas\.nodes\[0\]\.component is not a known component/)
  assert.throws(() => load(withFile(`${SLUG}.json`, (d) => { d.files.language = 'ruby'; return d })), /files\.language must be "python"/)
  assert.throws(() => load(withFile(`${SLUG}.json`, (d) => { d.files.files = Object.fromEntries(Object.entries(d.files.files).reverse()); return d })), /not in its canonical form/)
  assert.throws(() => load(path.join(os.tmpdir(), 'katta-no-such-folder')), /content directory not found/)
})
