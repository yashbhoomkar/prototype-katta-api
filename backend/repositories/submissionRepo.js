// repository: every read and write of the `submissions` collection that the Submit routes and the judge queue make (JUDGE.md 6.1, 9.2); the field names `status`, `attempt`,
// `leaseUntil`, `handedBy`, `pending`, `attempts` and `restarts` are spelt only here. Used by controllers/submissionController.js (HTTP, quotas) and services/judgeQueue.js (hand-over, results).
const Submission = require('../models/Submission')
const { MAX_PER_PROBLEM } = require('../models/Submission')

// the fields a hand-over sets and every put-back or end clears, so a stale answer can never match the row again
const HAND_OVER = { attempt: '', leaseUntil: '', handedBy: '' }
// the small head the page polls and lists: no canvas, files or result, so a queued or running row costs a small read
const LIST_FIELDS = { status: 1, verdict: 1, passed: 1, total: 1, hiddenPassed: 1, score: 1, createdAt: 1, solvedWithSolution: 1, phase: 1 }
const HEAD_FIELDS = { ...LIST_FIELDS, finishedAt: 1 }
// what the counters need of a row that ends here (userId and createdAt key them), and what the next write needs to name its attempt
const ENDED_FIELDS = { problem: 1, attempt: 1, userId: 1, createdAt: 1 }

// ---- the Submit and read routes ----

// The row a clientId already made for this reader, or null: a retry gets the submission it can poll instead of a second run.
const findByClient = (userId, clientId) => Submission.findOne({ userId, clientId }, { problem: 1, status: 1 }).lean()

// Whether the reader has a submission queued or running; a read only, the partial unique index on `pending` is what really guarantees one.
const hasPending = (userId) => Submission.exists({ userId, pending: true })

// How many rows wait for a runner, for the soft limit of the waiting room.
const countQueued = () => Submission.countDocuments({ status: 'queued' })

// Inserts the reader's new row, queued and pending; the unique indexes can refuse it (code 11000), which the caller reads.
const insertQueued = (fields) => Submission.create({ ...fields, status: 'queued', pending: true })

// Removes one row: used when the account was deleted while its Submit ran.
const remove = (id) => Submission.deleteOne({ _id: id })

// WHY only done rows are trimmed, and never the earliest Accepted: the pending row is the one being judged, and the earliest Accepted is the reader's mark and its files
// (JUDGE.md 9.2); a few small reads happen only on the rare insert that goes past the limit
// WHY also the earliest clean Accepted: if the earliest Accepted was solved with the solution and a later one was clean, trimming the clean one would turn the reader's mark
// back into "Solved with solution"
const trim = async (userId, problem) => {
  if ((await Submission.countDocuments({ userId, problem })) <= MAX_PER_PROBLEM) return
  const accepted = { userId, problem, verdict: 'Accepted', status: 'done' }
  const [keep, keepClean] = await Promise.all([
    Submission.findOne(accepted, { _id: 1 }).sort({ finishedAt: 1 }).lean(),
    Submission.findOne({ ...accepted, solvedWithSolution: { $ne: true } }, { _id: 1 }).sort({ finishedAt: 1 }).lean(),
  ])
  const kept = [...new Set([keep, keepClean].filter(Boolean).map((r) => String(r._id)))]
  const oldest = await Submission.findOne({ userId, problem, status: 'done', ...(kept.length && { _id: { $nin: kept } }) }, { _id: 1 }).sort({ createdAt: 1 }).lean()
  if (oldest) await Submission.deleteOne({ _id: oldest._id })
}

// The reader's rows for a problem, newest first, at most the 50 a reader can have; queued and running rows come with a null verdict, so the page shows the one in flight.
const listHeads = (userId, problem) => Submission.find({ userId, problem }, LIST_FIELDS).sort({ createdAt: -1 }).limit(MAX_PER_PROBLEM).lean()

// One row's head, filtered by user and problem so another reader's id is a plain 404, not a hint that it exists. `ms` is never read: it is for us only (JUDGE.md 9.2).
const findHead = (id, userId, problem) => Submission.findOne({ _id: id, userId, problem }, HEAD_FIELDS).lean()

// The big part of a done row, read only once the head says `done`; null when the row was deleted between the two reads (an account deletion, or trimming).
const findBody = (id) => Submission.findById(id, { canvas: 1, files: 1, result: 1 }).lean()

// ---- the judge queue ----

// The next queued row, oldest first, handed over in one atomic step: it becomes `running` with the given attempt id, a lease and the process that took it. Atomic so two
// instances (or two kicks) can never take the same row, and the attempt id is what ties the runner's answer to this hand-over.
const claim = ({ attempt, leaseUntil, handedBy }) => Submission.findOneAndUpdate(
  { status: 'queued' },
  { $set: { status: 'running', attempt, leaseUntil, handedBy } },
  { sort: { createdAt: 1 }, returnDocument: 'after', lean: true },
)

// Whether the row is still running under this attempt: the check before a tick, so a stale answer ticks nothing.
const isCurrent = (row) => Submission.exists({ _id: row._id, status: 'running', attempt: row.attempt })

