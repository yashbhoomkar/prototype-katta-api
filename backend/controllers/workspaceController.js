// controller: the signed-in reader's workspace (written answer and canvas) for one problem
const Workspace = require('../models/Workspace')
const Progress = require('../models/Progress')
const { MAX_ANSWER_LENGTH, MAX_DESIGN_BYTES } = require('../models/Workspace')
const { isObject, isSlug } = require('../models/rules')
const { signedOutAfterWrite } = require('../services/accountDeletion')

// the fields the client may see; a whitelist so userId and _id never leak
// design is stored as JSON text (see models/Workspace.js), so it is parsed back here and the API shape stays an object
const publicWorkspace = (w) => (w ? { answer: w.answer, design: w.design === null ? null : JSON.parse(w.design), version: w.version, updatedAt: w.updatedAt } : null)
const FIELDS = { _id: 0, answer: 1, design: 1, version: 1, updatedAt: 1 }

// each rule names its field, so an autosave failure tells the page what to fix
// returns { message } for a bad body, or the checked values with design already serialized: it must be stringified to measure
// its size, so the same text is what gets stored (one stringify per save, not two)
const checkBody = (body) => {
  const { answer, design, version } = body || {}
  if (typeof answer !== 'string') return { message: 'answer must be a string' }
  // length counts UTF-16 units, which is cheap and never lets through more than the limit
  if (answer.length > MAX_ANSWER_LENGTH) return { message: `answer must be at most ${MAX_ANSWER_LENGTH} characters` }
  // an array or a number would be valid JSON but is not a canvas; null means nothing drawn yet
  if (design !== null && !isObject(design)) return { message: 'design must be null or an object' }
  // bytes, not characters, because the stored size is what we bound
  // a canvas nested deeper than the stack allows makes JSON.stringify throw a RangeError; that is the client's bad input, not our 500
  let designText = null
  if (design !== null) {
    try {
      designText = JSON.stringify(design)
    } catch (err) {
      if (err instanceof RangeError) return { message: 'design is too deeply nested' }
      throw err
    }
  }
  if (designText !== null && Buffer.byteLength(designText) > MAX_DESIGN_BYTES) return { message: `design must be at most ${MAX_DESIGN_BYTES} bytes` }
  if (!Number.isInteger(version) || version < 0) return { message: 'version must be an integer of 0 or more' }
  return { answer, design, designText, version }
}

// problemStore is the loaded problem files, used only to refuse slugs that are not problems
const createWorkspaceController = (problemStore) => {
  // runs before the body is parsed, so an unknown slug costs a Map lookup instead of buffering up to 300 kb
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
    const workspace = await Workspace.findOne({ userId: req.user._id, problem: req.params.slug }, FIELDS).lean()
    res.status(200).json({ workspace: publicWorkspace(workspace) })
  }

  // the 409 body carries the current copy so the page can offer "keep mine / take theirs" without another request
  const conflict = async (res, userId, problem) => {
    const current = await Workspace.findOne({ userId, problem }, FIELDS).lean()
    return res.status(409).json({ error: 'version_conflict', workspace: publicWorkspace(current) })
  }

  const putWorkspace = async (req, res) => {
    const checked = checkBody(req.body)
    if (checked.message) return res.status(400).json({ error: checked.message })
    const { answer, design, designText, version } = checked
    const userId = req.user._id
    const problem = req.params.slug
    const updatedAt = new Date()

    let saved
    if (version === 0) {
      // a first save is one insert guarded by the unique index, not "look, then insert", so two tabs can't both win
      try {
        saved = await Workspace.create({ userId, problem, answer, design: designText, version: 1, updatedAt })
      } catch (err) {
        // 11000 = duplicate key: another tab saved first
        if (err && err.code === 11000) return conflict(res, userId, problem)
        throw err
      }
      // the first save is what marks the problem attempted; $setOnInsert never touches an existing row, so a solved problem stays solved
      // only here, not on every autosave: otherwise a reader who unticked the problem would have the tick put back by the next autosave
      // runs after the save, not alongside it: a rejected (409) or failed save must not tick the problem
      // a failure here must not become a 500: the workspace is already stored, so the client would retry with version 0 and get a
      // 409 about its own save; the tick is secondary, so the error is logged (by name only, no user data) and the save still answers 200
      try {
        await Progress.updateOne(
          { userId, kind: 'problem', slug: problem },
          { $setOnInsert: { status: 'attempted', at: updatedAt } },
          { upsert: true }
        )
      } catch (err) {
        console.error(`Marking a problem attempted failed: ${err && err.name}`)
      }
    } else {
      // the version is part of the filter and is bumped in the same update, so the check and the write are one atomic step
      saved = await Workspace.findOneAndUpdate(
        { userId, problem, version },
        { $set: { answer, design: designText, updatedAt }, $inc: { version: 1 } },
        { returnDocument: 'after' }
      ).lean()
      // no match = a newer save exists, or the row was deleted meanwhile
      if (!saved) return conflict(res, userId, problem)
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

    // the request's own design object is what was stored, so it is sent back as is instead of parsing the text again
    res.status(200).json({ workspace: { answer: saved.answer, design, version: saved.version, updatedAt: saved.updatedAt } })
  }

  // "start over": 204 whether or not a row existed, so a double click or retry is harmless; progress stays as it is
  const deleteWorkspace = async (req, res) => {
    await Workspace.deleteOne({ userId: req.user._id, problem: req.params.slug })
    res.status(204).end()
  }

  return { requireProblem, requireSlugShape, getWorkspace, putWorkspace, deleteWorkspace }
}

module.exports = { createWorkspaceController }
