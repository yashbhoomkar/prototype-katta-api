// model: one reader's work on one problem (the written answer and the canvas), saved by autosave
const mongoose = require('mongoose')

// limits live here so the controller and the tests share one definition
// 50,000 characters is far more than an answer needs, yet small enough that a stuck autosave can't fill the database
const MAX_ANSWER_LENGTH = 50000
// the canvas is opaque JSON the server never reads, so its size is the only thing we can bound
const MAX_DESIGN_BYTES = 200000

// the largest request body a save can legitimately be, computed from the limits above so they can't drift apart:
// a full canvas, plus an answer of the worst case 6 bytes a character (every character escaped as \uXXXX), plus 10 KB for the other fields and slack
// (UTF-8 Devanagari or CJK text is 3 bytes a character, so 50,000 of it plus a full canvas is already about 350 KB)
const MAX_BODY_BYTES = MAX_DESIGN_BYTES + 6 * MAX_ANSWER_LENGTH + 10 * 1024

// one row per (user, problem)
// design is a String holding the canvas's JSON text, not a Mixed object: MongoDB refuses keys that start with $ or contain a dot
// inside $set, so a canvas such as {"$type":"rect"} would save once and then fail every later autosave with a 500; a string has no keys
// versionKey false so Mongoose's own __v never sits next to our `version`, which clients rely on for conflict detection
const workspaceSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  // the problem slug (not an id): content lives in files, and slugs never change (API-DESIGN rule 5)
  problem: { type: String, required: true },
  answer: { type: String, default: '' },
  // null before anything is drawn; the controller parses it back to an object for responses
  design: { type: String, default: null },
  // counts saves; the PUT must send the version it last saw, so two tabs can't silently overwrite each other
  version: { type: Number, required: true },
  updatedAt: { type: Date, required: true },
}, { versionKey: false })

// unique so two first saves can't both insert: the loser gets a duplicate-key error, which becomes the 409; also serves every lookup and the delete by userId
workspaceSchema.index({ userId: 1, problem: 1 }, { unique: true })

module.exports = mongoose.model('Workspace', workspaceSchema)
module.exports.MAX_ANSWER_LENGTH = MAX_ANSWER_LENGTH
module.exports.MAX_DESIGN_BYTES = MAX_DESIGN_BYTES
module.exports.MAX_BODY_BYTES = MAX_BODY_BYTES
