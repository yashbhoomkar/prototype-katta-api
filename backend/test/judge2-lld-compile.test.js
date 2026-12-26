// C++ on the server: the compile service with its cache and its walls against hostile code, the route a Run asks, and a whole
// Submit. The service runs in this process here; its unit's empty file system is tested by compiler/wallCheck.js in CI.
const { test, before, beforeEach, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { useDatabase, serveApp, signIn, call } = require('./helpers')
const { skip } = require('./judge2LldCppKit')
const { createLldSubmit, languagesOf } = require('../judge2/lld/submit')
const { createLldProblems } = require('../judge2/lld/submit/problems')
const { LldSubmission, LldPassed } = require('../judge2/lld/submit/model')
const { compileDesign } = require('../judge2/lld/cpp/compile')
const { sourcesOf } = require('../judge2/lld/cpp/design')
const { loadDesigns } = require('../judge2/lld/calibrate/designs')
const { createCompileService } = require('../compiler/service')
const { createRunnerServer } = require('../judge/runner/server')
const { callRunner } = require('../services/runnerClient')
const { runJob } = require('../judge/runner/job')
const gates = require('../gates/hldPassed')
const User = require('../models/User')

const servers = useDatabase()
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lld-compile-'))
after(() => fs.rmSync(DIR, { recursive: true, force: true }))
before(() => Promise.all([LldSubmission.init(), LldPassed.init(), gates.HldPassed.init()]))
beforeEach(() => Promise.all([LldSubmission.deleteMany({}), LldPassed.deleteMany({}), gates.HldPassed.deleteMany({})]))

const SLUG = 'amazon-stock'
const SERVER = '#include "katta.h"\nusing namespace katta;\nvoid setup(Router& app) { app.get("/", []() -> Json { return 1; }); }\n'
let cacheNumber = 0
const service = (options) => createCompileService({ cacheDir: path.join(DIR, `cache${++cacheNumber}`), ...options })
const one = (text) => ({ files: { 'srv.cpp': text }, parts: ['srv.cpp'] })

// ---- the service ------------------------------------------------------------------------------------------------------

test('the cache: the same files compile once, other files or parts again; a time out is not kept', async () => {
  let compiles = 0
  let timedOut = false
  const compile = async ({ parts }) => { compiles++; return timedOut ? { ok: false, timedOut, errors: [] } : { ok: true, programs: Object.fromEntries(parts.map((p) => [p, { hash: 'h', wasm: 'AA', lines: {} }])) } }
  const cacheDir = path.join(DIR, 'shared')
  const run = createCompileService({ cacheDir, compile, library: 'one' })
  const job = { files: { 'a.cpp': 'x', 'b.h': 'y' }, parts: ['a.cpp'] }
  assert.deepEqual([(await run({ ...job, cachedOnly: true })).missing, compiles], [true, 0])
  assert.equal((await run(job)).cached, false)
  assert.equal((await run({ files: { 'b.h': 'y', 'a.cpp': 'x' }, parts: ['a.cpp', 'a.cpp'] })).cached, true)
  assert.equal((await run({ ...job, cachedOnly: true })).ok, true)
  assert.equal(compiles, 1)
  assert.equal((await run({ ...job, files: { ...job.files, 'b.h': 'z' } })).cached, false)
  // Why another library: a new katta.h, harness, flag or compiler must never meet an old program
  assert.equal((await createCompileService({ cacheDir, compile, library: 'two' })(job)).cached, false)
  timedOut = true
  for (let i = 0; i < 2; i++) assert.equal((await run(one('slow'))).cached, false)
  assert.deepEqual(await run({ files: { 'a.cpp': 'x' }, parts: ['../b.cpp'] }), { bad: true })
  assert.deepEqual(await run({ files: { 'a.cpp': 1 }, parts: ['a.cpp'] }), { bad: true })
})

test('the cache keeps its size, the least used goes first, and a broken entry is made again', async () => {
  const cacheDir = path.join(DIR, 'small')
  const compile = async () => ({ ok: true, programs: { 'srv.cpp': { hash: 'h', wasm: 'A'.repeat(1000), lines: {} } } })
  const run = createCompileService({ cacheDir, compile, library: 'x', maxBytes: 2500 })
  const wait = () => new Promise((r) => setTimeout(r, 15))
  for (const text of ['a', 'b']) { await run(one(text)); await wait() }
  await run(one('a'))
  await wait()
  await run(one('c'))
  assert.deepEqual([(await run({ ...one('a'), cachedOnly: true })).cached, (await run({ ...one('b'), cachedOnly: true })).missing], [true, true])
  for (const name of fs.readdirSync(cacheDir)) fs.writeFileSync(path.join(cacheDir, name), '{"ok":tr')
  assert.equal((await run(one('a'))).cached, false)
})

test('programs too large for the runner are an error the reader can read', async () => {
  const run = service({ library: 'x', compile: async () => ({ ok: true, programs: { 'srv.cpp': { hash: 'h', wasm: 'A'.repeat(4e6), lines: {} } } }) })
  assert.match((await run(one('a'))).errors[0].message, /too large/)
})

// Why a folder of our own: other test files compile at the same time
before(() => { process.env.TMPDIR = DIR })

test('hostile code: every one ends with an error, leaves no folder, and a good file still compiles', { skip }, async () => {
  // Why a short time: two of them only end with it
  const run = service({ compile: (job) => compileDesign({ ...job, timeoutMs: 8000 }) })
  const folders = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('katta-cpp-')).length
  const before = folders()
  const cases = {
    'includes itself': '#include "srv.cpp"\n',
    'endless templates': 'template <int N> struct A { using T = typename A<N + 1>::T; };\nA<0>::T x;\n',
    'megabytes of errors': '#define E1(x) x x x x x x x x\n#define E2(x) E1(E1(E1(x)))\n#define E3(x) E2(E2(x))\nE3(foo;)\n',
    'runs at compile time without end': 'consteval int f() { long long n = 1; while (n > 0) n = n % 7 + 1; return 1; }\nint x = f();\n',
  }
  const answers = await Promise.all(Object.entries(cases).map(async ([what, text]) => [what, await run(one(text))]))
  for (const [what, answer] of answers) {
    assert.equal(answer.ok, false, what)
    assert.ok(answer.errors.length >= 1 && answer.errors.length <= 20 && answer.errors.every((e) => e.message.length <= 500), what)
  }
  assert.equal((await run(one(SERVER))).ok, true)
  assert.equal(folders(), before)
})

