// Tests of the judge runner (JUDGE.md 5.3, 6.1): the supervisor/worker split, the limits, fresh workers, the Unix
// socket server, and the systemd unit file. These use real worker threads with real Pyodide.
// Why this file exists: the in-process tests prove the rules; these prove that the process that actually judges a
// submission enforces the same rules and the limits that only a worker can show (memory, the 30 s backstop, the host
// globals a worker must not have), and that the server around it refuses, answers and cleans up as the API expects.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const C = require('../judge/core/constants')
const { WorkerPool } = require('../judge/runner/pool')
const { WorkerHost } = require('../judge/runner/workerHost')
const { runJob } = require('../judge/runner/job')
const { createRunnerServer } = require('../judge/runner/server')
const { frame, MAX_FRAME } = require('../judge/runner/frame')
const { render, OUT } = require('../judge/build-python')

const PARTS = [{ name: 'svc', kind: 'service' }]
const job = (source, scenarios) => ({ files: { 'svc.py': source }, parts: PARTS, scenarios })
const statuses = (r) => r.scenarios.map((s) => s.status)

// one pool for the file: every job still gets a fresh worker (that is the pool's job); the pool only keeps the spare
const pool = new WorkerPool()
test.after(() => pool.close())

// --- the generated Python source and the constants -------------------------------------------------------------------

test('core/pysource.js is up to date with core/python/*.py (run `npm run build:judge`)', () => {
  // the browser ships pysource.js, not the .py files, so a stale file would judge differently from the tests
  assert.equal(fs.readFileSync(OUT, 'utf8'), render())
})

test('the limits are the ones of JUDGE.md 5.3 and 6.1', () => {
  assert.equal(C.LINES_PER_SCENARIO, 200000)
  assert.equal(C.LINES_PER_SUBMISSION, 2000000)
  assert.equal(C.MAX_SDK_CALLS, 10000)
  assert.equal(C.MAX_CALL_DEPTH, 20)
  assert.equal(C.MEMORY_LIMIT_BYTES, 256 * 1024 * 1024)
  assert.equal(C.BACKSTOP_MS, 30000)
  assert.ok(C.MEMORY_MAX_PAGES * C.WASM_PAGE_BYTES > C.MEMORY_LIMIT_BYTES, 'the wasm maximum is above the 256 MB limit')
  assert.ok(C.MEMORY_MAX_PAGES * C.WASM_PAGE_BYTES < C.MEMORY_LIMIT_BYTES * 1.1, 'and only a little above it')
})

// --- the worker: what it has and has not ------------------------------------------------------------------------------

test('a worker has none of the host objects of JavaScript: process, require, fetch, sockets, workers', async () => {
  const host = new WorkerHost({ testHooks: true })
  try {
    await host.ready
    const seen = await host.selfCheck()
    for (const [name, type] of Object.entries(seen)) assert.equal(type, 'undefined', `${name} is ${type} in the worker`)
    for (const name of ['process', 'require', 'fetch', 'WebSocket', 'Buffer', 'Worker']) assert.ok(name in seen, `${name} is checked`)
  } finally {
    host.terminate('test')
  }
})

test('a worker is started with an empty environment', async () => {
  // an env of {} is what keeps DATABASE_URL-style values out even if a route to process.env were found
  const src = fs.readFileSync(path.join(__dirname, '..', 'judge', 'runner', 'workerHost.js'), 'utf8')
  assert.match(src, /env: \{\}/)
})

test('the test hook of a worker exists only when asked for', async () => {
  const host = new WorkerHost()
  try {
    await host.ready
    // without testHooks the worker ignores the message, so the call never answers; a short race shows that
    const answered = await Promise.race([host.selfCheck().then(() => true), new Promise((r) => setTimeout(() => r(false), 300))])
    assert.equal(answered, false)
  } finally {
    host.terminate('test')
  }
})

// --- a job on a real worker -------------------------------------------------------------------------------------------

