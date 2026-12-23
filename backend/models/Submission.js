// One Submit to the old judge, kept as the reader's history and marks. No new rows are written; the schema and indexes describe the rows already stored,
// including the queue fields the old judge set. Used by repositories/submissionRepo.js, services/accepted.js, statsBackfill.js and accountDeletion.js.
const mongoose = require('mongoose')

// every verdict a stored submission can have (JUDGE.md 7.1)
const VERDICTS = Object.freeze([
  'Compile Error', 'Wiring Error', 'Runtime Error', 'Wrong Answer', 'Time Limit Exceeded', 'Memory Limit Exceeded',
  "Doesn't Scale", 'Not Fault Tolerant', 'Accepted', 'Judge Timeout', 'Judge Error',
  // the HLD judge's own (JUDGE.md 5.7): a design with no code passes as Design Accepted, never Accepted, so it is not marked solved
  'Design Error', 'Design Accepted',
])

// the old judge kept at most 50 rows per reader per problem, so a list never needs more
const MAX_PER_PROBLEM = 50

// versionKey false: the stored rows carry no __v
const submissionSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  // the problem slug, as in workspaces (content lives in files and slugs never change, API-DESIGN rule 5)
  problem: { type: String, required: true },
  clientId: { type: String, required: true },
  status: { type: String, enum: ['queued', 'running', 'done'], default: 'queued' },
  // true while the row is queued or running and removed when it is done: the partial unique index below turns it into "one pending per reader",
  // enforced by the database so two Submits sent at once cannot both get in (JUDGE.md 6.1)
  pending: { type: Boolean },
  // the id of the current hand-over to a runner: a result is written only if it carries this id, so a late answer of an older hand-over is ignored (JUDGE.md 6.1)
  attempt: { type: String },
  // counted failures (the runner failed or its lease expired); the second one ends the submission as Judge Error
  attempts: { type: Number, default: 0 },
  // rows put back at API startup, counted apart so a deploy never pushes a submission towards Judge Error; a third one ends it as Judge Error
  restarts: { type: Number, default: 0 },
  leaseUntil: { type: Date },
  // which API process handed the row over, so the startup pass puts back only rows of earlier processes
  handedBy: { type: String },
  judgeVersion: { type: Number },
  language: { type: String, default: 'python' },
  // the canonical JSON text of the canvas and of the files document, exactly as the workspace stores them (the keys of files contain dots, which MongoDB refuses as field names)
  canvas: { type: String, required: true },
  files: { type: String, required: true },
  // true when the reader pressed "Copy to Canvas" on the problem's solution and has not started over since: the page sends it with Submit and it is stored as sent
  // WHY the server trusts it: it is the reader's own honesty mark, and a reader who hides it only costs themselves the label (nothing is gained by lying about it)
  fromSolution: { type: Boolean, default: false },
  // set when the row ends Accepted and fromSolution was true: the solve is real but it is not a clean one, so the counters, the streaks and the Solved tick leave it out
  // WHY a stored field and not "Accepted and fromSolution" worked out on every read: the reads (profile, marks) filter and group on it, and the counters are written once
  // at the end of the row, so one decision made there stays the same however the rules of the page change later
  solvedWithSolution: { type: Boolean },
  // which button the reader pressed: 'hld' judges the design alone, 'lld' the code (JUDGE.md 5.7); absent on rows from before the buttons, which the judge then treats as the old guess
  phase: { type: String, enum: ['hld', 'lld'] },
  verdict: { type: String, enum: VERDICTS },
  finishedAt: { type: Date },
  // visible tests only, so a reader cannot count the hidden ones (JUDGE.md 7.2)
  passed: { type: Number },
  total: { type: Number },
  hiddenPassed: { type: Boolean },
  // the stress score in bands (JUDGE.md 5.5); the list shows it without opening the result
  score: { type: new mongoose.Schema({ maxRps: Number, headroom: Number, atLeastMax: Boolean, bottleneck: String }, { _id: false }) },
  // the rest of the redacted result as JSON text (stage, message, results, hints, errors, failed, parts, described, scale): visible tests hold values the reader's code
  // returned, whose keys may be anything MongoDB refuses as a field name, so it is text, like the canvas
  result: { type: String },
  // run time, for us only and never returned (JUDGE.md 9.2): it depends on what the code chose to do with hidden inputs
  ms: { type: Number },
  createdAt: { type: Date, required: true },
}, { versionKey: false })

// the history of one reader on one problem, newest first
submissionSchema.index({ userId: 1, problem: 1, createdAt: -1 })
// a retried request must find its own submission, and two requests with one clientId cannot both insert
submissionSchema.index({ userId: 1, clientId: 1 }, { unique: true })
// the next queued row (oldest first) and the waiting count
submissionSchema.index({ status: 1, createdAt: 1 })
// the watchdog's "running rows whose lease has expired"
submissionSchema.index({ status: 1, leaseUntil: 1 })
// one pending submission per reader; partial so done rows (which carry no `pending`) are not in it
submissionSchema.index({ userId: 1 }, { unique: true, partialFilterExpression: { pending: true } })
// the Accepted marks: one indexed query per reader (JUDGE.md 9.2); verdict before problem so "earliest Accepted per problem" reads the index in order
// solvedWithSolution is the last key so the marks' grouped reads (services/accepted.js) and the profile's group by verdict and problem stay covered by the index: without it each
// Accepted row would be fetched whole, and a row carries a canvas and files of up to 640 KB
submissionSchema.index({ userId: 1, verdict: 1, problem: 1, finishedAt: 1, solvedWithSolution: 1 })

// the profile's recent-accepted list (GET /me/profile-stats): "newest accepted" walks it backwards and stops after ten, reading the index and ten rows. The heat map does not use it:
// it reads the userActivity counters (models/UserActivity.js), because these rows are trimmed to 50 per problem and would undercount
submissionSchema.index({ userId: 1, createdAt: 1, verdict: 1 })

module.exports = mongoose.model('Submission', submissionSchema)
module.exports.MAX_PER_PROBLEM = MAX_PER_PROBLEM
