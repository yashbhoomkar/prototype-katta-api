// One reader's work on one problem (the written answer, the canvas and the files), saved by autosave, and the limits on each half.
// Used by repositories/workspaceRepo.js and controllers/workspaceController.js; the limits are shared with the validators.
const mongoose = require('mongoose')

// limits live here so the controller, the validator and the tests share one definition
// 50,000 characters is far more than an answer needs, yet small enough that a stuck autosave can't fill the database
const MAX_ANSWER_LENGTH = 50000
// fetch with keepalive caps the WHOLE request body at 64 KiB, and the save on leaving the page must always fit; the body is the canvas plus the
// {"canvas":...,"version":N} wrapper, so the canonical canvas gets 63 KiB and the last 1 KiB is room for the wrapper and for a client's own copy
// being a little bigger than ours (unrounded view numbers, whitespace); a full 200-node canvas is about 20 KB, so real work never gets near it
const MAX_CANVAS_BYTES = 64 * 1024 - 1024

// the files half (JUDGE.md 9.1): what a reader's code may hold. 40 files of 20 KB, 200 KB in all, counted in UTF-8 bytes, are far more than a
// design needs and keep one row (and one judge run) small; notes are free text per part, so they are bounded the same way
const MAX_FILES = 40
const MAX_FILE_BYTES = 20 * 1024
const MAX_FILES_TOTAL_BYTES = 200 * 1024
const MAX_NOTE_BYTES = 2 * 1024
const MAX_NOTES_TOTAL_BYTES = 40 * 1024
// a file is a Python module of the reader's own, so its name is a Python name; the canvas's `file` field uses the same pattern (models/Canvas.js)
// Why one optional folder: a part may be a folder of files (`link_server/routes.py`, JUDGE.md 3.4), and nothing deeper; both names follow the
// same rule, and the pattern holds no `.`, `..` or leading `/`, so a path can never leave the reader's own files
const FILE_PATH_REGEX = /^[a-z][a-z0-9_]{0,40}(\/[a-z][a-z0-9_]{0,40})?\.py$/
// The one folder kept for the new LLD judge (23-LLD-JUDGE-PLAN.md): `lld/<node id>/<file name>`.
// Why its own pattern: its parts have config and schema files, not only Python. Why exactly three segments: the rule above never allows
// three, so the two cannot overlap, and the only `.` is the one before the extension, so `..` and hidden names cannot be written
const LLD_PATH_REGEX = /^lld\/[a-z0-9]{1,14}\/[a-z][a-z0-9_]{0,40}\.(py|yaml|sql|cql)$/
// the same folder of a C++ draft, which is kept apart (filesCpp below)
const LLD_CPP_PATH_REGEX = /^lld\/[a-z0-9]{1,14}\/[a-z][a-z0-9_]{0,40}\.(cpp|h|yaml|sql|cql)$/
// a client part's `app` is one of the problem's client ids (JUDGE.md 8.1)
const APP_REGEX = /^[a-z][a-z0-9_]{0,31}$/

// the largest request body each save route accepts, computed from the limits above so they can't drift apart
// 1 KB of slack covers the JSON around the content ({"canvas":...,"version":N}) and a client that adds a little whitespace;
// for the canvas route that makes the limit exactly 64 KiB, the same ceiling keepalive puts on the client
const BODY_SLACK_BYTES = 1024
const CANVAS_BODY_LIMIT = MAX_CANVAS_BYTES + BODY_SLACK_BYTES
// worst case 6 bytes a character (every character escaped as \uXXXX); UTF-8 Devanagari or CJK is 3 bytes a character, so real bodies are smaller
const ANSWER_BODY_LIMIT = 6 * MAX_ANSWER_LENGTH + BODY_SLACK_BYTES
// JSON can double a body (newlines, quotes and backslashes are two bytes each, and control characters other than tab, newline and
// carriage return are refused, so nothing grows to six): 200 KB of files and 40 KB of notes come to at most 480 KB, and the paths, ids
// and wrapper fit in the rest of 512 KB (JUDGE.md 10)
const FILES_BODY_LIMIT = 512 * 1024

// one row per (user, problem), with the three halves versioned separately so typing an answer never conflicts with dragging a part or editing a file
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
  // the reader's Python files and the notes per part (JUDGE.md 9.1), saved on their own like the other two halves; doc is the canonical JSON text
  // (every path has a dot and MongoDB refuses dots in field names, so it cannot be an object); the defaults make a row saved before the
  // judge read as an untouched half, and the strict schema would strip every `files` write and the migration without them
  files: {
    doc: { type: String, default: null },
    version: { type: Number, default: 0 },
    updatedAt: { type: Date, default: null },
  },
  // the same design written in C++, a draft of its own. Why beside `files` and not inside it: switching the language must never touch the
  // other draft. A row without it has no C++ yet
  filesCpp: {
    doc: { type: String },
    version: { type: Number },
    updatedAt: { type: Date },
  },
  // the last save of any half, so "continue where you left off" (API-DESIGN 3.5) needs one field
  updatedAt: { type: Date, required: true },
}, { versionKey: false })

// unique so two first saves can't both insert: the loser gets a duplicate-key error, which becomes the 409; also serves every lookup and the delete by userId
workspaceSchema.index({ userId: 1, problem: 1 }, { unique: true })

module.exports = mongoose.model('Workspace', workspaceSchema)
module.exports.MAX_ANSWER_LENGTH = MAX_ANSWER_LENGTH
module.exports.MAX_CANVAS_BYTES = MAX_CANVAS_BYTES
module.exports.CANVAS_BODY_LIMIT = CANVAS_BODY_LIMIT
module.exports.ANSWER_BODY_LIMIT = ANSWER_BODY_LIMIT
module.exports.FILES_BODY_LIMIT = FILES_BODY_LIMIT
module.exports.MAX_FILES = MAX_FILES
module.exports.MAX_FILE_BYTES = MAX_FILE_BYTES
module.exports.MAX_FILES_TOTAL_BYTES = MAX_FILES_TOTAL_BYTES
module.exports.MAX_NOTE_BYTES = MAX_NOTE_BYTES
module.exports.MAX_NOTES_TOTAL_BYTES = MAX_NOTES_TOTAL_BYTES
module.exports.FILE_PATH_REGEX = FILE_PATH_REGEX
module.exports.LLD_PATH_REGEX = LLD_PATH_REGEX
module.exports.LLD_CPP_PATH_REGEX = LLD_CPP_PATH_REGEX
module.exports.APP_REGEX = APP_REGEX
