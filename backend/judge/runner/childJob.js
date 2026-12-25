'use strict'
// Why this file exists: with JUDGE_CHILD=1 (main.js) each job runs in a process of its own, because a runner that judges
// in its own process keeps hundreds of MB after a Submit; a process that has exited keeps none (31 section 12.5). This is
// the side that holds the socket: it never loads Pyodide or a worker, and it believes nothing the child says without a look.
const path = require('node:path')
const childProcess = require('node:child_process')
const { isLldJob } = require('../../judge2/lld/submit/runner/job')
const limits = require('../../judge2/lld/submit/limits')

const CHILD = path.join(__dirname, 'child.js')
// Why this flag and not --liftoff-only too: measured on one CPU, the slowest correct design (yelp-waitlist) took 47 s and 196 MB
// with it alone, 75 s and 170 MB with both, 65 s and 278 MB with none; the backstop is 90 s and the unit has 640 MB. It is a
// V8 flag, so it also covers the worker thread inside the child
const CHILD_FLAGS = Object.freeze(['--optimize-for-size'])
// Why the same word as a failed worker: the API retries it once and then says Judge Error, never a pass
const FAILED = Object.freeze({ stage: 'judge_error' })
// Why short: exit and the last message can arrive in either order; this only bounds the wait when the channel stays open
const DRAIN_MS = 500

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
// Why checked: the message comes from a process that ran a stranger's code; only an answer shaped like a result goes on
const isAnswer = (m) => isObject(m) && m.t === 'result' && isObject(m.result) &&
  (typeof m.result.verdict === 'string' || typeof m.result.stage === 'string')

// Why a set: SIGTERM must end the running child (main.js), and only this file knows it
const running = new Set()
const killChildren = () => { for (const child of running) child.kill('SIGKILL') }

// Resolves like runLldJob does, and only after the child has exited: until then the runner stays busy, so two jobs'
// memory never adds up. childFile, graceMs and limitMs are injectable for tests.
function runJobInChild(job, { backstopMs, signal, childFile = CHILD, graceMs = limits.CHILD_GRACE_MS, limitMs = limits.CHILD_LIMIT_MS } = {}) {
  // Why here too: a job this runner does not know needs no process
  if (!isLldJob(job)) return Promise.resolve({ stage: 'bad_job' })
  if (signal && signal.aborted) return Promise.resolve(FAILED)
  return new Promise((resolve) => {
    let child
    try {
      child = childProcess.fork(childFile, [], {
        // Why empty: reader code that got out of the sandbox finds no setting of the runner's
        env: {},
        // Why set and not inherited: only these flags, never a debugger or preload of the parent's
        execArgv: [...CHILD_FLAGS],
        // Why all ignored: nothing the child prints (a crash dump could hold reader code) reaches the journal
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      })
    } catch {
      return resolve(FAILED)
    }
    running.add(child)
    let result = null
    let settled = false
    let graceTimer = null
    let drainTimer = null
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(limitTimer)
      clearTimeout(graceTimer)
      clearTimeout(drainTimer)
      if (signal) signal.removeEventListener('abort', fail)
      running.delete(child)
      resolve(result || FAILED)
    }
    // Why SIGKILL: reader code can ignore anything softer; 'exit' then finishes the job
    const fail = () => {
      result = FAILED
      child.kill('SIGKILL')
    }
    // Why a limit of the parent's own: the two backstops live in the child, and a child that hangs would hold the slot for ever
    const limitTimer = setTimeout(fail, limitMs)
    if (signal) signal.addEventListener('abort', fail, { once: true })
    child.on('message', (m) => {
      // Why the first only: one job, one answer
      if (result) return
      if (!isAnswer(m)) return fail()
      result = m.result
      // Why: the limit is for a child with no answer; firing during the grace time would turn a good answer into a failure
      clearTimeout(limitTimer)
      // Why: a child that answered but stays alive still holds the memory this design is meant to give back
      graceTimer = setTimeout(() => child.kill('SIGKILL'), graceMs)
    })
    child.on('exit', () => {
      // Why wait while the channel is open and nothing has arrived: a good answer may still be in the pipe
      if (result || !child.connected) return done()
      child.once('disconnect', done)
      drainTimer = setTimeout(done, DRAIN_MS)
    })
    // Why the two cases: a process that never started emits no 'exit'; any other error ends the job by killing it
    child.on('error', () => (child.pid === undefined ? done() : fail()))
    child.send({ job, backstopMs }, (err) => { if (err) fail() })
  })
}

module.exports = { runJobInChild, killChildren, CHILD_FLAGS }
