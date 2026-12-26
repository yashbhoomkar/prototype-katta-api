// controller: the signed-in reader's workspace (the written answer, the canvas and the files) for one problem.
// Checks the request, answers in the page's JSON shape and ticks the problem attempted; the database side is repositories/workspaceRepo.js. Used by routes/me.js.
const workspaceRepo = require('../repositories/workspaceRepo')
const Progress = require('../models/Progress')
const { MAX_ANSWER_LENGTH } = require('../models/Workspace')
const { validateCanvas } = require('../models/Canvas')
const { validateFiles } = require('../models/Files')
const { isSlug } = require('../models/rules')
const { signedOutAfterWrite } = require('../services/accountDeletion')

// WHY the response is built as text: the canvas is stored as its canonical JSON text, so splicing it in as is means a read never parses
// (and a save never re-stringifies) up to 63 KB; the text can only have come from validateCanvas's own JSON.stringify, so it is valid JSON
// and cannot inject anything; the small parts still go through JSON.stringify so dates and strings are escaped properly
// a missing half reads as an untouched one ('' / null, version 0, never saved) only so a malformed row can never turn a read into a 500;
// old-shape rows are converted by the startup migration before any traffic, and no code writes that shape any more, so none should exist
const answerJson = (a) => {
  const { text = '', version = 0, updatedAt = null } = a || {}
  return JSON.stringify({ text, version, updatedAt })
}
// the canvas half is spliced the same way: the stored text goes in as is, and the files half reuses this function
const canvasJson = (c) => {
  const { doc = null, version = 0, updatedAt = null } = c || {}
  return `{"doc":${doc === null ? 'null' : doc},"version":${version},"updatedAt":${JSON.stringify(updatedAt)}}`
}
// the files half is spliced the same way and for the same reason: doc is the canonical JSON text of the files document (models/Files.js)
// a row saved before the judge has no `files` until the startup migration reaches it; it reads as an untouched half, never as an error
const filesJson = (f) => canvasJson(f)
// the same shape for GET and for the 409 body, so the page needs one parser for "the current copy"
const workspaceJson = (row) => (row ? `{"answer":${answerJson(row.answer)},"canvas":${canvasJson(row.canvas)},"files":${filesJson(row.files)}${row.filesCpp ? `,"filesCpp":${filesJson(row.filesCpp)}` : ''}}` : 'null')

// the body is already JSON text, so it is sent as is with the JSON type; res.json would stringify it a second time
const sendJson = (res, status, json) => res.status(status).type('application/json').send(json)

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
    const row = await workspaceRepo.read(req.user._id, req.params.slug)
    sendJson(res, 200, `{"workspace":${workspaceJson(row)}}`)
  }

  // the 409 body carries the current copy of both halves so the page can offer "keep mine / take theirs" without another request
  const conflict = async (res, userId, problem) => {
    const row = await workspaceRepo.read(userId, problem)
    return sendJson(res, 409, `{"error":"version_conflict","workspace":${workspaceJson(row)}}`)
  }

  // Saves one half and answers; the versioned write itself is the repository's (workspaceRepo.saveHalf), this adds what only the HTTP side does:
  // the 409 body, the attempted tick and the signed-out check
  const saveHalf = async (res, userId, problem, half, content, version) => {
    const saved = await workspaceRepo.saveHalf(userId, problem, half, content, version)
    if (!saved) return conflict(res, userId, problem)
    const { row, created, at } = saved

    // only the save that created the row marks the problem attempted: $setOnInsert never touches an existing tick, so a solved problem stays solved,
    // and later saves (of either half) leave the tick alone, so a reader who unticked the problem is not ticked again by the next autosave
    // it runs after the save so a rejected (409) or failed save never ticks the problem; a failure here must not become a 500: the work is already stored,
    // so a retry would 409 on its own save; the tick is secondary, so the error is logged (by name only, no user data) and the save still answers 200
    if (created) {
      try {
        await Progress.updateOne(
          { userId, kind: 'problem', slug: problem },
          { $setOnInsert: { status: 'attempted', at } },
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
      workspaceRepo.remove(userId, problem),
      Progress.deleteOne({ userId, kind: 'problem', slug: problem }),
    ]))) {
      return res.status(401).json({ error: 'Signed out' })
    }

    // only the half that was saved comes back: the page already holds the others
    sendJson(res, 200, half === 'canvas' ? `{"canvas":${canvasJson(row.canvas)}}` : half === 'files' || half === 'filesCpp' ? `{"${half}":${filesJson(row[half])}}` : `{"answer":${answerJson(row.answer)}}`)
  }

  // The canvas and the files are saved the same way: the body's version is checked, then the document, then the save. One handler builder, so the two cannot drift.
  // WHY the document is checked before anything is written: a bad autosave can never store what the page cannot reopen (the canvas), or a file that breaks a
  // limit (the files; the 400 names the file and line, models/Files.js)
  const putDocument = (half, validate) => async (req, res) => {
    const { [half]: doc, version } = req.body || {}
    const bad = versionError(version)
    if (bad) return res.status(400).json({ error: bad })
    const checked = validate(doc)
    if (checked.error) return res.status(400).json({ error: checked.error })
    return saveHalf(res, req.user._id, req.params.slug, half, checked.text, version)
  }
  const putCanvas = putDocument('canvas', (canvas) => validateCanvas(canvas, lookup))
  // WHY lld: the new LLD code screen saves its parts' files here, beside the old judge's
  const putFiles = putDocument('files', (files) => validateFiles(files, { lld: true }))

  const putFilesCpp = putDocument('filesCpp', (files) => validateFiles(files, { language: 'cpp' }))

  // the answer is plain text with its own length limit, so it skips putDocument's validators; the version check and the save are the same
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
    await workspaceRepo.remove(req.user._id, req.params.slug)
    res.status(204).end()
  }

  return { requireProblem, requireSlugShape, getWorkspace, putCanvas, putAnswer, putFiles, putFilesCpp, deleteWorkspace }
}

module.exports = { createWorkspaceController }