test('a compile ends at its time, and when the one who asked is gone', { skip }, async () => {
  // 2^25 templates: half a minute and more
  const slow = one('template <int A, int B> struct F { static constexpr int v = F<A - 1, B * 2>::v + F<A - 1, B * 2 + 1>::v; };\ntemplate <int B> struct F<0, B> { static constexpr int v = 1; };\nint x = F<25, 0>::v;\n')
  const late = await compileDesign({ ...slow, timeoutMs: 100 })
  assert.equal(late.timedOut, true)
  assert.match(late.errors[0].message, /took longer than/)
  const gone = new AbortController()
  setTimeout(() => gone.abort(), 100)
  await assert.rejects(compileDesign({ ...slow, signal: gone.signal }), /aborted/)
})

// ---- the route --------------------------------------------------------------------------------------------------------

const made = { status: 'done', result: { ok: true, programs: { 'srv.cpp': { hash: 'h', wasm: 'AA', lines: {} } }, cached: false } }
const app = async ({ languages = ['python', 'cpp'], compilerSocket = 'compiler', compilerRunner = async () => made, limit, ...more } = {}) => {
  const clock = { t: Date.UTC(2026, 11, 26) }
  const lldSubmit = createLldSubmit({ instances: ['runner'], now: () => clock.t, log: () => {}, languages, compilerSocket, compilerRunner, limit, ...more })
  return { url: await serveApp(servers, { lldSubmit }), clock, queue: lldSubmit.queue }
}
const BODY = { language: 'cpp', ...one(SERVER) }
const compileAt = (url, { body = BODY, cookie, slug = SLUG } = {}) => fetch(`${url}/v1/problems/${slug}/lld/compile`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) }, body: JSON.stringify(body) })
const languagesAt = async (url) => (await (await fetch(`${url}/v1/lld/languages`)).json()).languages

