// Tests of the judge-runner around the LLD judge: its Unix socket server, the API's client of that socket, and the systemd unit file. What a job does inside
// its worker is judge2-lld-submit-job.test.js's; here a job is a stand-in that waits, so the server's refusals and clean-up are seen without Python.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { createRunnerServer } = require('../judge/runner/server')
const { frame, MAX_FRAME } = require('../judge/runner/frame')
const { callRunner } = require('../services/runnerClient')

// --- the Unix socket server -----------------------------------------------------------------------------------------

// a short folder of its own per socket, so tests never share one and the path stays under the Unix socket length limit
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

// stands in for the judge: a job with `wait` runs until it is let go or aborted, any other answers at once with what it was given
const stand = () => {
  let release = null
  const run = (job, { signal } = {}) =>
    new Promise((resolve) => {
      if (!job.wait) return resolve({ echo: job.value })
      release = () => resolve({ echo: 'released' })
      signal.addEventListener('abort', () => resolve({ stage: 'aborted' }), { once: true })
    })
  return { run, release: () => release() }
}

// a runner on a temp socket, closed when the callback ends
const withRunner = async (fn, options = {}) => {
  const socketPath = tmpSocket()
  const judge = stand()
  const runner = createRunnerServer({ socketPath, run: judge.run, ...options })
  await runner.listen()
  try {
    return await fn({ socketPath, runner, judge })
  } finally {
    await runner.close()
    fs.rmSync(path.dirname(socketPath), { recursive: true, force: true })
  }
}
// waits for the runner to reach a state, instead of guessing how long it takes
const until = async (fn) => {
  for (let i = 0; i < 200 && !fn(); i += 1) await new Promise((r) => setTimeout(r, 10))
  assert.ok(fn())
}

// Intent: the API matches an answer to its row by the attempt id, so it must come back untouched
test('the server answers a job with done, the result and the attempt id it was given', async () => {
  await withRunner(async ({ socketPath }) => {
    assert.deepEqual(await ask(socketPath, { attempt: 'att-7', job: { value: 5 } }), { status: 'done', attempt: 'att-7', result: { echo: 5 } })
  })
})

// Intent: the socket is the one door into the runner, so only the owner and the shared group may open it
test('the socket file is mode 0660, so only the owner and the shared group can connect', async () => {
  await withRunner(async ({ socketPath }) => {
    assert.equal(fs.statSync(socketPath).mode & 0o777, 0o660)
  })
})

// Intent: a crashed run leaves its socket file, and the restart must not fail on it
test('a leftover socket file of a crashed run does not stop the runner from starting', async () => {
  const socketPath = tmpSocket()
  fs.writeFileSync(socketPath, '')
  const runner = createRunnerServer({ socketPath })
  await runner.listen()
  await runner.close()
  fs.rmSync(path.dirname(socketPath), { recursive: true, force: true })
})

// Intent: one job at a time; the queue puts a refused row back and tries again
test('a busy runner refuses a second job with busy, and takes the next one when the first is done', async () => {
  await withRunner(async ({ socketPath, runner, judge }) => {
    const slow = ask(socketPath, { attempt: 1, job: { wait: true } })
    await until(() => runner.isBusy())
    assert.deepEqual(await ask(socketPath, { attempt: 2, job: { value: 1 } }), { status: 'busy' })
    judge.release()
    assert.equal((await slow).status, 'done')
    assert.equal((await ask(socketPath, { attempt: 3, job: { value: 1 } })).attempt, 3)
  })
})

// Intent: an API that gave up (a restart, a deleted account) must not leave the only slot taken
test('a caller that disconnects frees the runner at once', async () => {
  await withRunner(async ({ socketPath, runner }) => {
    const sock = net.createConnection(socketPath)
    await new Promise((r) => sock.on('connect', r))
    sock.write(frame({ attempt: 1, job: { wait: true } }))
    await until(() => runner.isBusy())
    sock.destroy()
    await until(() => !runner.isBusy())
  })
})

// Intent: the client shuts its writing side while it waits (services/runnerClient.js); the answer must still arrive
test('a caller that half-closes after its frame (sock.end()) still gets the done frame', async () => {
  await withRunner(async ({ socketPath }) => {
    assert.deepEqual(await ask(socketPath, { attempt: 'half', job: { value: 5 } }, { end: true }), { status: 'done', attempt: 'half', result: { echo: 5 } })
  })
})

