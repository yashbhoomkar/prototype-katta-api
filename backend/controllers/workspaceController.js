// controller: the signed-in reader's workspace (the written answer, the canvas and the files) for one problem
const Workspace = require('../models/Workspace')
const Progress = require('../models/Progress')
const { MAX_ANSWER_LENGTH } = require('../models/Workspace')
const { validateCanvas } = require('../models/Canvas')
const { validateFiles } = require('../models/Files')
const { isSlug } = require('../models/rules')
const { signedOutAfterWrite } = require('../services/accountDeletion')

// only these fields are read, so userId and _id never leak and the version of the other half costs nothing extra
const FIELDS = { _id: 0, answer: 1, canvas: 1, files: 1 }

// WHY the response is built as text: the canvas is stored as its canonical JSON text, so splicing it in as is means a read never parses
// (and a save never re-stringifies) up to 63 KB; the text can only have come from validateCanvas's own JSON.stringify, so it is valid JSON
// and cannot inject anything; the small parts still go through JSON.stringify so dates and strings are escaped properly
// a missing half reads as an untouched one ('' / null, version 0, never saved) only so a malformed row can never turn a read into a 500;
// old-shape rows are converted by the startup migration before any traffic, and no code writes that shape any more, so none should exist
const answerJson = (a) => {
  const { text = '', version = 0, updatedAt = null } = a || {}
  return JSON.stringify({ text, version, updatedAt })
}
const canvasJson = (c) => {
  const { doc = null, version = 0, updatedAt = null } = c || {}
  return `{"doc":${doc === null ? 'null' : doc},"version":${version},"updatedAt":${JSON.stringify(updatedAt)}}`
}
// the files half is spliced the same way and for the same reason: doc is the canonical JSON text of the files document (models/Files.js)
// a row saved before the judge has no `files` until the startup migration reaches it; it reads as an untouched half, never as an error
const filesJson = (f) => canvasJson(f)
// the same shape for GET and for the 409 body, so the page needs one parser for "the current copy"
const workspaceJson = (row) => (row ? `{"answer":${answerJson(row.answer)},"canvas":${canvasJson(row.canvas)},"files":${filesJson(row.files)}}` : 'null')

const sendJson = (res, status, json) => res.status(status).type('application/json').send(json)

// the halves differ only in field names, so one writer serves all three; built once so a save does no lookups to find them
// otherDefaults is what the OTHER halves look like in a row this save creates (an untouched half: version 0, nothing in it), set explicitly
// because the half being saved is written by the same update and Mongoose's automatic defaults could collide with those paths
const UNTOUCHED = {
  answer: { 'answer.text': '', 'answer.version': 0, 'answer.updatedAt': null },
  canvas: { 'canvas.doc': null, 'canvas.version': 0, 'canvas.updatedAt': null },
  files: { 'files.doc': null, 'files.version': 0, 'files.updatedAt': null },
}
const HALVES = {
  answer: { field: 'text', otherDefaults: { ...UNTOUCHED.canvas, ...UNTOUCHED.files } },
  canvas: { field: 'doc', otherDefaults: { ...UNTOUCHED.answer, ...UNTOUCHED.files } },
  files: { field: 'doc', otherDefaults: { ...UNTOUCHED.answer, ...UNTOUCHED.canvas } },
}

// each rule names its field, so an autosave failure tells the page what to fix
const versionError = (version) => (Number.isInteger(version) && version >= 0 ? null : 'version must be an integer of 0 or more')

