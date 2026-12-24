// The judge-runner with JUDGE_CHILD=1: each job in a process of its own, and syscode's unit file that turns it on. The
// whole path uses the real entry point over its socket; the failure cases use stand-in child files.
const test = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { runJobInChild, CHILD_FLAGS } = require('../judge/runner/childJob')
const { createRunnerServer } = require('../judge/runner/server')
const { callRunner } = require('../services/runnerClient')
const limits = require('../judge2/lld/submit/limits')
const { createLldProblems } = require('../judge2/lld/submit/problems')
const { loadDesigns } = require('../judge2/lld/calibrate/designs')

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lld-child-'))
test.after(() => fs.rmSync(DIR, { recursive: true, force: true }))
const file = (name, body) => {
  const f = path.join(DIR, `${name}.js`)
  fs.writeFileSync(f, `${body}\n`)
  return f
}
// a stand-in child, to reach the parent's limits without a slow or broken design
const fake = (name, body) => file(name, `process.once('message', () => { ${body} })`)
const answer = (result) => `process.send({ t: 'result', result: ${result} }, () => process.exit(0))`
const LLD = { kind: 'lld' }
const FAILED = { stage: 'judge_error' }
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const until = async (fn) => {
  for (let i = 0; i < 500 && !fn(); i += 1) await new Promise((r) => setTimeout(r, 10))
  assert.ok(fn())
}

