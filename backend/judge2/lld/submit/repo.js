'use strict'
// Why this file exists: every read and write of the two LLD collections, so the controller and the queue hold no query.
// Each write of a running row names its attempt, so a late answer or a second failure report changes nothing.
const { LldSubmission, LldPassed } = require('./model')
const { MAX_PER_PROBLEM } = require('./limits')
const { briefOf } = require('./brief')

const insert = (fields) => LldSubmission.create({ ...fields, status: 'queued', pending: true })
// Why exists(): no field is needed to refuse a second press
const hasPending = async (userId) => Boolean(await LldSubmission.exists({ userId, pending: true }))
const countQueued = () => LldSubmission.countDocuments({ status: 'queued' })

// The oldest queued row becomes running in one atomic step, so two runner slots can never take the same one
const claim = ({ attempt, leaseUntil, handedBy }) => LldSubmission.findOneAndUpdate(
  { status: 'queued' },
  { $set: { status: 'running', attempt, leaseUntil, handedBy } },
  { sort: { createdAt: 1 }, returnDocument: 'after' },
).lean()

const mine = (row) => ({ _id: row._id, status: 'running', attempt: row.attempt })
const back = { $set: { status: 'queued' }, $unset: { attempt: '', leaseUntil: '', handedBy: '' } }

// Before the runner gets a job that had to be compiled first: its lease starts anew
const renew = async (row, leaseUntil) => (await LldSubmission.updateOne(mine(row), { $set: { leaseUntil } })).modifiedCount === 1

// a busy runner is not a failure of the Submit: back in the queue with nothing counted
const requeue = (row) => LldSubmission.updateOne(mine(row), back)

// A failed run goes back once, counted. Why `expiredBefore`: the sweep must act only on a lease that really ran out
const requeueCounted = async (row, maxBefore, expiredBefore) => {
  const filter = { ...mine(row), attempts: { $lt: maxBefore }, ...(expiredBefore && { leaseUntil: { $lt: expiredBefore } }) }
  return (await LldSubmission.updateOne(filter, { ...back, $inc: { attempts: 1 } })).modifiedCount === 1
}

// Ends the row; true when this write ended it. The reader's input goes with the same write.
const finish = async (row, { verdict, passed, result, finishedAt }, expiredBefore) => {
  const filter = { ...mine(row), ...(expiredBefore && { leaseUntil: { $lt: expiredBefore } }) }
  const update = {
    $set: { status: 'done', verdict, passed, result: JSON.stringify(result), brief: JSON.stringify(briefOf(result)), finishedAt },
    $unset: { pending: '', input: '', attempt: '', leaseUntil: '', handedBy: '' },
  }
  return (await LldSubmission.updateOne(filter, update)).modifiedCount === 1
}

const isCurrent = async (row) => Boolean(await LldSubmission.exists(mine(row)))
const findExpired = (now) => LldSubmission.find({ status: 'running', leaseUntil: { $lt: now } }).lean()

// Startup: what an earlier process was running goes back, counted as restarts, in one write
const requeueEarlier = async (processId, maxBefore) => (await LldSubmission.updateMany(
  { status: 'running', handedBy: { $ne: processId }, restarts: { $lt: maxBefore } },
  { ...back, $inc: { restarts: 1 } },
)).modifiedCount
const findEarlier = (processId) => LldSubmission.find({ status: 'running', handedBy: { $ne: processId } }).lean()

// Why trimmed after a finish by one indexed read: the history stays bounded with no job; a pending row is never removed
async function trim(userId, problem) {
  const extra = await LldSubmission.find({ userId, problem, status: 'done' }, { _id: 1 }).sort({ createdAt: -1 }).skip(MAX_PER_PROBLEM).lean()
  if (extra.length) await LldSubmission.deleteMany({ _id: { $in: extra.map((r) => r._id) } })
}

// Why without input: the reader's code is never sent back by these reads
const SHOWN = { input: 0 }
const findLatest = (userId, problem) => LldSubmission.findOne({ userId, problem }, SHOWN).sort({ createdAt: -1 }).lean()
// Why the reader and the problem are part of the filter: another reader's id answers like an id that does not exist
const findOne = (userId, problem, id) => LldSubmission.findOne({ _id: id, userId, problem }, SHOWN).lean()

// Why one query with few fields: a contest settles its still pending rows from these after a restart (backend/contest/heal.js)
const outcomesOf = (ids) => LldSubmission.find({ _id: { $in: ids } }, { status: 1, passed: 1, verdict: 1 }).lean()

// The Submissions list: the reader's own rows on one problem, newest first, served by the {userId, problem, createdAt} index, at most as many as
// are kept, and only the fields a row shows (never the reader's code; the result is read only for rows older than `brief`, all of them in one query)
async function list(userId, problem) {
  const rows = await LldSubmission.find({ userId, problem }, { createdAt: 1, status: 1, verdict: 1, passed: 1, brief: 1, language: 1 }).sort({ createdAt: -1 }).limit(MAX_PER_PROBLEM).lean()
  const old = rows.filter((r) => !r.brief && r.status === 'done').map((r) => r._id)
  const results = old.length ? await LldSubmission.find({ _id: { $in: old } }, { result: 1 }).lean() : []
  const made = new Map(results.map((r) => [String(r._id), briefOf(JSON.parse(r.result))]))
  return rows.map((r) => ({
    id: String(r._id), createdAt: r.createdAt, status: r.status, verdict: r.verdict ?? null, passed: r.passed === true, language: r.language ?? 'python',
    ...(r.brief ? JSON.parse(r.brief) : made.get(String(r._id))),
  }))
}

const recordPassed = ({ userId, problem, testsVersion, passedAt }) => LldPassed.updateOne({ userId, problem }, { $set: { testsVersion, passedAt } }, { upsert: true })
const hasSolved = async (userId, problem) => Boolean(await LldPassed.exists({ userId, problem }))

// Why one query: the lists show every problem the reader solved, so no page asks once per problem
const passedProblems = async (userId) => new Map((await LldPassed.find({ userId }, { _id: 0, problem: 1, passedAt: 1 }).lean()).map((r) => [r.problem, r.passedAt]))

// Why one query per collection for many ids: account deletion and its retry pass several readers at once
const deleteForUsers = (userIds) => Promise.all([
  LldSubmission.deleteMany({ userId: { $in: userIds } }),
  LldPassed.deleteMany({ userId: { $in: userIds } }),
])

module.exports = {
  insert, hasPending, countQueued, claim, renew, requeue, requeueCounted, finish, isCurrent, findExpired, requeueEarlier,
  findEarlier, trim, findLatest, findOne, outcomesOf, list, recordPassed, hasSolved, passedProblems, deleteForUsers,
}
