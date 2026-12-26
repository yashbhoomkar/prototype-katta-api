'use strict'
// Why this file exists: the LLD judge's own two collections (21 section 8: its own storage).
//   lld_submissions  one Submit: queued, running, done. The rows are the queue, so a restart loses nothing.
//   lld_passed       one row per reader and problem that passed: the Solved mark, which the history trim never removes.
// Indexes are built by Model.init() at startup (server.js), like every model of the app.
const mongoose = require('mongoose')

const submission = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  problem: { type: String, required: true },
  status: { type: String, enum: ['queued', 'running', 'done'], required: true },
  // present (true) only until done: the one-running-per-reader index below covers exactly these rows
  pending: { type: Boolean },
  verdict: { type: String, default: null },
  passed: { type: Boolean, default: false },
  testsVersion: { type: Number, required: true },
  problemVersion: { type: Number, default: null },
  // the language of the code files; a row from before C++ has none and is Python
  language: { type: String, default: 'python' },
  // the HLD tests version of the record that opened the gate, so an old pass stays labelled
  hldTestsVersion: { type: Number, default: null },
  drawingHash: { type: String, required: true },
  // Why text, and removed when done: the drawing and the reader's code are needed only to run (or re-run) the job
  input: { type: String },
  // the redacted result as JSON: nothing hidden is ever stored in a form that could be read back
  result: { type: String },
  // the list row's facts (brief.js) as JSON, set with the result; absent while waiting and on rows stored before the list existed
  brief: { type: String },
  // one hand-over to a runner: the id ties its answer to this attempt, the lease notices a runner that vanished
  attempt: { type: String },
  leaseUntil: { type: Date },
  handedBy: { type: String },
  attempts: { type: Number, default: 0 },
  restarts: { type: Number, default: 0 },
  createdAt: { type: Date, required: true },
  finishedAt: { type: Date },
}, { versionKey: false, collection: 'lld_submissions' })

// Why unique and partial: one running Submit per reader, held by the database even when two requests arrive at once
submission.index({ userId: 1 }, { unique: true, partialFilterExpression: { pending: true } })
// the reader's newest Submit and the history trim; userId leads so account deletion uses it too
submission.index({ userId: 1, problem: 1, createdAt: -1 })
// the queue: the oldest queued row, and the running rows whose lease ran out
submission.index({ status: 1, createdAt: 1 })
submission.index({ status: 1, leaseUntil: 1 })

const passed = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  problem: { type: String, required: true },
  testsVersion: { type: Number, required: true },
  passedAt: { type: Date, required: true },
}, { versionKey: false, collection: 'lld_passed' })

// one mark per reader and problem; userId leads, so it also serves the lists' one read and account deletion
passed.index({ userId: 1, problem: 1 }, { unique: true })

const LldSubmission = mongoose.models.LldSubmission || mongoose.model('LldSubmission', submission)
const LldPassed = mongoose.models.LldPassed || mongoose.model('LldPassed', passed)

module.exports = { LldSubmission, LldPassed }