// The ordinary end of a row: one write that matches the row's current attempt, so a result of an older hand-over, or one that arrives after the lease was put back,
// matches nothing and is ignored (JUDGE.md 6.1); `pending` is removed here, which frees the reader's pending slot (the partial unique index).
// Returns whether this write was the one that finished the row.
const finish = async (row, stored, judgeVersion, finishedAt) => {
  const set = {
    status: 'done', verdict: stored.verdict, finishedAt, passed: stored.passed, total: stored.total, hiddenPassed: stored.hiddenPassed,
    // decided here, in the one write that ends the row, from the flag stored at Submit (see models/Submission.js)
    ...(stored.verdict === 'Accepted' && row.fromSolution === true && { solvedWithSolution: true }),
    result: stored.result, ...(stored.ms !== null && { ms: stored.ms }), ...(stored.score && { score: stored.score }), ...(judgeVersion !== undefined && { judgeVersion }),
  }
  const res = await Submission.updateOne({ _id: row._id, status: 'running', attempt: row.attempt }, { $set: set, $unset: { pending: '', ...HAND_OVER } })
  return res.modifiedCount === 1
}

// The update that ends a row as Judge Error without a runner result; `counter` is the count it adds one to (attempts for a failure, restarts for a startup put-back).
const judgeErrorUpdate = ({ finishedAt, total, result }, counter) => ({
  $set: { status: 'done', verdict: 'Judge Error', finishedAt, passed: 0, total, hiddenPassed: false, result },
  $inc: { [counter]: 1 },
  $unset: { pending: '', ...HAND_OVER },
})

// Puts a running row back in the queue after a failed hand-over, counting one attempt, while it has attempts left (`attempts < lastCounted`). Both writes of a failure name the
// attempt, so a racing result or a second failure report changes nothing twice. `expiredBefore` is set by the watchdog, which must act only on a lease that has really run out.
const requeueCounted = async (row, lastCounted, expiredBefore) => {
  const res = await Submission.updateOne({ ...runningMatch(row, expiredBefore), attempts: { $lt: lastCounted } }, { $set: { status: 'queued' }, $inc: { attempts: 1 }, $unset: HAND_OVER })
  return res.modifiedCount === 1
}

// Ends a running row as Judge Error when it has used its attempts (`attempts >= lastCounted`); returns whether this write was the one that ended it.
const endSpent = async (row, lastCounted, expiredBefore, judgeError) => {
  const res = await Submission.updateOne({ ...runningMatch(row, expiredBefore), attempts: { $gte: lastCounted } }, judgeErrorUpdate(judgeError, 'attempts'))
  return res.modifiedCount === 1
}

// the filter of a failure: this row, still running under this attempt, and (for the watchdog) with a lease that has really expired
const runningMatch = (row, expiredBefore) => ({ _id: row._id, status: 'running', attempt: row.attempt, ...(expiredBefore && { leaseUntil: { $lt: expiredBefore } }) })

// a busy runner is not a failure of the submission: the row goes back to the queue with no attempt counted (JUDGE.md 6.1)
const requeueUncounted = (row) => Submission.updateOne({ _id: row._id, status: 'running', attempt: row.attempt }, { $set: { status: 'queued' }, $unset: HAND_OVER })

// The watchdog's read: the running rows whose lease has run out (few: at most one per instance). userId and createdAt come too because a row that ends as Judge Error is
// counted, and the counters are keyed by them.
const findExpired = (before) => Submission.find({ status: 'running', leaseUntil: { $lt: before } }, ENDED_FIELDS).lean()

// the running rows of earlier API processes: their runner connection is gone
const earlierProcesses = (processId) => ({ status: 'running', handedBy: { $ne: processId } })

// Startup, in one write: the earlier processes' rows that have restarted fewer than `lastCounted` times go back to the queue, counted as restarts and not as failures.
// Returns how many went back.
const requeueEarlier = async (processId, lastCounted) => {
  const res = await Submission.updateMany({ ...earlierProcesses(processId), restarts: { $lt: lastCounted } }, { $set: { status: 'queued' }, $inc: { restarts: 1 }, $unset: HAND_OVER })
  return res.modifiedCount
}

// What is left of the earlier processes' rows after requeueEarlier: they have restarted `lastCounted` times already (a handful at most, one per instance).
const findSpentRestarts = (processId, lastCounted) => Submission.find({ ...earlierProcesses(processId), restarts: { $gte: lastCounted } }, ENDED_FIELDS).lean()

// Ends one of those rows as Judge Error, naming its attempt; returns whether this write was the one that ended it.
const endSpentRestart = async (row, judgeError) => {
  const res = await Submission.updateOne({ _id: row._id, status: 'running', attempt: row.attempt }, judgeErrorUpdate(judgeError, 'restarts'))
  return res.modifiedCount === 1
}

module.exports = {
  findByClient, hasPending, countQueued, insertQueued, remove, trim, listHeads, findHead, findBody,
  claim, isCurrent, finish, requeueCounted, endSpent, requeueUncounted, findExpired, requeueEarlier, findSpentRestarts, endSpentRestart,
}
