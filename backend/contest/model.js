'use strict'
// Why this file exists: the contest's three collections (36-CONTEST-PLAN.md section 4). All new, so nothing existing changes.
// Collection names are explicit so the plan, the docs and the database use the same ones.
const mongoose = require('mongoose')

const { ObjectId } = mongoose.Schema.Types

// the problem and its points as drawn; no _id of their own, they are only ever read with the draw
const drawnProblem = new mongoose.Schema({
  slug: { type: String, required: true },
  difficulty: { type: String, required: true },
  hld: { type: Number, required: true },
  lld: { type: Number, required: true },
}, { _id: false })

// _id is the contest id, so the database itself refuses a second draw; versionKey false because rows are never edited
const draw = new mongoose.Schema({
  _id: { type: String, required: true },
  problems: { type: [drawnProblem], required: true },
  drawnAt: { type: Date, required: true },
}, { versionKey: false, collection: 'contest_draws' })

// one reader's run; versionKey false because a run is replaced, never edited
const entry = new mongoose.Schema({
  contest: { type: String, required: true },
  userId: { type: ObjectId, required: true },
  name: { type: String, required: true },
  nameKey: { type: String, required: true },
  kind: { type: String, enum: ['live', 'virtual'], required: true },
  startedAt: { type: Date, required: true },
  endsAt: { type: Date, required: true },
  joinedAt: { type: Date, required: true },
}, { versionKey: false, collection: 'contest_entries' })

// one live and one virtual run per reader and contest, also when two joins arrive at once
entry.index({ contest: 1, userId: 1, kind: 1 }, { unique: true })
// names are unique in the public ranking only; a virtual run is private, so it may reuse one. It also serves the ranking's read of live entries
entry.index({ contest: 1, nameKey: 1 }, { unique: true, partialFilterExpression: { kind: 'live' } })
// account deletion asks by reader alone, which the indexes above (contest first) cannot serve
entry.index({ userId: 1 })

// one Submit; the judge keeps the code, this keeps only what scoring needs
const submit = new mongoose.Schema({
  entry: { type: ObjectId, required: true },
  contest: { type: String, required: true },
  userId: { type: ObjectId, required: true },
  // copied from the entry, so the live ranking never reads virtual runs
  kind: { type: String, enum: ['live', 'virtual'], required: true },
  problem: { type: String, required: true },
  half: { type: String, enum: ['hld', 'lld'], required: true },
  // when the server got it, which is the time that counts (rule 3)
  receivedAt: { type: Date, required: true },
  state: { type: String, enum: ['pending', 'right', 'wrong', 'void'], required: true },
  // the judge's submission, chosen before judging so this row can be written first (section 5)
  submissionId: { type: ObjectId, required: true },
}, { versionKey: false, collection: 'contest_submits' })

// the ranking's read
submit.index({ contest: 1, kind: 1, state: 1 })
// one reader's own Submits
submit.index({ entry: 1 })
// account deletion
submit.index({ userId: 1 })
// settling finds the row by submission, and one judged Submit can never count twice
submit.index({ submissionId: 1 }, { unique: true })

const ContestDraw = mongoose.models.ContestDraw || mongoose.model('ContestDraw', draw)
const ContestEntry = mongoose.models.ContestEntry || mongoose.model('ContestEntry', entry)
const ContestSubmit = mongoose.models.ContestSubmit || mongoose.model('ContestSubmit', submit)

module.exports = { ContestDraw, ContestEntry, ContestSubmit }