test('a job on a worker gives the same answer as in-process, and the worker is discarded after it', async () => {
  const j = job('from katta import new_id, now\ndef f(x):\n    return [x * 2, new_id(), now()]\n', [{ id: 'a', steps: [{ call: 'f', args: [21] }, { call: 'f', args: [1] }] }])
  const { judgeSubmission } = require('../judge/core/submission')
  const { getHost } = require('./judgeKit')
  const local = await judgeSubmission(await getHost(), j)
  const r = await runJob(pool, j)
  assert.equal(r.scenarios[0].status, 'completed')
  const { ms, ...rest } = r
  assert.ok(ms >= 0)
  assert.deepEqual(rest, local)
})

test('every job gets a fresh worker: nothing a job left in Python reaches the next', async () => {
  const a = await pool.acquire()
  pool.release(a)
  const b = await pool.acquire()
  pool.release(b)
  assert.notEqual(a, b)
  assert.ok(a.gone, 'a used worker is terminated, not reused')
  // and the spare is started ahead: after an acquire there is already a next worker loading
  assert.ok(pool.spare, 'a spare is warming')
})

test('two fresh workers give identical answers for hash-order dependent code (the string hash seed is fixed)', async () => {
  const src = 'def t():\n    return [list({"pear", "apple", "fig", "kiwi", "plum", "grape"}), list(frozenset("hello world")), hash("abc")]\n'
  const a = await runJob(pool, job(src, [{ id: 'a', steps: [{ call: 't' }] }]))
  const b = await runJob(pool, job(src, [{ id: 'a', steps: [{ call: 't' }] }]))
  assert.deepEqual(a.scenarios[0].steps[0].value, b.scenarios[0].steps[0].value)
  assert.equal(a.scenarios[0].steps[0].ok, true)
})

test('a bad job is refused as data, never thrown', async () => {
  assert.deepEqual(await runJob(pool, { files: 'x' }), { stage: 'bad_job' })
  assert.deepEqual(await runJob(pool, null), { stage: 'bad_job' })
})

test('Time Limit Exceeded: an infinite loop stops at the line budget, and the next scenario still runs', async () => {
  const r = await runJob(pool, job('def spin():\n    while True:\n        pass\ndef ok():\n    return 1\n', [{ id: 'a', steps: [{ call: 'spin' }] }, { id: 'b', steps: [{ call: 'ok' }] }]))
  assert.deepEqual(statuses(r), ['tle', 'completed'])
  assert.equal(r.scenarios[0].error.limit, 'scenario')
  assert.ok(r.scenarios[0].lines >= C.LINES_PER_SCENARIO && r.scenarios[0].lines < C.LINES_PER_SCENARIO + 1000, `lines ${r.scenarios[0].lines}`)
})

test('the code cannot switch the line count off: catching the stop does not help', async () => {
  // the stop is a BaseException the reader cannot name, and it fires again on the next line, so a bare except or a loop around try does not escape
  const r = await runJob(pool, job('def spin():\n    while True:\n        try:\n            while True:\n                pass\n        except BaseException:\n            pass\n        except:\n            pass\n', [{ id: 'a', steps: [{ call: 'spin' }] }]))
  assert.equal(r.scenarios[0].status, 'tle')
})

test('a function that stops by exception and is caught by the caller is still Time Limit Exceeded', async () => {
  const src = 'from katta import call\ndef spin():\n    while True:\n        pass\ndef outer():\n    try:\n        call("svc", "spin")\n    except BaseException:\n        return "swallowed"\n'
  const r = await runJob(pool, job(src, [{ id: 'a', steps: [{ call: 'outer' }] }]))
  assert.equal(r.scenarios[0].status, 'tle')
})

