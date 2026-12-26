// repository: every read and write of the `workspaces` collection (one row per reader and problem, three halves: answer, canvas, files).
// Used by controllers/workspaceController.js, which keeps the HTTP side; the versioned save is here.
const Workspace = require('../models/Workspace')

// only these fields are read, so userId and _id never leak and the version of the other half costs nothing extra
const FIELDS = { _id: 0, answer: 1, canvas: 1, files: 1, filesCpp: 1 }

// What the OTHER halves look like in a row a save creates (an untouched half: version 0, nothing in it). It is set explicitly because the half being saved is
// written by the same update, and Mongoose's automatic defaults could collide with those paths.
const UNTOUCHED = {
  answer: { 'answer.text': '', 'answer.version': 0, 'answer.updatedAt': null },
  canvas: { 'canvas.doc': null, 'canvas.version': 0, 'canvas.updatedAt': null },
  files: { 'files.doc': null, 'files.version': 0, 'files.updatedAt': null },
}
// the halves differ only in the name of the field that holds the content, so one writer serves all three; built once so a save does no lookups to find them
const HALVES = {
  answer: { field: 'text', otherDefaults: { ...UNTOUCHED.canvas, ...UNTOUCHED.files } },
  canvas: { field: 'doc', otherDefaults: { ...UNTOUCHED.answer, ...UNTOUCHED.files } },
  files: { field: 'doc', otherDefaults: { ...UNTOUCHED.answer, ...UNTOUCHED.canvas } },
  // Why it is in no other half's defaults: a reader who never chooses C++ has no such field
  filesCpp: { field: 'doc', otherDefaults: { ...UNTOUCHED.answer, ...UNTOUCHED.canvas, ...UNTOUCHED.files } },
}

// The reader's row for a problem as plain data, or null before the first save ("nothing saved yet" is the normal state of a new problem).
const read = (userId, problem) => Workspace.findOne({ userId, problem }, FIELDS).lean()

// Saves one half, but only if it is still at the version the page holds. Returns null when someone else got there first (the caller answers 409), else
// { row, created, at }: the saved row (all halves), whether this save created it, and the time written.
// WHY one atomic write per save: the version is part of the filter and is bumped in the same update, so the check and the write cannot be split by another
// tab; a first save (version 0) is an upsert, so "create the row" and "save this half" are also one step. A stale save matches nothing and a lost insert race
// hits the unique index (11000); both mean someone else got there first.
const saveHalf = async (userId, problem, half, content, version) => {
  const { field, otherDefaults } = HALVES[half]
  const at = new Date()
  // the one write, as a function so a lost insert race can run it a second time (below); upsert is a parameter for that
  // upsert only for version 0: a stale save of a later version must never create a row, it must conflict
  // setDefaultsOnInsert off because otherDefaults already says what the other half starts as, and the half being saved must not be defaulted twice
  // includeResultMetadata tells us whether this save created the row, which is the only save that marks the problem attempted
  // Why so for a first C++ save: the row is usually there already and has no filesCpp yet
  const held = half === 'filesCpp' && version === 0 ? { $exists: false } : version
  const write = (upsert) => Workspace.findOneAndUpdate(
    { userId, problem, [`${half}.version`]: held },
    { $set: { [`${half}.${field}`]: content, [`${half}.updatedAt`]: at, updatedAt: at }, $inc: { [`${half}.version`]: 1 }, $setOnInsert: otherDefaults },
    { upsert, returnDocument: 'after', includeResultMetadata: true, setDefaultsOnInsert: false, projection: FIELDS }
  ).lean()
  let result
  try {
    result = await write(version === 0)
  } catch (err) {
    if (!err || err.code !== 11000) throw err
    // 11000 = duplicate key: the row exists but the filter did not match it. Two causes: this half is no longer at version 0 (a real conflict), or
    // the OTHER half's first save inserted the row a moment before ours (a fresh problem, both halves saved together), so this half is still at 0
    // the standard answer to a lost upsert race is to run the same update once more without upsert: it now matches the row in the second case
    // and still matches nothing in the first, which is the 409; the retry never creates the row, so it can't be the save that marks the problem attempted
    if (version !== 0) return null
    result = await write(false)
  }
  if (!result.value) return null
  return { row: result.value, created: !result.lastErrorObject.updatedExisting, at }
}

// Removes the row, all three halves with it (they are one row). Used for "start over" and for the cleanup after a save for a user deleted meanwhile.
const remove = (userId, problem) => Workspace.deleteOne({ userId, problem })

module.exports = { read, saveHalf, remove }