test('the switch: C++ is there only when it is on and its service is installed; Submit follows it', async () => {
  assert.deepEqual([languagesOf(), languagesOf('python'), languagesOf('cpp'), languagesOf(' python , cpp ,java')], [['python'], ['python'], ['python', 'cpp'], ['python', 'cpp']])
  for (const off of [{ languages: ['python'] }, { compilerSocket: null }]) {
    const { url } = await app(off)
    assert.deepEqual(await languagesAt(url), ['python'])
    const res = await compileAt(url)
    assert.deepEqual([res.status, await res.json()], [503, { error: 'language_off' }])
    const cookie = await signIn(url)
    const sent = await call(url, 'POST', `/problems/${SLUG}/lld/submissions`, { cookie, body: { language: 'cpp' } })
    assert.deepEqual([sent.status, await sent.json()], [400, { error: 'language_off' }])
  }
  const { url } = await app()
  assert.deepEqual(await languagesAt(url), ['python', 'cpp'])
  assert.deepEqual(await (await compileAt(url)).json(), { ok: true, programs: made.result.programs })
})

test('the route refuses what is no design, before it reaches the service', async () => {
  let asked = 0
  const { url } = await app({ compilerRunner: async () => { asked++; return made } })
  assert.equal((await compileAt(url, { slug: 'nope' })).status, 404)
  for (const body of [{}, { ...BODY, language: 'python' }, { ...BODY, files: { '../x.cpp': '' } }, { ...BODY, files: { 'srv.cpp': '', 'a.sql': '' } }, { ...BODY, parts: [] },
    { ...BODY, parts: ['constructor.cpp'] }, { ...BODY, parts: 'srv.cpp' }, { ...BODY, files: { 'srv.cpp': 'x'.repeat(65 * 1024) } }]) {
    assert.equal((await compileAt(url, { body })).status, 400, JSON.stringify(body).slice(0, 80))
  }
  assert.equal(asked, 0)
})

test('limits: ten a minute, an hour\'s limit only without an account, cached ones free', async () => {
  let cached = false
  const compilerRunner = async (socket, { job }) => (cached ? { ...made, result: { ...made.result, cached } } : job.cachedOnly ? { status: 'done', result: { missing: true } } : made)
  const { url, clock } = await app({ compilerRunner, limit: { compile: { perMinute: 2, perHour: 3 } } })
  const statuses = async (n, more) => { const out = []; for (let i = 0; i < n; i++) out.push((await compileAt(url, more)).status); return out }
  // Why first: what comes from the cache is given back and must leave the whole limit
  cached = true
  assert.deepEqual(await statuses(4), [200, 200, 200, 200])
  cached = false
  assert.deepEqual(await statuses(3), [200, 200, 429])
  assert.ok(Number((await compileAt(url)).headers.get('retry-after')) > 0)
  cached = true
  assert.deepEqual(await statuses(1), [200])
  cached = false
  clock.t += 61_000
  assert.deepEqual(await statuses(2), [200, 429])
  const cookie = await signIn(url)
  assert.deepEqual(await statuses(3, { cookie }), [200, 200, 429])
  clock.t += 61_000
  assert.deepEqual(await statuses(2, { cookie }), [200, 200])
})