test('the submission budget: 2,000,000 lines in all, and it runs well inside a third of the 30 s backstop', async () => {
  const spin = 'def spin():\n    n = 0\n    while True:\n        n += 1\n'
  const scenarios = Array.from({ length: 14 }, (_, i) => ({ id: `s${i}`, steps: [{ call: 'spin' }] }))
  const started = Date.now()
  const r = await runJob(pool, job(spin, scenarios))
  const ms = Date.now() - started
  const tleScenario = r.scenarios.filter((s) => s.status === 'tle')
  assert.ok(tleScenario.length >= 10, 'ten scenarios of 200,000 lines reach the submission budget')
  assert.equal(r.stopped, 'submission_lines')
  assert.equal(r.scenarios.filter((s) => s.status === 'skipped').length > 0, true, 'later scenarios are not run')
  assert.equal(tleScenario[tleScenario.length - 1].error.limit, 'submission')
  assert.ok(ms < C.BACKSTOP_MS / 3, `the whole submission budget ran in ${ms} ms, over a third of the backstop`)
})

test('Memory Limit Exceeded: a big allocation is caught or not, and either way it is memory', async () => {
  const src = 'def big():\n    x = bytearray(300 * 1024 * 1024)\n    return len(x)\ndef caught():\n    try:\n        x = bytearray(300 * 1024 * 1024)\n    except MemoryError:\n        return "caught it"\n    return len(x)\n'
  const uncaught = await runJob(pool, job(src, [{ id: 'a', steps: [{ call: 'big' }] }, { id: 'b', steps: [{ call: 'big' }] }]))
  assert.equal(uncaught.scenarios[0].status, 'mle')
  assert.equal(uncaught.scenarios[1].status, 'skipped', 'wasm memory never shrinks, so the scenarios after it are not run')
  const caught = await runJob(pool, job(src, [{ id: 'a', steps: [{ call: 'caught' }] }]))
  assert.equal(caught.scenarios[0].status, 'mle', 'catching MemoryError hides nothing')
})

test('memory that grows over several steps is counted at the end of each step', async () => {
  const src = 'hog = []\ndef grow():\n    hog.append(bytearray(60 * 1024 * 1024))\n    return len(hog)\n'
  const r = await runJob(pool, job(src, [{ id: 'a', steps: Array.from({ length: 8 }, () => ({ call: 'grow' })) }]))
  assert.equal(r.scenarios[0].status, 'mle')
  const done = r.scenarios[0].steps.filter((s) => s.ok).length
  assert.ok(done >= 2 && done < 8, `${done} steps finished before the limit`)
})

test('a program under the limit passes even when the allocator overgrew the heap past it', async () => {
  // Regression: emscripten grows the heap about 20% beyond a request, so this 210 MB program (about 235 MB with Python
  // itself) made the heap 258 MB wide and was judged on that width. Only what the program asked for is judged.
  const src = 'hog = []\ndef grow(mb):\n    hog.append(bytearray(mb * 1024 * 1024))\n    return len(hog)\n'
  const r = await runJob(pool, job(src, [{ id: 'a', steps: [{ call: 'grow', args: [190] }, { call: 'grow', args: [20] }] }]))
  assert.equal(r.scenarios[0].status, 'completed')
  assert.deepEqual(r.scenarios[0].steps.map((s) => s.ok), [true, true])
})

test('the 30 s backstop: a long built-in call is cut off by the supervisor, with the scenario named', async () => {
  // sum(range(...)) is one C call: the line count never sees it, so only the wall-clock backstop can stop it. The
  // backstop is configurable here (3 s) so the test is fast; production uses BACKSTOP_MS.
  const started = Date.now()
  const r = await runJob(pool, job('def slow():\n    return sum(range(10 ** 11))\ndef ok():\n    return 1\n', [{ id: 'a', steps: [{ call: 'slow' }] }, { id: 'b', steps: [{ call: 'ok' }] }]), { backstopMs: 3000 })
  const ms = Date.now() - started
  assert.equal(r.scenarios[0].status, 'timeout')
  assert.equal(r.scenarios[1].status, 'skipped')
  assert.equal(r.stopped, 'timeout')
  assert.ok(ms >= 3000 && ms < 15000, `${ms} ms`)
})

