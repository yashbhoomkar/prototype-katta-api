'use strict'
// Why this file exists: every read and write of `hld_submissions` is here, so the controller has no query in it and a field name is spelt once
// (the same split as repositories/submissionRepo.js for the old judge).
const HldSubmission = require('./model')
const { MAX_PER_PROBLEM } = require('./limits')
const { briefOf } = require('./brief')

// Why one insert returning the row: the controller needs the id and createdAt it just stored
const insert = (fields) => HldSubmission.create(fields)

// Why trimmed after the insert and by one indexed read: the history stays bounded with no job; the read returns only the ids over the
// cap, so on almost every Submit it returns nothing and no delete happens
async function trim(userId, problem) {
  const extra = await HldSubmission.find({ userId, problem }, { _id: 1 }).sort({ createdAt: -1 }).skip(MAX_PER_PROBLEM).lean()
  if (extra.length) await HldSubmission.deleteMany({ _id: { $in: extra.map((r) => r._id) } })
}

// Why one document read: the reader's newest Submit on a problem is the only thing the page needs on load
const findLatest = (userId, problem) => HldSubmission.findOne({ userId, problem }).sort({ createdAt: -1 }).lean()

// The Submissions list: the reader's own rows on one problem, newest first, served by the {userId, problem, createdAt} index, at most as many as
// are kept, and only the fields a row shows (never the result, which is read only for rows older than `brief`, all of them in one query)
async function list(userId, problem) {
  const rows = await HldSubmission.find({ userId, problem }, { createdAt: 1, verdict: 1, passed: 1, brief: 1 }).sort({ createdAt: -1 }).limit(MAX_PER_PROBLEM).lean()
  const old = rows.filter((r) => !r.brief).map((r) => r._id)
  const results = old.length ? await HldSubmission.find({ _id: { $in: old } }, { result: 1 }).lean() : []
  const made = new Map(results.map((r) => [String(r._id), briefOf(JSON.parse(r.result))]))
  return rows.map((r) => ({ id: String(r._id), createdAt: r.createdAt, verdict: r.verdict, passed: r.passed, ...(r.brief ? JSON.parse(r.brief) : made.get(String(r._id))) }))
}

// Why one query with few fields: a contest settles its still pending rows from these after a restart (backend/contest/heal.js)
const outcomesOf = (ids) => HldSubmission.find({ _id: { $in: ids } }, { passed: 1 }).lean()

// Why one query for many ids: account deletion and its retry pass several readers at once (services/accountDeletion.js)
const deleteForUsers = (userIds) => HldSubmission.deleteMany({ userId: { $in: userIds } })

module.exports = { insert, trim, findLatest, list, outcomesOf, deleteForUsers }