test('one compile at a time, ten waiting, then busy; a service that is away is busy too and costs nothing', async () => {
  let open
  let running = 0
  let most = 0
  const gate = new Promise((r) => { open = r })
  const { url } = await app({ compilerRunner: async () => { most = Math.max(most, ++running); await gate; running--; return made }, limit: { compile: { perMinute: 100, perHour: 100 } } })
  const all = Array.from({ length: 12 }, () => compileAt(url))
  const refused = await Promise.race(all)
  assert.deepEqual([refused.status, await refused.json(), refused.headers.get('retry-after')], [503, { error: 'compiler_busy' }, '5'])
  open()
  assert.deepEqual((await Promise.all(all)).map((r) => r.status).sort(), [...Array(11).fill(200), 503])
  assert.equal(most, 1)
  let tries = 0
  const away = await app({ compilerRunner: async () => { tries++; throw Object.assign(new Error('x'), { code: 'ENOENT' }) }, limit: { compile: { perMinute: 1 } } })
  assert.deepEqual([(await compileAt(away.url)).status, (await compileAt(away.url)).status, tries], [503, 503, 2])
})

// ---- a Submit ---------------------------------------------------------------------------------------------------------

const { design } = loadDesigns(SLUG, { root: path.join(__dirname, '../../content/problems2') })
const CPP = design('correct/sql-stock-lock@cpp')
// The body a page sends: the drawing, and each part's name as its file is called
const bodyOf = ({ canvas, files }) => ({
  language: 'cpp', files, drawing: { ...canvas, parts: canvas.parts.map(({ file, ...p }) => p) },
  names: Object.fromEntries(canvas.parts.filter((p) => p.kind !== 'client').map((p) => [p.id, p.id])),
})
async function submitAt({ url, queue }, body = bodyOf(CPP)) {
  const cookie = await signIn(url)
  const userId = (await User.findOne({}, { _id: 1 }).lean())._id
  await gates.recordPassed({ userId, problem: SLUG, drawingHash: gates.hashDrawing(body.drawing), testsVersion: 3, passedAt: new Date() })
  const res = await call(url, 'POST', `/problems/${SLUG}/lld/submissions`, { cookie, body })
  const sent = await res.json()
  assert.equal(res.status, 202, JSON.stringify(sent))
  assert.equal(sent.submission.language, 'cpp')
  await queue.idle()
  return (await call(url, 'GET', `/problems/${SLUG}/lld/submissions/${sent.submission.id}`, { cookie })).json()
}

test('a Submit in C++ through a real service and a real runner is Accepted', { skip }, async () => {
  const sockets = { compiler: path.join(DIR, 'c'), runner: path.join(DIR, 'r') }
  const running = [createRunnerServer({ socketPath: sockets.compiler, run: service() }), createRunnerServer({ socketPath: sockets.runner, run: runJob })]
  await Promise.all(running.map((s) => s.listen()))
  try {
    const out = await submitAt(await app({ compilerSocket: sockets.compiler, compilerRunner: callRunner, instances: [sockets.runner] }))
    assert.deepEqual([out.submission.verdict, out.submission.passed], ['Accepted', true], JSON.stringify(out.result?.errors))
  } finally {
    await Promise.all(running.map((s) => s.close()))
  }
})

test('a Submit that does not compile ends as Compile Error with the line, and no runner is asked', { skip }, async () => {
  const run = service()
  let judged = 0
  const broken = { ...CPP, files: { ...CPP.files, 'stock_server.cpp': CPP.files['stock_server.cpp'].replace('int left =', 'int left = "a" +') } }
  assert.notEqual(broken.files['stock_server.cpp'], CPP.files['stock_server.cpp'])
  const out = await submitAt(await app({ runner: async () => { judged++ }, compilerRunner: async (s, { job }) => ({ status: 'done', result: await run(job) }) }), bodyOf(broken))
  assert.deepEqual([out.submission.verdict, out.result.stage, judged], ['Compile Error', 'build', 0])
  assert.equal(out.result.errors[0].file, 'stock_server.cpp')
  assert.ok(out.result.errors[0].line > 1)
})