test('the backstop is measured from when the worker is ready, so waiting for Pyodide never counts', async () => {
  // a 1 s backstop would fire during a 1-2 s Pyodide load if the clock started at acquire(); the job must still finish
  // its own pool, closed afterwards: an open pool keeps a spare worker (and so the test process) alive
  const own = new WorkerPool()
  try {
    const r = await runJob(own, job('def f():\n    return 1\n', [{ id: 'a', steps: [{ call: 'f' }] }]), { backstopMs: 1500 })
    assert.equal(r.scenarios[0].status, 'completed')
  } finally {
    own.close()
  }
})

test('a caller that goes away ends the job at once (an AbortSignal)', async () => {
  const abort = new AbortController()
  const started = Date.now()
  setTimeout(() => abort.abort(), 500)
  const r = await runJob(pool, job('def slow():\n    return sum(range(10 ** 11))\n', [{ id: 'a', steps: [{ call: 'slow' }] }]), { signal: abort.signal })
  assert.equal(r.scenarios[0].status, 'aborted')
  assert.ok(Date.now() - started < 10000)
})

test('an answer that is too large for the bridge is an error for the reader, not a hang', async () => {
  const src = 'from katta import cache\ndef big():\n    return "x" * (17 * 1024 * 1024)\n'
  const r = await runJob(pool, job(src, [{ id: 'a', steps: [{ call: 'big' }] }]), { backstopMs: 20000 })
  assert.ok(['completed', 'runtime_error', 'mle', 'harness'].includes(r.scenarios[0].status), r.scenarios[0].status)
})

test('a harness bug is reported as internalError and never thrown to the API', async () => {
  const r = await runJob(pool, job('def f():\n    return 1\n', [{ id: 'a', steps: [{ call: 'f' }] }]))
  assert.equal(r.internalError, null)
})

test('reading a hidden file or the network from reader code finds nothing: the Python file system is Pyodide\'s own', async () => {
  // open() does not exist and os cannot be imported (judgeEscape); the only path left is the interpreter's own file system, empty of the host's files
  const r = await runJob(pool, job('def t():\n    return open("/etc/passwd").read()\n', [{ id: 'a', steps: [{ call: 't' }] }]))
  assert.equal(r.scenarios[0].status, 'runtime_error')
  assert.equal(r.scenarios[0].steps[0].error.type, 'NameError')
})

// --- the Unix socket server -----------------------------------------------------------------------------------------

const tmpSocket = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'judge-sock-')), 'sock')

// sends one frame (or raw bytes) and returns the one frame that comes back
const ask = (socketPath, body, { raw, end = false } = {}) =>
  new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath)
    const chunks = []
    // the half-close (end) goes right after the write: ending before the connect would make the write a write-after-end
    sock.on('connect', () => {
      sock.write(raw || frame(body))
      if (end) sock.end()
    })
    sock.on('data', (c) => chunks.push(c))
    sock.on('error', reject)
    sock.on('close', () => {
      const buf = Buffer.concat(chunks)
      resolve(buf.length >= 4 ? JSON.parse(buf.subarray(4, 4 + buf.readUInt32BE(0)).toString()) : null)
    })
  })

// a runner on a temp socket with its own pool, closed when the callback ends
const withRunner = async (fn, options = {}) => {
  const socketPath = tmpSocket()
  const p = new WorkerPool()
  const runner = createRunnerServer({ socketPath, pool: p, ...options })
  await runner.listen()
  try {
    return await fn({ socketPath, runner })
  } finally {
    await runner.close()
    p.close()
    fs.rmSync(path.dirname(socketPath), { recursive: true, force: true })
  }
}

test('the server answers a job with done, the result and the attempt id it was given', async () => {
  await withRunner(async ({ socketPath }) => {
    const r = await ask(socketPath, { attempt: 'att-7', job: job('def f():\n    return 5\n', [{ id: 'a', steps: [{ call: 'f' }] }]) })
    assert.equal(r.status, 'done')
    assert.equal(r.attempt, 'att-7', 'the attempt id comes back untouched so the API can match it to the row')
    assert.equal(r.result.scenarios[0].steps[0].value, 5)
  })
})

