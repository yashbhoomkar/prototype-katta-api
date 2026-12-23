'use strict'
// Why this file exists: one reader's Submit for HLD, stored (21 section 11: "Saved: yes"). Its own collection `hld_submissions`, never the
// old judge's `submissions` (21 section 8: each judge has its own storage). The result kept is the reader's banded result, so nothing
// hidden is ever stored in a form that could be read back out. It is Mongoose like every model of the app; indexes are built by
// Model.init() at startup (server.js), which is the app's mechanism for new collections (it has no separate migration files).
const mongoose = require('mongoose')

// versionKey false: rows are inserted once and never edited
const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  // the problem slug (slugs never change: API-DESIGN rule 5)
  problem: { type: String, required: true },
  // the judge's verdict code (design_accepted, design_error, ...) so a list can show it without opening the result
  verdict: { type: String, required: true },
  // Why stored besides the verdict: "passed" is the one fact the gate and the marks care about, so it is a field, not a string compare
  passed: { type: Boolean, required: true },
  // which tests this was judged on, so a later change of tests leaves old rows labelled (21 section 13 row 6)
  testsVersion: { type: Number, required: true },
  problemVersion: { type: Number, default: null },
  // the hash of the judged drawing (gates/hldPassed.js): lets a read say whether this row is for the design on the canvas now
  drawingHash: { type: String, required: true },
  // Why text: the banded result as JSON, whole; it is only ever read back whole, and text keeps field names of the result from mattering to MongoDB
  result: { type: String, required: true },
  // the list row's facts (brief.js) as JSON; absent on rows stored before the list existed
  brief: { type: String },
  createdAt: { type: Date, required: true },
}, { versionKey: false, collection: 'hld_submissions' })

// the reader's newest result on a problem, and the history trim: userId leads so account deletion uses it too
schema.index({ userId: 1, problem: 1, createdAt: -1 })

module.exports = mongoose.models.HldSubmission || mongoose.model('HldSubmission', schema)