test('a service that stays away ends a Submit as Judge Error, never as the reader\'s mistake', async () => {
  const made = await app({ compilerRunner: async () => { throw new Error('away') }, runner: async () => assert.fail('no program, no run'), failedRetryMs: 1 })
  const cookie = await signIn(made.url)
  const userId = (await User.findOne({}, { _id: 1 }).lean())._id
  const body = bodyOf(CPP)
  await gates.recordPassed({ userId, problem: SLUG, drawingHash: gates.hashDrawing(body.drawing), testsVersion: 3, passedAt: new Date() })
  const { submission } = await (await call(made.url, 'POST', `/problems/${SLUG}/lld/submissions`, { cookie, body })).json()
  let row
  for (let i = 0; i < 100 && row?.status !== 'done'; i++) {
    made.clock.t += 10
    await made.queue.kick()
    await made.queue.idle()
    row = await LldSubmission.findById(submission.id).lean()
  }
  assert.equal(row.verdict, 'Judge Error')
})

test('a Submit is compiled before the Runs that wait', async () => {
  const { createCompiler } = require('../judge2/lld/submit/compiler')
  const order = []
  const compiler = createCompiler({ socket: 's', runner: async (s, { job }) => { order.push(Object.keys(job.files)[0]); await new Promise((r) => setTimeout(r, 5)); return made } })
  await Promise.all([compiler.compile(one('')), compiler.compile({ files: { 'run.cpp': '' }, parts: [] }), compiler.compileJob(CPP)])
  assert.deepEqual(order, ['srv.cpp', Object.keys(sourcesOf(CPP).files)[0], 'run.cpp'])
  assert.ok(createLldProblems().load(SLUG))
})

// ---- the unit ---------------------------------------------------------------------------------------------------------

// Intent: a line lost from the unit would open a wall quietly; CI attacks the running unit (compiler/wallCheck.js), this names the line
test('the unit: an empty file system with only these holes, no network, and every wall of the runner', () => {
  const unit = (name) => fs.readFileSync(path.join(__dirname, '..', '..', 'ops', name), 'utf8').split('\n').filter((l) => /^[A-Za-z]+=/.test(l))
  const ours = unit('syscode-judge-compiler.service')
  const of = (key) => ours.filter((l) => l.startsWith(`${key}=`)).map((l) => l.slice(key.length + 1))
  assert.deepEqual(of('TemporaryFileSystem'), ['/:ro', '/tmp:rw,size=64M,mode=1777'])
  assert.deepEqual(of('BindReadOnlyPaths'), ['/usr', '-/lib', '-/lib64', '/var/lib/prototype-syscode/cpp', '/opt/prototype-syscode/backend/compiler', '/opt/prototype-syscode/backend/judge2/lld/cpp', '/opt/prototype-syscode/backend/judge/runner'])
  assert.deepEqual(of('BindPaths'), ['/run/syscode-judge-compiler', '/var/cache/syscode-judge-compiler'])
  assert.deepEqual([of('PrivateNetwork'), of('MemoryMax'), of('EnvironmentFile')], [['yes'], ['400M'], []])
  // it would bring the server's files back (the unit says why)
  assert.deepEqual(of('ProtectSystem'), [])
  // the runner's walls, but for what names, sizes or places a unit, and the line above
  const own = /^(ProtectSystem|Description|After|Type|ExecStart|User|Group|UMask|Environment|RuntimeDirectory|RuntimeDirectoryMode|MemoryMax|MemorySwapMax|CPUQuota|TasksMax|LimitFSIZE|Restart|RestartSec|PrivateTmp|InaccessiblePaths|ReadOnlyPaths|WantedBy)=/
  assert.deepEqual(unit('syscode-judge-runner@.service').filter((l) => !own.test(l) && !ours.includes(l)), [])
})