// Why 8 MB and a slow reader: the answer is then still being sent when the server next asks whether its caller is there, which once cut it off
test('a large answer to a slow caller arrives whole', async () => {
  const socketPath = tmpSocket()
  const server = createRunnerServer({ socketPath, run: async () => ({ text: 'a'.repeat(8e6) }) })
  await server.listen()
  try {
    const got = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ path: socketPath, allowHalfOpen: true })
      let size = 0
      sock.on('connect', () => sock.end(frame({ job: {} })))
      sock.once('data', (chunk) => {
        size += chunk.length
        sock.pause()
        // longer than two of the server's checks
        setTimeout(() => { sock.on('data', (c) => { size += c.length }); sock.resume() }, 500)
      })
      sock.on('error', reject)
      sock.on('close', () => resolve(size))
    })
    assert.equal(got, frame({ status: 'done', attempt: null, result: { text: 'a'.repeat(8e6) } }).length)
  } finally {
    await server.close()
  }
})

// Why: allowing half-close must not bring back the leak that the disconnect test above guards against
test('a caller that half-closes and then goes away still frees the runner', async () => {
  await withRunner(async ({ socketPath, runner }) => {
    const sock = net.createConnection(socketPath)
    await new Promise((r) => sock.on('connect', r))
    sock.write(frame({ attempt: 1, job: { wait: true } }))
    sock.end()
    await until(() => runner.isBusy())
    // a waiting caller is not mistaken for a gone one (the server checks every 200 ms)
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(runner.isBusy(), true)
    sock.destroy()
    await until(() => !runner.isBusy())
  })
})

// Intent: junk on the socket is refused and never takes the slot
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

// Intent: mid-deploy an older API may send a job this runner no longer knows; it gets an answer, not a hung lease
test('a job that is not an LLD job is answered with the bad_job stage', async () => {
  const socketPath = tmpSocket()
  const runner = createRunnerServer({ socketPath })
  await runner.listen()
  try {
    assert.deepEqual((await ask(socketPath, { attempt: 'x', job: { mode: 'submit', files: {} } })).result, { stage: 'bad_job' })
  } finally {
    await runner.close()
    fs.rmSync(path.dirname(socketPath), { recursive: true, force: true })
  }
})

// ---- the API's side of the runner's socket ----

// a socket server that does what the test says with each connection, so the client's three ways of failing and its one way of succeeding are each seen
const listen = async (t, onConnection) => {
  const socketPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'katta-sock-')), 'sock')
  const server = require('node:net').createServer({ allowHalfOpen: true }, onConnection)
  await new Promise((resolve) => server.listen(socketPath, resolve))
  t.after(() => server.close())
  return socketPath
}

// Intent: the client sends one frame and reads one frame, and tells a runner that is gone, cut off or silent from one that answered
test('callRunner reads one answer frame, and rejects on a missing socket, a cut-off answer, a hung runner and an abort', async (t) => {
  const answered = await listen(t, (sock) => {
    let got = Buffer.alloc(0)
    sock.on('data', (c) => {
      got = Buffer.concat([got, c])
      if (got.length >= 4 && got.length >= 4 + got.readUInt32BE(0)) sock.end(frame({ status: 'done', attempt: JSON.parse(got.subarray(4).toString()).attempt, result: { verdict: 'Accepted' } }))
    })
  })
  assert.deepEqual(await callRunner(answered, { attempt: 'a1', job: { x: 1 } }, { timeoutMs: 2000 }), { status: 'done', attempt: 'a1', result: { verdict: 'Accepted' } })

  await assert.rejects(() => callRunner(path.join(os.tmpdir(), 'katta-no-such-socket'), { attempt: 'a' }, { timeoutMs: 2000 }), /ENOENT|ECONNREFUSED/)
  const cutOff = await listen(t, (sock) => { sock.on('data', () => sock.end(Buffer.from([0, 0, 0, 50, 123]))) })
  await assert.rejects(() => callRunner(cutOff, { attempt: 'a' }, { timeoutMs: 2000 }), /runner_closed/)
  const silent = await listen(t, () => {})
  await assert.rejects(() => callRunner(silent, { attempt: 'a' }, { timeoutMs: 100 }), /runner_timeout/)
  let abort
  const pending = callRunner(silent, { attempt: 'a' }, { timeoutMs: 5000, register: (fn) => { abort = fn } })
  abort()
  await assert.rejects(() => pending, /runner_aborted/)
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

// Intent: the judge runs one known Python, from disk: a version that can move, or a download, would change verdicts
test('pyodide is pinned to an exact version and loaded from node_modules, never from a network location', () => {
  const pkg = require('../package.json')
  assert.match(pkg.dependencies.pyodide, /^\d+\.\d+\.\d+$/, 'no caret or tilde')
  for (const rel of ['submit/runner/worker.js', 'env/pyodideNode.js']) {
    assert.ok(!/https?:\/\//.test(fs.readFileSync(path.join(__dirname, '..', 'judge2', 'lld', rel), 'utf8')), `${rel} names no URL`)
  }
})