// problemStore is the loaded problem files, used only to refuse slugs that are not problems
// lookup is the components lookup (id -> block spec), so a canvas can only use parts the sidebar offers, with settings its block declares
const createWorkspaceController = (problemStore, lookup) => {
  // runs before the body is parsed, so an unknown slug costs a Map lookup instead of buffering up to 300 KB
  // 404 (not an empty workspace) so the table can never fill with rows for problems that don't exist
  const requireProblem = (req, res, next) => {
    if (!problemStore.bySlug.has(req.params.slug)) return res.status(404).json({ error: 'Problem not found' })
    next()
  }

  // for DELETE only: any well-formed slug is allowed even if the problem was removed from the content, so the reader can
  // clear the data they saved for it; the shape check keeps junk out of the filter
  const requireSlugShape = (req, res, next) => {
    if (!isSlug(req.params.slug)) return res.status(404).json({ error: 'Problem not found' })
    next()
  }

  // null (not 404) before the first save, because "nothing saved yet" is the normal state of a new problem
  const getWorkspace = async (req, res) => {
    const row = await Workspace.findOne({ userId: req.user._id, problem: req.params.slug }, FIELDS).lean()
    sendJson(res, 200, `{"workspace":${workspaceJson(row)}}`)
  }

  // the 409 body carries the current copy of both halves so the page can offer "keep mine / take theirs" without another request
  const conflict = async (res, userId, problem) => {
    const row = await Workspace.findOne({ userId, problem }, FIELDS).lean()
    return sendJson(res, 409, `{"error":"version_conflict","workspace":${workspaceJson(row)}}`)
  }

  // WHY one atomic write per save: the version is part of the filter and is bumped in the same update, so the check and the write cannot
  // be split by another tab; a first save (version 0) is an upsert, so "create the row" and "save this half" are also one step
  // a stale save matches nothing and a lost insert race hits the unique index (11000); both mean someone else got there first, so both are 409
  const saveHalf = async (res, userId, problem, half, content, version) => {
    const { field, otherDefaults } = HALVES[half]
    const now = new Date()
    // the one write, as a function so a lost insert race can run it a second time (below); upsert is a parameter for that
    // upsert only for version 0: a stale save of a later version must never create a row, it must conflict
    // setDefaultsOnInsert off because otherDefaults already says what the other half starts as, and the half being saved must not be defaulted twice
    // includeResultMetadata tells us whether this save created the row, which is the only save that marks the problem attempted
    const write = (upsert) => Workspace.findOneAndUpdate(
      { userId, problem, [`${half}.version`]: version },
      { $set: { [`${half}.${field}`]: content, [`${half}.updatedAt`]: now, updatedAt: now }, $inc: { [`${half}.version`]: 1 }, $setOnInsert: otherDefaults },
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
      if (version !== 0) return conflict(res, userId, problem)
      result = await write(false)
    }
    const saved = result.value
    if (!saved) return conflict(res, userId, problem)

    // only the save that created the row marks the problem attempted: $setOnInsert never touches an existing tick, so a solved problem stays solved,
    // and later saves (of either half) leave the tick alone, so a reader who unticked the problem is not ticked again by the next autosave
    // it runs after the save so a rejected (409) or failed save never ticks the problem; a failure here must not become a 500: the work is already stored,
    // so a retry would 409 on its own save; the tick is secondary, so the error is logged (by name only, no user data) and the save still answers 200
    if (!result.lastErrorObject.updatedExisting) {
      try {
        await Progress.updateOne(
          { userId, kind: 'problem', slug: problem },
          { $setOnInsert: { status: 'attempted', at: now } },
          { upsert: true }
        )
      } catch (err) {
        console.error(`Marking a problem attempted failed: ${err && err.name}`)
      }
    }

    // the user may have been deleted while this request was running (it passed sign-in before the delete committed); checking after the
    // writes sees any deletion that committed before they finished, and then this request removes its own rows (the fast path); anything
    // it misses is swept by the deletion retry during the grace period; one cheap query per save, never on reads
    if (await signedOutAfterWrite(userId, () => Promise.all([
      Workspace.deleteOne({ userId, problem }),
      Progress.deleteOne({ userId, kind: 'problem', slug: problem }),
    ]))) {
      return res.status(401).json({ error: 'Signed out' })
    }

    // only the half that was saved comes back: the page already holds the others
    sendJson(res, 200, half === 'canvas' ? `{"canvas":${canvasJson(saved.canvas)}}` : half === 'files' ? `{"files":${filesJson(saved.files)}}` : `{"answer":${answerJson(saved.answer)}}`)
  }

  // the canvas is checked before anything is written, so a bad autosave can never store a document the page cannot reopen
  const putCanvas = async (req, res) => {
    const { canvas, version } = req.body || {}
    const bad = versionError(version)
    if (bad) return res.status(400).json({ error: bad })
    const checked = validateCanvas(canvas, lookup)
    if (checked.error) return res.status(400).json({ error: checked.error })
    return saveHalf(res, req.user._id, req.params.slug, 'canvas', checked.text, version)
  }

  // the files are checked before anything is written, for the same reason: a save that breaks a limit never reaches the row, and the 400
  // names the file and line (models/Files.js)
  const putFiles = async (req, res) => {
    const { files, version } = req.body || {}
    const bad = versionError(version)
    if (bad) return res.status(400).json({ error: bad })
    const checked = validateFiles(files)
    if (checked.error) return res.status(400).json({ error: checked.error })
    return saveHalf(res, req.user._id, req.params.slug, 'files', checked.text, version)
  }

  const putAnswer = async (req, res) => {
    const { answer, version } = req.body || {}
    if (typeof answer !== 'string') return res.status(400).json({ error: 'answer must be a string' })
    // length counts UTF-16 units, which is cheap and never lets through more than the limit
    if (answer.length > MAX_ANSWER_LENGTH) return res.status(400).json({ error: `answer must be at most ${MAX_ANSWER_LENGTH} characters` })
    const bad = versionError(version)
    if (bad) return res.status(400).json({ error: bad })
    return saveHalf(res, req.user._id, req.params.slug, 'answer', answer, version)
  }

  // "start over": 204 whether or not a row existed, so a double click or retry is harmless; progress stays as it is
  // one delete clears all three halves because they are one row
  const deleteWorkspace = async (req, res) => {
    await Workspace.deleteOne({ userId: req.user._id, problem: req.params.slug })
    res.status(204).end()
  }

  return { requireProblem, requireSlugShape, getWorkspace, putCanvas, putAnswer, putFiles, deleteWorkspace }
}

module.exports = { createWorkspaceController }
