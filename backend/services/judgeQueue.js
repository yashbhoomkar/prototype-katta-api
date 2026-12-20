// service: the judge queue (JUDGE.md 6.1). The queue is the `submissions` rows, not memory: it hands rows to idle runner instances, writes their results,
// and puts a row back when a runner fails, so a deploy or a crash loses nothing. Created by server.js and used by controllers/submissionController.js.
const crypto = require('node:crypto')
const Submission = require('../models/Submission')
const { toStored, judgeErrorStored } = require('./submissionResult')
const { tickSolvedIfFirst } = require('./accepted')
const { recordFinal } = require('./finalStats')
const { callRunner } = require('./runnerClient')
const { BACKSTOP_MS } = require('../judge/core/constants')

// JUDGE.md 6.1: the lease is twice the 30 s backstop, so a healthy run never expires, and a runner that is gone is noticed within a lease plus one watchdog tick
const LEASE_MS = 2 * BACKSTOP_MS
// the watchdog runs this often (and once at startup, which covers deploys)
const WATCHDOG_MS = 15 * 1000
// JUDGE.md 6.1: the second counted failure ends a submission as Judge Error; the third startup put-back does
const MAX_ATTEMPTS = 2
// a startup put-back counts as a restart, not a failure; the third one ends the row as Judge Error, so a row that crashes the API every time cannot loop
const MAX_RESTARTS = 3
// a busy runner answers `busy` at once; asking again straight away would spin, so the API tries again after a few seconds or when an instance reports a result
const BUSY_RETRY_MS = 3000
// after a failure the same instance is left alone for a moment, so a runner that is down is not hammered while a retry waits
const FAILED_RETRY_MS = 2000

// one id per hand-over (the attempt) and per API process; unguessable, so a late answer from an old attempt cannot match a new one
const randomId = () => crypto.randomBytes(12).toString('hex')

// the fields a hand-over sets and every put-back or end clears, so a stale answer can never match the row again
const HAND_OVER = { attempt: '', leaseUntil: '', handedBy: '' }
// the result text of a Judge Error does not depend on the total, so it is built once
const JUDGE_ERROR_RESULT = judgeErrorStored(0).result

