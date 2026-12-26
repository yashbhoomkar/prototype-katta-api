// An LLD job on the judge-runner: a fresh worker, its limits and what comes back. These use real worker threads with real Pyodide.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { runJob } = require('../judge/runner/job')
const { createRunnerServer } = require('../judge/runner/server')
const { callRunner } = require('../services/runnerClient')
const { runLldJob } = require('../judge2/lld/submit/runner/job')
const { calibrate, partOf } = require('../judge2/lld/calibrate/calibrate')
const { prepareSuite } = require('../judge2/lld/runner/suite')
const { judgeDesign } = require('../judge2/lld/runner/runner')
const { getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { PROBLEM, design, jobFor } = require('./judge2LldSubmitKit')

const WORKERS = fs.mkdtempSync(path.join(os.tmpdir(), 'lld-worker-'))
test.after(() => fs.rmSync(WORKERS, { recursive: true, force: true }))
// a stand-in worker, to reach the supervisor's limits without a slow design
const fake = (name, body) => {
  const file = path.join(WORKERS, `${name}.js`)
  fs.writeFileSync(file, `const { parentPort, workerData } = require('node:worker_threads')\n${body}\n`)
  return file
}
const READY = "parentPort.postMessage({ t: 'ready' })"

// Intent: the whole path of one job: a fresh worker judges every test and only redacted results come back
test('a job through the runner: judged in a fresh worker, hidden tests by title only', async () => {
  const out = await runJob(jobFor('wrong/check-then-insert'))
  assert.equal(out.verdict, 'Wrong Answer')
  assert.equal(out.results.length, PROBLEM.testIds.length)
  const hidden = out.results.filter((t) => t.visibility === 'hidden')
  assert.ok(hidden.some((t) => t.status === 'fail'))
  for (const t of hidden) {
    assert.deepEqual(Object.keys(t).filter((k) => !['id', 'layer', 'visibility', 'status', 'verdict', 'title', 'summary', 'why', 'endpoints'].includes(k)), [])
    assert.equal(t.summary, t.title)
    // Why: the reader must learn which rule broke, and only when it broke
    assert.equal(typeof t.why === 'string', t.status === 'fail')
  }
})

// Intent: reader code cannot reach the host, the files or the network: the sandbox refuses the import before anything runs
test('reader code that imports js, os or socket never runs', async () => {
  for (const line of ['import js', 'import os', 'import socket', 'from pyodide.code import run_js', 'import katta.world']) {
    const out = await runLldJob(jobFor('correct/sql-unique-catch', (f) => ({ ...f, 'link_server.py': `${line}\n${f['link_server.py']}` })))
    assert.equal(out.verdict, 'Compile Error', line)
    assert.equal(out.errors[0].file, 'link_server.py', line)
  }
})

// Intent: the job holds only what the judge needs
test('a job that is not whole is refused as data', async () => {
  for (const job of [{ kind: 'lld' }, { kind: 'lld', data: {}, canvas: {}, files: {} }, { kind: 'lld', data: PROBLEM.data, files: {} }]) {
    assert.deepEqual(await runJob(job), { stage: 'bad_job' })
  }
})

// Intent: the wall-clock backstop ends a run that never returns, as the reader's Time Limit Exceeded
test('a run past the backstop is stopped', async () => {
  const workerFile = fake('loop', `${READY}; for (;;) {}`)
  const out = await runLldJob(jobFor('correct/sql-unique-catch'), { backstopMs: 200, workerFile })
  assert.deepEqual([out.verdict, out.stage, out.results], ['Time Limit Exceeded', 'limit', []])
})

// Intent: a failure of ours is never a pass and never the reader's verdict
test('a worker that does not load, dies or fails is a judge error; a refused memory growth is the reader\'s limit', async () => {
  const job = jobFor('correct/sql-unique-catch')
  assert.deepEqual(await runLldJob(job, { loadMs: 200, workerFile: fake('stuck', 'for (;;) {}') }), { stage: 'judge_error' })
  assert.deepEqual(await runLldJob(job, { workerFile: fake('dies', 'process.exit(0)') }), { stage: 'judge_error' })
  assert.deepEqual(await runLldJob(job, { workerFile: fake('throws', "throw new Error('x')") }), { stage: 'judge_error' })
  assert.deepEqual(await runLldJob(job, { workerFile: fake('failed', "parentPort.postMessage({ t: 'failed', oom: false })") }), { stage: 'judge_error' })
  assert.equal((await runLldJob(job, { workerFile: fake('oom', "parentPort.postMessage({ t: 'done', oom: true, result: { verdict: 'Accepted' } })") })).verdict, 'Memory Limit Exceeded')
})

// Intent: a caller that goes away (an account deletion) frees the runner at once
test('abort stops the worker', async () => {
  const abort = new AbortController()
  const running = runLldJob(jobFor('correct/sql-unique-catch'), { signal: abort.signal, workerFile: fake('wait', `${READY}; for (;;) {}`) })
  setTimeout(() => abort.abort(), 100)
  assert.deepEqual(await running, { stage: 'judge_error' })
  assert.deepEqual(await runLldJob(jobFor('correct/sql-unique-catch'), { signal: abort.signal }), { stage: 'judge_error' })
})

// Intent: the thread has no setting of the runner's, a memory maximum and no host globals
test('the worker starts with an empty environment, the wasm memory maximum and no network globals', async () => {
  process.env.LLD_TEST_SECRET = 'x'
  const env = fake('env', "parentPort.postMessage({ t: 'done', result: { env: Object.keys(process.env) } })")
  assert.deepEqual(await runLldJob(jobFor('correct/sql-unique-catch'), { workerFile: env }), { env: [] })
  delete process.env.LLD_TEST_SECRET
  const lld = path.join(__dirname, '..', 'judge2', 'lld')
  const probe = fake('probe', `
    const { installMemoryCap } = require(${JSON.stringify(path.join(lld, 'submit/runner/memoryCap.js'))})
    const { stripHostGlobals, STRIPPED } = require(${JSON.stringify(path.join(lld, 'submit/runner/globals.js'))})
    const memory = installMemoryCap()
    const post = parentPort.postMessage.bind(parentPort)
    require(${JSON.stringify(path.join(lld, 'env/pyodideNode.js'))}).getPythonRuntime().then((runtime) => {
      stripHostGlobals()
      // Why through evalTrusted: a program that asks for more than the maximum is refused
      let refused = false
      try { runtime.evalTrusted('x = bytearray(400 * 1024 * 1024)\\n1') } catch (e) { refused = true }
      post({ t: 'done', result: { capped: memory.capped, oom: memory.oom, refused, left: STRIPPED.filter((n) => globalThis[n] !== undefined) } })
    })`)
  assert.deepEqual(await runLldJob(jobFor('correct/sql-unique-catch'), { workerFile: probe }), { capped: true, oom: true, refused: true, left: [] })
})

// Intent: a job goes through the runner's socket and back with its attempt id
test('the runner server takes an LLD job', async () => {
  const socketPath = path.join(WORKERS, 'sock')
  const server = createRunnerServer({ socketPath })
  await server.listen()
  try {
    const lld = await callRunner(socketPath, { attempt: 'a1', job: jobFor('correct/sql-unique-catch') }, { timeoutMs: 120000 })
    assert.deepEqual([lld.status, lld.attempt, lld.result.verdict], ['done', 'a1', 'Accepted'])
  } finally {
    await server.close()
  }
})

// Intent: a hidden test's values can never show in a later visible one: every visible test runs first
test('visible tests all run before any hidden one, and the results stay in suite order', async () => {
  const ran = []
  const suite = { ...prepareSuite(PROBLEM.data), problem: PROBLEM.data.problem }
  suite.tests = suite.tests.map((t) => {
    const copy = { ...t }
    // Why the title: every result is built from it, so reading it marks when the test ran
    Object.defineProperty(copy, 'title', { get: () => (ran.push(t.visibility), t.title), enumerable: true })
    return copy
  })
  const out = await judgeDesign({ ...design('correct/sql-unique-catch'), suite, runtime: await getPythonRuntime(), latency: loadLatencyTable(), include: 'all' })
  const order = ran.filter((v, i) => v !== ran[i - 1])
  assert.deepEqual(order, ['visible', 'hidden'])
  assert.deepEqual(out.results.map((r) => r.id), suite.tests.map((t) => t.id))
})

// Intent: the calibrate command's two paths agree and its expectations hold (every design is CI's step)
test('calibrate: Node and the runner\'s worker give identical results', async () => {
  const out = await calibrate('url-shortener', { only: ['correct/sql-unique-catch', 'wrong/slow-health-check'], jobs: 2 })
  assert.deepEqual(out.problems, [])
  assert.deepEqual(out.rows.map((r) => [r.name, r.verdict, r.same, r.problems]), [
    ['correct/sql-unique-catch', 'Accepted', true, []], ['wrong/slow-health-check', 'Wrong Answer', true, []],
  ])
  assert.equal(out.ok, true)
})

// Why: a design in no part would never be judged in CI, and one part with most of them makes CI slow
test('the parts of a calibration judge every design once and have equally many', () => {
  const problems = [['a', 'b', 'c', 'd', 'e'], ['f'], ['g', 'h', 'i', 'j'], ['k', 'l']]
  const parts = [1, 2, 3].map((i) => {
    let before = 0
    return problems.flatMap((names) => { const mine = partOf(names, [i, 3], before); before += names.length; return mine })
  })
  assert.deepEqual(parts.flat().sort(), problems.flat())
  assert.deepEqual(parts.map((p) => p.length), [4, 4, 4])
})
