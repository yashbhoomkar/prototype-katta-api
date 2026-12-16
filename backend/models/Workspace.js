// model: one reader's work on one problem (the written answer and the canvas), saved by autosave
const mongoose = require('mongoose')

// limits live here so the controller, the validator and the tests share one definition
// 50,000 characters is far more than an answer needs, yet small enough that a stuck autosave can't fill the database
const MAX_ANSWER_LENGTH = 50000
// fetch with keepalive caps the WHOLE request body at 64 KiB, and the save on leaving the page must always fit; the body is the canvas plus the
// {"canvas":...,"version":N} wrapper, so the canonical canvas gets 63 KiB and the last 1 KiB is room for the wrapper and for a client's own copy
// being a little bigger than ours (unrounded view numbers, whitespace); a full 200-node canvas is about 20 KB, so real work never gets near it
const MAX_CANVAS_BYTES = 64 * 1024 - 1024

// the largest request body each save route accepts, computed from the limits above so they can't drift apart
// 1 KB of slack covers the JSON around the content ({"canvas":...,"version":N}) and a client that adds a little whitespace;
// for the canvas route that makes the limit exactly 64 KiB, the same ceiling keepalive puts on the client
const BODY_SLACK_BYTES = 1024
const CANVAS_BODY_LIMIT = MAX_CANVAS_BYTES + BODY_SLACK_BYTES
// worst case 6 bytes a character (every character escaped as \uXXXX); UTF-8 Devanagari or CJK is 3 bytes a character, so real bodies are smaller
const ANSWER_BODY_LIMIT = 6 * MAX_ANSWER_LENGTH + BODY_SLACK_BYTES

// one row per (user, problem), with the two halves versioned separately so typing an answer never conflicts with dragging a part
// canvas.doc is a String holding the canonical JSON text, not a Mixed object: MongoDB refuses keys that start with $ or contain a dot
// inside $set, and a string lets GET send the canvas back without parsing it
// the defaults are what an untouched half looks like (version 0 = "first save still to come"), so the other half's first save never conflicts
// versionKey false so Mongoose's own __v never sits next to our versions, which clients rely on for conflict detection
const workspaceSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  // the problem slug (not an id): content lives in files, and slugs never change (API-DESIGN rule 5)
  problem: { type: String, required: true },
  answer: {
    text: { type: String, default: '' },
    // counts saves of this half; the PUT must send the version it last saw, so two tabs can't silently overwrite each other
    version: { type: Number, default: 0 },
    // null until the first save of this half, so the page can tell "never saved" from "saved empty"
    updatedAt: { type: Date, default: null },
  },
  canvas: {
    // null before anything is drawn
    doc: { type: String, default: null },
    version: { type: Number, default: 0 },
    updatedAt: { type: Date, default: null },
  },
  // the last save of either half, so "continue where you left off" (API-DESIGN 3.5) needs one field
  updatedAt: { type: Date, required: true },
}, { versionKey: false })

// unique so two first saves can't both insert: the loser gets a duplicate-key error, which becomes the 409; also serves every lookup and the delete by userId
workspaceSchema.index({ userId: 1, problem: 1 }, { unique: true })

module.exports = mongoose.model('Workspace', workspaceSchema)
module.exports.MAX_ANSWER_LENGTH = MAX_ANSWER_LENGTH
module.exports.MAX_CANVAS_BYTES = MAX_CANVAS_BYTES
module.exports.CANVAS_BODY_LIMIT = CANVAS_BODY_LIMIT
module.exports.ANSWER_BODY_LIMIT = ANSWER_BODY_LIMIT