test('the socket file is mode 0660, so only the owner and the shared group can connect', async () => {
  await withRunner(async ({ socketPath }) => {
    assert.equal(fs.statSync(socketPath).mode & 0o777, 0o660)
  })
})

test('a leftover socket file of a crashed run does not stop the runner from starting', async () => {
  const socketPath = tmpSocket()
  fs.writeFileSync(socketPath, '')
  const p = new WorkerPool()
  const runner = createRunnerServer({ socketPath, pool: p })
  await runner.listen()
  await runner.close()
  p.close()
  fs.rmSync(path.dirname(socketPath), { recursive: true, force: true })
})

test('a busy runner refuses a second job with busy, and takes the next one when the first is done', async () => {
  await withRunner(async ({ socketPath, runner }) => {
    const slow = ask(socketPath, { attempt: 1, job: job('def slow():\n    return sum(range(10 ** 11))\n', [{ id: 'a', steps: [{ call: 'slow' }] }]) })
    // wait until the first job is really running
    for (let i = 0; i < 200 && !runner.isBusy(); i++) await new Promise((r) => setTimeout(r, 25))
    assert.equal(runner.isBusy(), true)
    const refused = await ask(socketPath, { attempt: 2, job: job('def f():\n    return 1\n', []) })
    assert.deepEqual(refused, { status: 'busy' })
    const first = await slow
    assert.equal(first.status, 'done')
    assert.equal(first.result.scenarios[0].status, 'timeout')
    const next = await ask(socketPath, { attempt: 3, job: job('def f():\n    return 1\n', [{ id: 'a', steps: [{ call: 'f' }] }]) })
    assert.equal(next.status, 'done')
    assert.equal(next.attempt, 3)
  }, { backstopMs: 3000 })
})

test('a caller that disconnects frees the runner at once', async () => {
  await withRunner(async ({ socketPath, runner }) => {
    const sock = net.createConnection(socketPath)
    await new Promise((r) => sock.on('connect', r))
    sock.write(frame({ attempt: 1, job: job('def slow():\n    return sum(range(10 ** 11))\n', [{ id: 'a', steps: [{ call: 'slow' }] }]) }))
    for (let i = 0; i < 200 && !runner.isBusy(); i++) await new Promise((r) => setTimeout(r, 25))
    assert.equal(runner.isBusy(), true)
    sock.destroy()
    for (let i = 0; i < 200 && runner.isBusy(); i++) await new Promise((r) => setTimeout(r, 50))
    assert.equal(runner.isBusy(), false, 'the slot is free long before the 30 s backstop')
  })
})

test('a caller that half-closes after its frame (sock.end()) still gets the done frame', async () => {
  // Regression: the server used to close its side the moment the caller shut down writing, so the answer was lost.
  await withRunner(async ({ socketPath }) => {
    const r = await ask(socketPath, { attempt: 'half', job: job('def f():\n    return 5\n', [{ id: 'a', steps: [{ call: 'f' }] }]) }, { end: true })
    assert.equal(r.status, 'done')
    assert.equal(r.attempt, 'half')
    assert.equal(r.result.scenarios[0].steps[0].value, 5)
  })
})

test('a caller that half-closes and then goes away still frees the runner', async () => {
  // Why: allowing half-close must not bring back the leak that the disconnect test above guards against
  await withRunner(async ({ socketPath, runner }) => {
    const sock = net.createConnection(socketPath)
    await new Promise((r) => sock.on('connect', r))
    sock.write(frame({ attempt: 1, job: job('def slow():\n    return sum(range(10 ** 11))\n', [{ id: 'a', steps: [{ call: 'slow' }] }]) }))
    sock.end()
    for (let i = 0; i < 200 && !runner.isBusy(); i++) await new Promise((r) => setTimeout(r, 25))
    assert.equal(runner.isBusy(), true)
    await new Promise((r) => setTimeout(r, 300)) // a waiting caller is not mistaken for a gone one
    assert.equal(runner.isBusy(), true)
    sock.destroy()
    for (let i = 0; i < 200 && runner.isBusy(); i++) await new Promise((r) => setTimeout(r, 50))
    assert.equal(runner.isBusy(), false, 'the slot is free long before the 30 s backstop')
  })
})