// the real entry point, with a preload that writes down every process it forks
async function startRunner(name, env) {
  const forks = path.join(DIR, `${name}.forks`)
  fs.writeFileSync(forks, '')
  const preload = file(`${name}-preload`, `
    const cp = require('node:child_process'); const fork = cp.fork
    cp.fork = (...a) => { const c = fork(...a); require('node:fs').appendFileSync(${JSON.stringify(forks)}, c.pid + '\\n'); return c }`)
  const socketPath = path.join(DIR, `${name}.sock`)
  const proc = spawn(process.execPath, ['--require', preload, path.join(__dirname, '..', 'judge', 'runner', 'main.js')],
    { env: { JUDGE_SOCKET: socketPath, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  let printed = ''
  proc.stdout.on('data', (d) => { printed += d })
  proc.stderr.on('data', (d) => { printed += d })
  const exited = new Promise((r) => proc.on('exit', r))
  await until(() => printed.includes('listening'))
  return {
    proc, exited, printed: () => printed,
    pids: () => fs.readFileSync(forks, 'utf8').split('\n').filter(Boolean).map(Number),
    ask: (attempt, job) => callRunner(socketPath, { attempt, job }, { timeoutMs: 120000 }),
  }
}

// Intent: the whole path: a right and a wrong design judged one after the other, each in its own process, gone before the answer
test('child mode through the socket: correct then wrong, busy meanwhile, one process per job that has exited', async (t) => {
  const problem = createLldProblems().load('rate-limiter')
  const designs = loadDesigns('rate-limiter', { root: path.join(__dirname, '..', '..', 'content', 'problems2') })
  const job = (name) => ({ kind: 'lld', data: problem.data, ...designs.design(name) })
  const runner = await startRunner('on', { JUDGE_CHILD: '1' })
  t.after(() => runner.proc.kill('SIGKILL'))
  const first = runner.ask('a1', job(`correct/${designs.listed('correct')[0]}`))
  await until(() => runner.pids().length === 1)
  assert.deepEqual(await runner.ask('a2', LLD), { status: 'busy' })
  const right = await first
  assert.deepEqual([right.attempt, right.result.verdict], ['a1', 'Accepted'])
  assert.equal(alive(runner.pids()[0]), false)
  const wrong = await runner.ask('a3', job(`wrong/${designs.listed('wrong')[0]}`))
  assert.equal(typeof wrong.result.verdict, 'string')
  assert.notEqual(wrong.result.verdict, 'Accepted')
  assert.deepEqual([runner.pids().length, runner.pids().map(alive)], [2, [false, false]])
  // Why: nothing of a job may reach the journal
  assert.equal(runner.printed().trim().split('\n').length, 1)

  // Why in the same runner: SIGTERM in mid-job must end the child too, or a deploy leaves it running
  const cut = runner.ask('a4', job(`correct/${designs.listed('correct')[0]}`))
  await until(() => runner.pids().length === 3)
  runner.proc.kill('SIGTERM')
  assert.deepEqual((await cut).result, FAILED)
  assert.equal(await runner.exited, 0)
  assert.equal(alive(runner.pids()[2]), false)
})

// Intent: the setting is off unless it is exactly 1, so the other deployment's runner starts no process as before
test('without JUDGE_CHILD=1 no child process is started', async (t) => {
  for (const [name, env] of [['unset', {}], ['word', { JUDGE_CHILD: 'true' }]]) {
    const runner = await startRunner(name, env)
    t.after(() => runner.proc.kill('SIGKILL'))
    assert.deepEqual((await runner.ask('a', LLD)).result, { stage: 'bad_job' })
    assert.deepEqual(runner.pids(), [])
    runner.proc.kill('SIGTERM')
    await runner.exited
  }
})

// Intent: reader code that reached the child finds no setting and can print nowhere
test('the child gets an empty environment, only the small-memory flags and no output', async () => {
  process.env.LLD_TEST_SECRET = 'x'
  const probe = fake('probe', `const fs = require('node:fs'); ${answer(`{ stage: 'probe', secret: process.env.LLD_TEST_SECRET ?? null,
    home: process.env.HOME ?? null, flags: process.execArgv, devNull: [1, 2].every((fd) => fs.fstatSync(fd).isCharacterDevice()) }`)}`)
  assert.deepEqual(await runJobInChild(LLD, { childFile: probe }), { stage: 'probe', secret: null, home: null, flags: [...CHILD_FLAGS], devNull: true })
  delete process.env.LLD_TEST_SECRET
})

// Intent: a failure of ours is never a pass, and the runner takes the next job
test('a child that crashes, is killed, says nonsense or never answers is a judge error', async () => {
  const bodies = {
    crash: "throw new Error('x')",
    killed: "process.kill(process.pid, 'SIGKILL')",
    silent: 'process.exit(0)',
    shape: "process.send({ t: 'result', result: 'Accepted' })",
    word: "process.send('Accepted')",
  }
  for (const [name, body] of Object.entries(bodies)) assert.deepEqual(await runJobInChild(LLD, { childFile: fake(name, body) }), FAILED, name)
  assert.deepEqual(await runJobInChild(LLD, { childFile: fake('hang', 'setInterval(() => {}, 1000)'), limitMs: 200 }), FAILED)
  assert.deepEqual(await runJobInChild(LLD, { childFile: fake('next', answer("{ stage: 'next' }")) }), { stage: 'next' })
})

// Intent: an answered child that stays alive would keep the memory
test('a child that does not exit after its answer is killed, and the answer stands', async () => {
  const pidFile = path.join(DIR, 'stay.pid')
  const stay = fake('stay', `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    process.on('disconnect', () => {}); process.send({ t: 'result', result: { stage: 'kept' } }); setInterval(() => {}, 1000)`)
  assert.deepEqual(await runJobInChild(LLD, { childFile: stay, graceMs: 100 }), { stage: 'kept' })
  assert.equal(alive(Number(fs.readFileSync(pidFile, 'utf8'))), false)
})

// Intent: an answer that came in time is kept, though the parent's limit passes before the child has gone
test('the parent\'s limit does not replace an answer that already arrived', async () => {
  const late = fake('late', "process.on('disconnect', () => {}); process.send({ t: 'result', result: { stage: 'in-time' } }); setInterval(() => {}, 1000)")
  assert.deepEqual(await runJobInChild(LLD, { childFile: late, limitMs: 1500, graceMs: 2500 }), { stage: 'in-time' })
})

// Intent: a caller that went away (an account deletion) frees the slot and the memory at once
test('abort kills the child, and the runner is busy until it has exited', async () => {
  const pidFile = path.join(DIR, 'wait.pid')
  const wait = fake('wait', `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`)
  const socketPath = path.join(DIR, 'abort.sock')
  const server = createRunnerServer({ socketPath, run: (job, o) => runJobInChild(job, { ...o, childFile: wait }) })
  await server.listen()
  try {
    let abort
    const call = callRunner(socketPath, { attempt: 'a', job: LLD }, { timeoutMs: 20000, register: (fn) => { abort = fn } })
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'))
    abort()
    await assert.rejects(call, /runner_aborted/)
    await until(() => !server.isBusy())
    assert.equal(alive(Number(fs.readFileSync(pidFile, 'utf8'))), false)
  } finally {
    await server.close()
  }
})

// Intent: the backstops decide first and the API still gets an answer
test('the parent\'s limit is above both backstops and below the API\'s timeout', () => {
  assert.ok(limits.LOAD_BACKSTOP_MS + limits.BACKSTOP_MS < limits.CHILD_LIMIT_MS)
  assert.ok(limits.CHILD_LIMIT_MS + limits.CHILD_GRACE_MS < limits.RUNNER_TIMEOUT_MS)
})

// --- the unit ---------------------------------------------------------------------------------------------------------

const unit = (name) => fs.readFileSync(path.join(__dirname, '..', '..', 'ops', name), 'utf8')
const directives = (text) => text.split('\n').filter((l) => /^[A-Za-z]+=/.test(l))

// Intent: a sandbox line added to or removed from one unit must reach the other in the same review
test('syscode\'s unit has every directive of the other runner unit, and only the listed differences', () => {
  const theirs = directives(unit('judge-runner@.service'))
  const ours = directives(unit('syscode-judge-runner@.service'))
  // Why these keys may differ: they name the deployment or size it
  const own = /^(Description|ExecStart|User|Group|RuntimeDirectory|MemoryMax)=/
  assert.deepEqual(theirs.filter((l) => !own.test(l) && !ours.includes(l)), [])
  assert.deepEqual(ours.filter((l) => !theirs.includes(l)).sort(), [
    'CPUWeight=20',
    'Description=syscode judge runner instance %i (runs reader code in a sandbox)',
    'Environment=JUDGE_CHILD=1',
    'Environment=JUDGE_SOCKET=/run/syscode-judge-runner/%i/sock',
    'ExecStart=/usr/bin/node /opt/prototype-syscode/backend/judge/runner/main.js %i',
    'Group=syscode-judge-socket',
    'LimitCORE=0',
    'MemoryMax=640M',
    'OOMPolicy=continue',
    'RuntimeDirectory=syscode-judge-runner/%i',
    'Slice=system.slice',
    'User=syscode-judge-runner',
  ])
})

// Intent: installing syscode's runner must never touch the other deployment's
test('syscode\'s unit names nothing of the other runner', () => {
  assert.doesNotMatch(unit('syscode-judge-runner@.service'), /(?<!syscode-)judge-(runner@|socket)|\/run\/judge-runner|prototype-(katta|renovate)/)
})
