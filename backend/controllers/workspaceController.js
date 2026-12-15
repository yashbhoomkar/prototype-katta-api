// controller: the signed-in reader's workspace (written answer and canvas) for one problem
const Workspace = require('../models/Workspace')
const Progress = require('../models/Progress')
const { MAX_ANSWER_LENGTH, MAX_DESIGN_BYTES } = require('../models/Workspace')
const { isObject } = require('../models/rules')

// the fields the client may see; a whitelist so userId and _id never leak
const publicWorkspace = (w) => (w ? { answer: w.answer, design: w.design, version: w.version, updatedAt: w.updatedAt } : null)
const FIELDS = { _id: 0, answer: 1, design: 1, version: 1, updatedAt: 1 }

// each rule names its field, so an autosave failure tells the page what to fix; returns a message, or null when the body is fine
const validateBody = (body) => {
  const { answer, design, version } = body || {}
  if (typeof answer !== 'string') return 'answer must be a string'
  // length counts UTF-16 units, which is cheap and never lets through more than the limit
  if (answer.length > MAX_ANSWER_LENGTH) return `answer must be at most ${MAX_ANSWER_LENGTH} characters`
  // an array or a number would be valid JSON but is not a canvas; null means nothing drawn yet
  if (design !== null && !isObject(design)) return 'design must be null or an object'
  // bytes, not characters, because the stored size is what we bound; serialized once here
  if (design !== null && Buffer.byteLength(JSON.stringify(design)) > MAX_DESIGN_BYTES) return `design must be at most ${MAX_DESIGN_BYTES} bytes`
  if (!Number.isInteger(version) || version < 0) return 'version must be an integer of 0 or more'
  return null
}

// problemStore is the loaded problem files, used only to refuse slugs that are not problems
const createWorkspaceController = (problemStore) => {
  // runs before the body is parsed, so an unknown slug costs a Map lookup instead of buffering up to 300 kb
  // 404 (not an empty workspace) so the table can never fill with rows for problems that don't exist
  const requireProblem = (req, res, next) => {
    if (!problemStore.bySlug.has(req.params.slug)) return res.status(404).json({ error: 'Problem not found' })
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
    const message = validateBody(req.body)
    if (message) return res.status(400).json({ error: message })
    const { answer, design, version } = req.body
    const userId = req.user._id
    const problem = req.params.slug
    const updatedAt = new Date()

    let saved
    if (version === 0) {
      // a first save is one insert guarded by the unique index, not "look, then insert", so two tabs can't both win
      try {
        saved = await Workspace.create({ userId, problem, answer, design, version: 1, updatedAt })
      } catch (err) {
        // 11000 = duplicate key: another tab saved first
        if (err && err.code === 11000) return conflict(res, userId, problem)
        throw err
      }
    } else {
      // the version is part of the filter and is bumped in the same update, so the check and the write are one atomic step
      saved = await Workspace.findOneAndUpdate(
        { userId, problem, version },
        { $set: { answer, design, updatedAt }, $inc: { version: 1 } },
        { returnDocument: 'after' }
      ).lean()
      // no match = a newer save exists, or the row was deleted meanwhile
      if (!saved) return conflict(res, userId, problem)
    }

    // marks the problem attempted but never touches an existing row ($setOnInsert), so a solved problem stays solved
    // runs after the save, not alongside it: a rejected (409) or failed save must not tick the problem, and the extra
    // round trip is paid once per debounced autosave (about every 5 s), not per keystroke
    await Progress.updateOne(
      { userId, kind: 'problem', slug: problem },
      { $setOnInsert: { status: 'attempted', at: updatedAt } },
      { upsert: true }
    )
    res.status(200).json({ workspace: publicWorkspace(saved) })
  }

  // "start over": 204 whether or not a row existed, so a double click or retry is harmless; progress stays as it is
  const deleteWorkspace = async (req, res) => {
    await Workspace.deleteOne({ userId: req.user._id, problem: req.params.slug })
    res.status(204).end()
  }

  return { requireProblem, getWorkspace, putWorkspace, deleteWorkspace }
}

module.exports = { createWorkspaceController }