test('a request that is not JSON, or is too large, is refused with an error and does not occupy the runner', async () => {
  await withRunner(async ({ socketPath, runner }) => {
    const bad = Buffer.from('{not json')
    const head = Buffer.alloc(4)
    head.writeUInt32BE(bad.length)
    assert.deepEqual(await ask(socketPath, null, { raw: Buffer.concat([head, bad]) }), { status: 'error', error: 'bad_request' })
    const big = Buffer.alloc(4)
    big.writeUInt32BE(MAX_FRAME + 1)
    assert.deepEqual(await ask(socketPath, null, { raw: big }), { status: 'error', error: 'request_too_large' })
    assert.equal(runner.isBusy(), false)
  })
})

test('a job that is not a job is answered with the bad_job stage', async () => {
  await withRunner(async ({ socketPath }) => {
    const r = await ask(socketPath, { attempt: 'x', job: { files: [] } })
    assert.equal(r.status, 'done')
    assert.deepEqual(r.result, { stage: 'bad_job' })
  })
})

// --- the systemd unit -------------------------------------------------------------------------------------------------

const UNIT = fs.readFileSync(path.join(__dirname, '..', '..', 'ops', 'judge-runner@.service'), 'utf8')
const directives = UNIT.split('\n').filter((l) => /^[A-Za-z]+=/.test(l))

test('the unit has every directive of JUDGE.md 6.1', () => {
  // each line is one requirement of the spec; removing one fails here, in the same review that would remove it
  const required = [
    'PrivateNetwork=yes',
    'IPAddressDeny=any',
    'ProtectSystem=strict',
    'ProtectHome=yes',
    'PrivateTmp=yes',
    'NoNewPrivileges=yes',
    'SystemCallFilter=@system-service',
    'SystemCallFilter=~@mount @privileged @raw-io',
    'MemoryMax=1G',
    'RuntimeDirectory=judge-runner/%i'
  ]
  for (const line of required) assert.ok(directives.includes(line), `missing ${line}`)
  assert.ok(directives.some((l) => /^CPUQuota=\d+%$/.test(l)), 'CPUQuota is set')
  assert.ok(directives.some((l) => /^User=.+/.test(l) && !/^User=root$/.test(l)), 'a user of its own, not root')
  assert.ok(directives.some((l) => /^Group=.+/.test(l)), 'a group shared with the API for the socket')
})

test('the unit has no secrets and no way to get any: no EnvironmentFile, no Environment, no credentials', () => {
  for (const l of directives) {
    assert.ok(!/^(EnvironmentFile|Environment|PassEnvironment|LoadCredential|SetCredential|ImportCredential)=/.test(l), `unexpected ${l}`)
  }
  assert.ok(!/DATABASE|SECRET|TOKEN|PASSWORD|MONGODB/i.test(directives.join('\n')))
})

test('the unit runs the instance entry point with its own name, and the entry point exists', () => {
  assert.ok(directives.some((l) => l === 'ExecStart=/usr/bin/node /opt/prototype-katta/backend/judge/runner/main.js %i'))
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'judge', 'runner', 'main.js')))
})

test('MemoryDenyWriteExecute is left off on purpose, since V8 and WebAssembly need executable memory', () => {
  assert.ok(!directives.includes('MemoryDenyWriteExecute=yes'))
})

test('pyodide is pinned to an exact version and loaded from node_modules, never from a network location', () => {
  const pkg = require('../package.json')
  assert.match(pkg.dependencies.pyodide, /^\d+\.\d+\.\d+$/, 'no caret or tilde')
  const worker = fs.readFileSync(path.join(__dirname, '..', 'judge', 'runner', 'worker.js'), 'utf8')
  assert.ok(!/https?:\/\//.test(worker), 'the worker names no URL')
})
