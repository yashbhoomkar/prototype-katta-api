// tests: the folder of the saved files kept for the new LLD judge (`lld/<node id>/<file name>`): which names are accepted, the limits over all files,
// that the old judge never receives them, and that old submissions still read back. The rules for every other path are workspaceFiles.test.js's.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Submission = require('../models/Submission')
const { validateFiles } = require('../models/Files')
const { MAX_FILES, MAX_FILE_BYTES, MAX_FILES_TOTAL_BYTES } = require('../models/Workspace')
const { loadJudges } = require('../services/judgeStore')
const { createJudgeQueue } = require('../services/judgeQueue')
const { useDatabase, serveApp, signIn, call, problemStore, componentStore } = require('./helpers')
const d = require('./fixtures/ordersDesign')

const servers = useDatabase()
const SLUG = 'order-status-updates'

// what the code screen saves: a live file of each kind, and a removed part's
const LLD = {
  'lld/n2/link_server.py': 'x = 1\n',
  'lld/n3/links_db.sql': 'CREATE TABLE links (code TEXT PRIMARY KEY);\n',
  'lld/n4/link_cache.yaml': 'ttl_s: 60\n',
  'lld/n5/clicks.cql': 'CREATE TABLE t (id uuid PRIMARY KEY);\n',
  'lld/old_n5_1/gone.yaml': '',
}
const doc = (files) => ({ language: 'python', files })
const check = (files) => validateFiles(doc(files), { lld: true })

// Intent: the screen's own names are accepted and kept as written
test('the new folder takes .py, .yaml, .sql and .cql files', () => {
  const r = check(LLD)
  assert.equal(r.error, undefined)
  assert.deepEqual(r.doc.files, LLD)
})

// Intent: a name that could leave the folder, hide, nest deeper or carry another kind of content is refused
test('hostile and odd names in the new folder are refused', () => {
  const bad = [
    '../lld/n1/a.yaml', 'lld/../a.yaml', 'lld/n1/../a.yaml', 'lld/./a.yaml', '/lld/n1/a.yaml', 'lld//a.yaml', 'lld/n1//a.yaml', 'lld\\n1\\a.yaml',
    'lld/n1/.env', 'lld/n1/.a.yaml', 'lld/.hidden/a.yaml', '.lld/n1/a.yaml', 'lld/n1/x/a.yaml', 'x/lld/n1/a.yaml', 'lld/n1/a..yaml', 'lld/n1/a.yaml.sh',
    'lld/n1/a.sh', 'lld/n1/a.yml', 'lld/n1/a', 'lld/n1/', 'lld/n1/A.yaml', 'lld/N1/a.yaml', 'lld/n_1/a.yaml', `lld/${'n'.repeat(15)}/a.yaml`,
    `lld/n1/${'a'.repeat(42)}.yaml`, 'lld/n1/a.yaml\n', 'lld/n1/a.yaml\u0000', 'lld/old_n1_1/x/a.yaml', 'lld/old_n1/a.yaml', 'other/n1/a.yaml',
    'lld/a.yaml', 'a.yaml', 'a.sql', 'lib/a.yaml',
  ]
  for (const name of bad) assert.match(check({ [name]: 'x' }).error ?? '', /files\.files has the path/, JSON.stringify(name))
})

// Intent: outside the folder nothing changed, and a caller that does not ask for the folder gets the old rule
test('other paths keep the old rule, and the folder is off unless asked for', () => {
  for (const name of ['api.py', 'lib/util.py', 'lld/a.py']) assert.equal(check({ [name]: 'x' }).error, undefined, name)
  for (const name of Object.keys(LLD)) assert.match(validateFiles(doc({ [name]: 'x' })).error, /must match/, name)
})

// Intent: the folder is not a way around the limits
test('the count and size limits cover both kinds of file together', () => {
  const many = (n, f) => Object.fromEntries(Array.from({ length: n }, (_, i) => [f(i), 'x']))
  const half = MAX_FILES / 2
  assert.match(check({ ...many(half, (i) => `lld/n${i}/a.yaml`), ...many(half + 1, (i) => `f${i}.py`) }).error, new RegExp(`at most ${MAX_FILES} files`))
  assert.match(check({ 'lld/n1/a.yaml': 'x'.repeat(MAX_FILE_BYTES + 1) }).error, new RegExp(`at most ${MAX_FILE_BYTES} bytes`))
  const full = 'x'.repeat(MAX_FILE_BYTES)
  const each = Math.floor(MAX_FILES_TOTAL_BYTES / MAX_FILE_BYTES / 2)
  const files = { ...many(each, (i) => `lld/n${i}/a.yaml`), ...many(each + 1, (i) => `f${i}.py`) }
  for (const k of Object.keys(files)) files[k] = full
  assert.match(check(files).error, new RegExp(`at most ${MAX_FILES_TOTAL_BYTES} bytes in all`))
})

// Intent: the files save and come back through the real route
test('the workspace saves and returns the new folder', async () => {
  const url = await serveApp(servers)
  const cookie = await signIn(url)
  const files = { ...LLD, 'api.py': 'y = 2\n' }
  const res = await call(url, 'PUT', `/problems/${SLUG}/workspace/files`, { cookie, body: { files: doc(files), version: 0 } })
  assert.equal(res.status, 200)
  const { workspace } = await (await call(url, 'GET', `/problems/${SLUG}/workspace`, { cookie })).json()
  assert.deepEqual(workspace.files.doc.files, files)
  const bad = await call(url, 'PUT', `/problems/${SLUG}/workspace/files`, { cookie, body: { files: doc({ 'lld/n1/.env': 'x' }), version: 1 } })
  assert.equal(bad.status, 400)
})

// Intent: the old judge is never handed the new folder's files, from the request body to the runner's job, and the submission reads back as judged
test('an old Submit leaves the new folder out of the stored row and the runner job', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'katta-lldfiles-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, `${SLUG}.json`), JSON.stringify({ ...d.judge(), slug: SLUG }))
  const judges = loadJudges(dir, problemStore)
  const jobs = []
  const runner = async (socketPath, request) => {
    jobs.push(request.job)
    return { status: 'done', attempt: request.attempt, result: { verdict: 'Accepted', stage: 'run', message: null, passed: 1, total: 1, hiddenPassed: true, results: [], hints: [], ms: 1 } }
  }
  const queue = createJudgeQueue({ instances: ['sock-1'], judgeStore: judges, lookup: componentStore.lookup, runner, failedRetryMs: 0, busyRetryMs: 20, log: () => {} })
  t.after(() => queue.stop())
  const url = await serveApp(servers, { judgeStore: judges, submissionQueue: queue })
  const cookie = await signIn(url)
  const own = d.files()
  const sent = { ...own, files: { ...own.files, ...LLD } }
  const res = await call(url, 'POST', `/problems/${SLUG}/submissions`, { cookie, body: { canvas: d.canvas(), files: sent, clientId: crypto.randomUUID() } })
  assert.equal(res.status, 202)
  const { submission } = await res.json()
  for (let i = 0; i < 500 && (await Submission.findById(submission.id).lean()).status !== 'done'; i += 1) await new Promise((r) => setTimeout(r, 10))
  const expected = Object.keys(own.files).sort()
  assert.equal(jobs.length, 1)
  assert.deepEqual(Object.keys(jobs[0].files.files).sort(), expected)
  const got = await (await call(url, 'GET', `/problems/${SLUG}/submissions/${submission.id}`, { cookie })).json()
  assert.equal(got.submission.status, 'done')
  assert.deepEqual(Object.keys(got.submission.files.files).sort(), expected)
})
