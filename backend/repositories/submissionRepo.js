// repository: the reads of the `submissions` collection, the old judge's Submits. Nothing writes rows any more (account deletion removes them,
// services/accountDeletion.js). Used by controllers/submissionController.js.
const Submission = require('../models/Submission')
const { MAX_PER_PROBLEM } = require('../models/Submission')

// the small head of a row for the list: no canvas, files or result, so a list costs a small read
const LIST_FIELDS = { status: 1, verdict: 1, passed: 1, total: 1, hiddenPassed: 1, score: 1, createdAt: 1, solvedWithSolution: 1, phase: 1 }
const HEAD_FIELDS = { ...LIST_FIELDS, finishedAt: 1 }

// The reader's rows for a problem, newest first, at most the 50 a reader can have; a row the old judge never finished has a null verdict.
const listHeads = (userId, problem) => Submission.find({ userId, problem }, LIST_FIELDS).sort({ createdAt: -1 }).limit(MAX_PER_PROBLEM).lean()

// One row's head, filtered by user and problem so another reader's id is a plain 404, not a hint that it exists. `ms` is never read: it is for us only (JUDGE.md 9.2).
const findHead = (id, userId, problem) => Submission.findOne({ _id: id, userId, problem }, HEAD_FIELDS).lean()

// The big part of a done row, read only once the head says `done`; null when the row was deleted between the two reads (an account deletion, or trimming).
const findBody = (id) => Submission.findById(id, { canvas: 1, files: 1, result: 1 }).lean()

module.exports = { listHeads, findHead, findBody }