// instances: the runner sockets, one per judge slot; judgeStore: the loaded judge files (the full file with the hidden tests is `data`);
// lookup: the components lookup of services/componentStore.js; runner, now, processId, log and the delays are injectable so tests need no socket, no clock and no waiting
const createJudgeQueue = ({ instances, judgeStore, lookup, runner = callRunner, now = Date.now, processId = randomId(), leaseMs = LEASE_MS, busyRetryMs = BUSY_RETRY_MS, failedRetryMs = FAILED_RETRY_MS, log = console.error }) => {
  // bookkeeping only for the next hand-over: an instance that is busy answers `busy`, so a wrong guess here costs one refused call, never a lost job
  const slots = instances.map((path) => ({ path, busy: false, retryAt: 0 }))
  // attempt id -> { userId, abort } of every run in flight, so an account deletion can free the runner at once
  const inflight = new Map()
  let kicking = false
  let again = false
  let closed = false
  let watchdog = null
  let retryTimer = null
  let retryDue = Infinity

  // the visible tests of a problem, for the `total` of a result that has no judge behind it
  const visibleTotal = (slug) => {
    const entry = judgeStore.bySlug.get(slug)
    return entry ? entry.data.correctness.filter((t) => t.hidden !== true).length : 0
  }

  // the ordinary end of a row: one write that matches the row's current attempt, so a result of an older hand-over, or one that arrives after the lease was
  // put back, matches nothing and is ignored (JUDGE.md 6.1); `pending` is removed here, which frees the reader's pending slot (the partial unique index)
  // returns whether this write was the one that finished the row
  const finish = async (row, stored, judgeVersion) => {
    const set = {
      status: 'done', verdict: stored.verdict, finishedAt: new Date(now()), passed: stored.passed, total: stored.total, hiddenPassed: stored.hiddenPassed,
      // decided here, in the one write that ends the row, from the flag stored at Submit (see models/Submission.js)
      ...(stored.verdict === 'Accepted' && row.fromSolution === true && { solvedWithSolution: true }),
      result: stored.result, ...(stored.ms !== null && { ms: stored.ms }), ...(stored.score && { score: stored.score }), ...(judgeVersion !== undefined && { judgeVersion }),
    }
    const res = await Submission.updateOne({ _id: row._id, status: 'running', attempt: row.attempt }, { $set: set, $unset: { pending: '', ...HAND_OVER } })
    // WHY here and only on modifiedCount 1: this attempt-guarded write is the one place a row can end, so counting after it (and never for a stale answer, which
    // matches nothing) is what makes the problem and heat-map counters exactly once per submission, even when the runner's answer is retried
    if (res.modifiedCount === 1) await recordFinal(row, stored.verdict, log)
    return res.modifiedCount === 1
  }

  // The update that ends a row as Judge Error without a runner result; `counter` is the count it adds one to (attempts for a failure, restarts for a startup put-back).
  const judgeErrorUpdate = (row, counter) => ({
    $set: { status: 'done', verdict: 'Judge Error', finishedAt: new Date(now()), passed: 0, total: visibleTotal(row.problem), hiddenPassed: false, result: JUDGE_ERROR_RESULT },
    $inc: { [counter]: 1 },
    $unset: { pending: '', ...HAND_OVER },
  })

  // Judge Error: the runner failed twice, or the problem has no judge any more (JUDGE.md 6.1). Guarded by the attempt like every other end of a row.
  const finishJudgeError = (row) => finish(row, judgeErrorStored(visibleTotal(row.problem)))

  // Puts a running row back in the queue after a failure of its hand-over, or ends it as Judge Error when it was the second counted failure (JUDGE.md 6.1).
  // `expiredBefore` is set by the watchdog, which must act only on a row whose lease has really run out (the row may have been finished or handed over again meanwhile).
  // Two conditional writes in a fixed order instead of read-then-write: both name the attempt, so a racing result or a second failure report changes nothing twice.
  const fail = async (row, { expiredBefore } = {}) => {
    const match = { _id: row._id, status: 'running', attempt: row.attempt, ...(expiredBefore && { leaseUntil: { $lt: expiredBefore } }) }
    const requeued = await Submission.updateOne({ ...match, attempts: { $lt: MAX_ATTEMPTS - 1 } }, { $set: { status: 'queued' }, $inc: { attempts: 1 }, $unset: HAND_OVER })
    if (requeued.modifiedCount === 1) return 'requeued'
    const ended = await Submission.updateOne({ ...match, attempts: { $gte: MAX_ATTEMPTS - 1 } }, judgeErrorUpdate(row, 'attempts'))
    // a Judge Error is a final verdict too: it shows on the heat map (the reader did submit) though it never touches a problem's rate; counted only by the write that ended the row
    if (ended.modifiedCount === 1) await recordFinal(row, 'Judge Error', log)
    return ended.modifiedCount === 1 ? 'judge_error' : 'ignored'
  }

  // a busy runner is not a failure of the submission: the row goes back to the queue with no attempt counted (JUDGE.md 6.1)
  const requeueUncounted = (row) => Submission.updateOne({ _id: row._id, status: 'running', attempt: row.attempt }, { $set: { status: 'queued' }, $unset: HAND_OVER })

  // The next queued row, oldest first, handed over in one atomic step: it becomes `running` with a new attempt id and a lease. Atomic so two instances (or two
  // kicks) can never take the same row, and the attempt id is what ties the runner's answer to this hand-over.
  const claim = () => Submission.findOneAndUpdate(
    { status: 'queued' },
    { $set: { status: 'running', attempt: randomId(), leaseUntil: new Date(now() + leaseMs), handedBy: processId } },
    { sort: { createdAt: 1 }, returnDocument: 'after', lean: true },
  )

  // The job the runner gets: the row's canvas and files, the judge file, and only the components this canvas uses, so the frame stays small and the runner needs no
  // components file (judge/runner/job.js). propsByKey is a Map that JSON cannot carry; the runner rebuilds it.
  const buildJob = (row, entry) => {
    const canvas = JSON.parse(row.canvas)
    const ids = [...new Set((canvas.nodes || []).map((n) => n.component))]
    const specs = ids.filter((id) => lookup.has(id)).map((id) => { const { propsByKey, ...spec } = lookup.get(id); return [id, spec] })
    // WHY phase only when the row has one: rows from before the buttons carry none, and the judge then keeps its old guess from the files
    return { mode: 'submit', canvas, files: JSON.parse(row.files), judge: entry.data, lookup: specs, ...(row.phase && { phase: row.phase }) }
  }

  // Runs one claimed row on one runner instance and writes whatever comes back; never throws (a failure here is a failed attempt, not a crash of the API)
  const runOn = async (slot, row) => {
    const entry = judgeStore.bySlug.get(row.problem)
    if (!entry) {
      // the problem lost its judge after the reader submitted: nobody can judge it, and retrying would not help
      await finishJudgeError(row)
      return
    }
    let response = null
    // `cancelled` is set by cancelUser: the reader's account was deleted while this run was in flight
    const flight = { userId: String(row.userId), abort: null, cancelled: false }
    try {
      const job = buildJob(row, entry)
      inflight.set(row.attempt, flight)
      // WHY the abort is called at once when the reader is already gone: a deletion can land between the claim and the moment the runner call hands over its abort, and
      // cancelUser then found nothing to cut off, so the run kept the runner busy for a reader who no longer exists
      response = await runner(slot.path, { attempt: row.attempt, job }, { timeoutMs: leaseMs, register: (abort) => { flight.abort = abort; if (flight.cancelled) abort() } })
    } catch (err) {
      // only the error's code or message (a socket error, a timeout): never the job, which holds the reader's code
      log(`Judge runner call failed: ${err && (err.code || err.message)}`)
      response = { status: 'error', error: err && err.message }
    } finally {
      inflight.delete(row.attempt)
    }
    // WHY a cancelled run writes nothing: the deletion removes the row, so there is nothing to retry or finish, and what the cut-off looks like to the queue (a failed
    // attempt) would put the row back, hand it to the runner again, end it as a Judge Error and count it in the heat map after the deletion had emptied the reader's
    // counters, leaving an activity row for an account that is gone (it was the one flake left in the deletion test). The same goes for a result that arrived just in time:
    // an Accepted one would tick the problem solved for a reader whose progress was already deleted
    if (flight.cancelled) return
    try {
      if (response && response.status === 'busy') {
        await requeueUncounted(row)
        slot.retryAt = now() + busyRetryMs
        schedule(busyRetryMs)
        return
      }
      const stored = response && response.status === 'done' && response.attempt === row.attempt ? toStored(response.result) : null
      if (!stored) {
        await fail(row)
        slot.retryAt = now() + failedRetryMs
        schedule(failedRetryMs)
        return
      }
      // WHY the tick comes before the result is written (JUDGE.md 8.7): the page polls the submission and, once it reads `done` and Accepted, reads the progress; ticking
      // after the write left a window in which it saw Accepted and no tick (and a test that failed one run in four). The tick is the one write that can run first
      // without harm: it is only a convenience, it is made only for a hand-over that is still current (the exists check, so a stale answer ticks nothing), and the
      // judge is deterministic, so a hand-over that is lost after the tick is judged again to the same verdict. If the API dies between the two writes the tick is
      // there and the row is run again, which ends the same way.
      if (stored.verdict === 'Accepted' && (await Submission.exists({ _id: row._id, status: 'running', attempt: row.attempt }))) {
        await tickSolvedIfFirst({ userId: row.userId, problem: row.problem, submissionId: row._id, at: new Date(now()), fromSolution: row.fromSolution === true })
      }
      await finish(row, stored, entry.data.version)
    } catch (err) {
      // a database error while writing: the row stays `running`, and the watchdog puts it back when its lease runs out; only the error's name is logged
      log(`Writing a judge result failed: ${err && err.name}`)
    }
  }

  // Hands queued rows to idle runner instances. Re-entry is folded into one loop (`again`), so two kicks at once cannot both pass the idle check for one instance.
  const kick = async () => {
    if (closed) return
    if (kicking) { again = true; return }
    kicking = true
    try {
      do {
        again = false
        for (const slot of slots) {
          if (closed) return
          if (slot.busy) continue
          // WHY re-arm the timer here: a timer may fire a moment before the clock says the cool-down is over (and a cool-down may end while nothing else is going to kick),
          // so a slot that is still cooling down asks for its own wake-up instead of trusting the one that was set
          if (slot.retryAt > now()) {
            schedule(slot.retryAt - now())
            continue
          }
          const row = await claim()
          if (!row) break
          slot.busy = true
          // not awaited: the run takes seconds, and the loop must go on to the next idle instance
          runOn(slot, row).finally(() => {
            slot.busy = false
            kick().catch(() => {})
          })
        }
      } while (again)
    } catch (err) {
      log(`Judge queue hand-over failed: ${err && err.name}`)
    } finally {
      kicking = false
    }
  }

  // one timer for "try again in a moment": the earliest due time wins (a later request never pushes an earlier one back), and it never keeps the process alive
  const schedule = (ms) => {
    if (closed) return
    const due = now() + ms
    if (retryTimer && retryDue <= due) return
    clearTimeout(retryTimer)
    retryDue = due
    retryTimer = setTimeout(() => { retryTimer = null; retryDue = Infinity; kick().catch(() => {}) }, ms)
    retryTimer.unref()
  }

  // The watchdog (JUDGE.md 6.1): a `running` row whose lease has run out had a runner that crashed, was killed at MemoryMax or never answered. One query for all of
  // them (they are few: at most one per instance), then one conditional write each.
  const sweep = async () => {
    const t = new Date(now())
    // userId and createdAt are read too because a row that ends as Judge Error here is counted, and the counters are keyed by them
    const expired = await Submission.find({ status: 'running', leaseUntil: { $lt: t } }, { problem: 1, attempt: 1, userId: 1, createdAt: 1 }).lean()
    for (const row of expired) await fail(row, { expiredBefore: t })
    if (expired.length) await kick()
    return expired.length
  }

  // Startup (JUDGE.md 6.1): `running` rows of an earlier API process would answer to a connection that no longer exists, so they go back to the queue at once, counted as
  // restarts and not as failures (a deploy must never push a submission towards Judge Error); a row put back a third time ends as Judge Error, so a result that
  // crashes the API while it is written cannot make a restart loop. Batched: one write for the rows that go back, then the (rare) ones that end.
  const recover = async () => {
    const earlier = { status: 'running', handedBy: { $ne: processId } }
    const back = await Submission.updateMany({ ...earlier, restarts: { $lt: MAX_RESTARTS - 1 } }, { $set: { status: 'queued' }, $inc: { restarts: 1 }, $unset: HAND_OVER })
    // what is left of the earlier rows has restarted twice already; it is a handful at most (one per instance), so one write each is fine
    const spent = await Submission.find({ ...earlier, restarts: { $gte: MAX_RESTARTS - 1 } }, { problem: 1, attempt: 1, userId: 1, createdAt: 1 }).lean()
    for (const row of spent) {
      const ended = await Submission.updateOne({ _id: row._id, status: 'running', attempt: row.attempt }, judgeErrorUpdate(row, 'restarts'))
      // counted only if this write ended the row, like every other end
      if (ended.modifiedCount === 1) await recordFinal(row, 'Judge Error', log)
    }
    return back.modifiedCount + spent.length
  }

  // Starts the queue: the startup pass, then the watchdog every 15 s, then a first hand-over (rows queued before the restart are waiting)
  const start = async () => {
    await recover()
    watchdog = setInterval(() => sweep().catch((err) => log(`Judge watchdog failed: ${err && err.name}`)), WATCHDOG_MS)
    watchdog.unref()
    await kick()
  }

  // an account deletion frees the runner at once (JUDGE.md 9.2: "Account deletion also removes the reader's queued work from the runner"): queued rows are deleted
  // with the account, and a run in flight is cut off so its slot does not stay busy for a reader who no longer exists; its late result matches no row and is ignored
  const cancelUser = (userId) => {
    for (const f of inflight.values()) {
      if (f.userId !== String(userId)) continue
      f.cancelled = true
      if (f.abort) f.abort()
    }
  }

  // ends the watchdog and the retry timer and cuts off every run in flight; used when the server shuts down and by tests
  const stop = () => {
    closed = true
    clearInterval(watchdog)
    clearTimeout(retryTimer)
    for (const f of inflight.values()) if (f.abort) f.abort()
  }

  // instances is exposed so /health can probe the same sockets this queue uses (app.js), not a second list that could drift
  return { kick, start, stop, sweep, recover, cancelUser, processId, instances }
}

module.exports = { createJudgeQueue }
