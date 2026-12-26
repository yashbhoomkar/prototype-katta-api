'use strict'
// Why this file exists: hands queued Submits to the judge-runner instances and writes what comes back. The rows are
// the queue, so a deploy or a crash loses nothing. The API process never runs reader code: it sends the job over the runner's socket.
const crypto = require('node:crypto')
const repo = require('./repo')
const { outcomeOf, judgeError, compileError } = require('./outcome')
const limits = require('./limits')
const { callRunner } = require('../../../services/runnerClient')
const { signedOutAfterWrite } = require('../../../services/accountDeletion')
const { recordSubmitDay, recordProblemSubmit, forgetSubmitDays } = require('../../../services/finalStats')

// unguessable, so a late answer of an old attempt cannot match a new one
const randomId = () => crypto.randomBytes(12).toString('hex')

// instances: runner sockets; compiler: submit/compiler.js, for C++; problems: submit/problems.js; runner, now, log and the delays are injectable for tests
function createLldQueue({
  instances, problems, compiler = null, runner = callRunner, now = Date.now, processId = randomId(), log = console.error,
  leaseMs = limits.LEASE_MS, timeoutMs = limits.RUNNER_TIMEOUT_MS, busyRetryMs = limits.BUSY_RETRY_MS, failedRetryMs = limits.FAILED_RETRY_MS,
}) {
  const slots = instances.map((path) => ({ path, busy: false, retryAt: 0 }))
  // attempt -> { userId, abort, cancelled } of every run in flight, so an account deletion frees the runner at once
  const inflight = new Map()
  // the runs not yet written, so a test (and a shutdown) can wait for them
  const running = new Set()
  // told of every row this queue really finished (the contest settles its own row from it)
  const listeners = []
  let kicking = null
  let again = false
  let closed = false
  let watchdog = null
  let retryTimer = null
  let retryDue = Infinity

  // The job: only what the judge needs. No user id, no setting, no secret.
  const buildJob = (row, problem) => ({ kind: 'lld', data: problem.data, ...JSON.parse(row.input) })

  // Why caught and awaited: a listener is someone else's bookkeeping, so its failure must not undo or delay the judge's own result beyond
  // its own run, and idle() then covers it too
  const tell = async (row, result) => {
    for (const fn of listeners) {
      try {
        await fn(row, result)
      } catch (err) {
        log(`LLD end listener failed: ${err && err.name}`)
      }
    }
  }

  // Writes a final result. A passing one records the Solved mark first, so a page that reads Accepted finds it
  const end = async (row, outcome, expiredBefore) => {
    const finishedAt = new Date(now())
    if (outcome.passed && (await repo.isCurrent(row))) {
      await repo.recordPassed({ userId: row.userId, problem: row.problem, testsVersion: row.testsVersion, passedAt: finishedAt })
    }
    const finished = await repo.finish(row, { ...outcome, finishedAt }, expiredBefore)
    // Why only on the write that ended the row: a retry or a late answer never counts one Submit twice
    if (finished) {
      const unjudged = outcome.verdict === 'Judge Error'
      // Why a judge's own failure stays out of the acceptance column: it says nothing about the reader's code
      await Promise.all([recordSubmitDay(row, { passed: outcome.passed, unjudged }, log), unjudged ? null : recordProblemSubmit(row.problem, outcome.passed, log)])
    }
    // Why a pass goes on although nothing was finished: the Solved mark above may be written already, and an account
    // deleted in between (which also removed the row) must not leave it behind
    if (!finished && !outcome.passed) return false
    // the account may have been deleted while this was written; the same post-write guard as the rest of the app
    if (await signedOutAfterWrite(row.userId, () => Promise.all([repo.deleteForUsers([row.userId]), forgetSubmitDays([row.userId])]))) return true
    if (!finished) return false
    // after the deleted-account check, so nobody is told about a reader who no longer exists
    await tell(row, { passed: outcome.passed, unjudged: outcome.verdict === 'Judge Error' })
    try {
      await repo.trim(row.userId, row.problem)
    } catch (err) {
      // housekeeping: its failure must not undo a finished Submit
      log(`Trimming LLD submissions failed: ${err && err.name}`)
    }
    return true
  }

  // A failed hand-over: queued again once, then Judge Error, never a pass
  const fail = async (row, expiredBefore) => {
    if (await repo.requeueCounted(row, limits.MAX_ATTEMPTS - 1, expiredBefore)) return
    await end(row, judgeError(row.testsVersion), expiredBefore)
  }

  const runOn = async (slot, row) => {
    const flight = { userId: String(row.userId), abort: null, cancelled: false }
    let problem = null
    let response = null
    try {
      problem = problems.load(row.problem)
      // the problem lost its LLD files after the reader submitted: nobody can judge it
      if (!problem) return await end(row, judgeError(row.testsVersion))
      inflight.set(row.attempt, flight)
      const job = buildJob(row, problem)
      if (job.language === 'cpp') {
        // Why only now, when its turn has come: a restart then loses nothing. Without a service it fails like a runner that is away
        const made = await compiler.compileJob(job)
        if (flight.cancelled) return
        if (!made.ok) return await end(row, compileError(made.errors, row.testsVersion))
        job.programs = made.programs
        await repo.renew(row, new Date(now() + leaseMs))
      }
      response = await runner(slot.path, { attempt: row.attempt, job },
        { timeoutMs, register: (abort) => { flight.abort = abort; if (flight.cancelled) abort() } })
    } catch (err) {
      // only the code or message of a socket error or a timeout: never the job, which holds the reader's code
      log(`LLD hand-over failed: ${err && (err.code || err.name)}`)
    } finally {
      inflight.delete(row.attempt)
    }
    // the reader is gone: the deletion removes the row, so nothing is written
    if (flight.cancelled) return
    if (response && response.status === 'busy') {
      await repo.requeue(row)
      slot.retryAt = now() + busyRetryMs
      return schedule(busyRetryMs)
    }
    const answered = response && response.status === 'done' && response.attempt === row.attempt
    const outcome = answered ? outcomeOf(response.result, problem) : null
    if (outcome) return end(row, outcome)
    await fail(row)
    slot.retryAt = now() + failedRetryMs
    schedule(failedRetryMs)
  }

  const handOver = async () => {
    do {
      again = false
      for (const slot of slots) {
        if (closed) return
        if (slot.busy) continue
        if (slot.retryAt > now()) { schedule(slot.retryAt - now()); continue }
        let row = null
        try {
          row = await repo.claim({ attempt: randomId(), leaseUntil: new Date(now() + leaseMs), handedBy: processId })
        } catch (err) {
          log(`Claiming an LLD submission failed: ${err && err.name}`)
        }
        // Why break and not return: a Submit queued while this claim was in flight only set `again`, so the outer loop
        // must still look at it, or its row stays queued
        if (!row) break
        slot.busy = true
        // not awaited: a run takes seconds, and the next idle instance can start meanwhile
        const run = runOn(slot, row)
          // a database error while writing leaves the row running; the sweep puts it back when its lease runs out
          .catch((err) => log(`Writing an LLD result failed: ${err && err.name}`))
          .finally(() => { slot.busy = false; running.delete(run); kick() })
        running.add(run)
      }
    } while (again)
  }

  // Re-entry folds into the loop in progress, so two kicks cannot both take the same idle slot. Never rejects.
  const kick = () => {
    if (closed) return Promise.resolve()
    if (kicking) { again = true; return kicking }
    kicking = handOver()
      .catch((err) => log(`LLD queue hand-over failed: ${err && err.name}`))
      .finally(() => { kicking = null })
    return kicking
  }

  // one timer for "try again in a moment"; the earliest due time wins, and it never keeps the process alive
  const schedule = (ms) => {
    if (closed) return
    const due = now() + ms
    if (retryTimer && retryDue <= due) return
    clearTimeout(retryTimer)
    retryDue = due
    retryTimer = setTimeout(() => { retryTimer = null; retryDue = Infinity; kick() }, ms)
    retryTimer.unref()
  }

  // running rows whose lease ran out: the runner crashed, was killed at MemoryMax or never answered
  const sweep = async () => {
    const t = new Date(now())
    const expired = await repo.findExpired(t)
    for (const row of expired) await fail(row, t)
    // Why always: a safety net for a queued row that no kick picked up (a claim that failed, a kick that was missed)
    await kick()
    return expired.length
  }

  // startup: an earlier process's runs go back to the queue; one restarted too often ends as Judge Error
  const recover = async () => {
    const back = await repo.requeueEarlier(processId, limits.MAX_RESTARTS - 1)
    // a handful at most (one per instance), so one write each is fine
    const spent = await repo.findEarlier(processId)
    for (const row of spent) await end(row, judgeError(row.testsVersion))
    return back + spent.length
  }

  return {
    kick,
    sweep,
    recover,
    // register before start(), so runs recovered at startup are told too
    onEnd: (fn) => listeners.push(fn),
    async start() {
      await recover()
      watchdog = setInterval(() => sweep().catch((err) => log(`LLD watchdog failed: ${err && err.name}`)), limits.SWEEP_MS)
      watchdog.unref()
      await kick()
    },
    cancelUser(userId) {
      for (const f of inflight.values()) {
        if (f.userId !== String(userId)) continue
        f.cancelled = true
        if (f.abort) f.abort()
      }
    },
    stop() {
      closed = true
      clearInterval(watchdog)
      clearTimeout(retryTimer)
      for (const f of inflight.values()) if (f.abort) f.abort()
    },
    // for tests: resolves once the hand-over in progress and every run it started have been written
    async idle() {
      while (kicking || running.size) await Promise.all([kicking, ...running])
    },
    instances,
  }
}

module.exports = { createLldQueue }
