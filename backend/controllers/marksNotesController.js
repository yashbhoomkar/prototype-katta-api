// controller: the signed-in reader's bookmarks ("marks") and notes on problems. Used by routes/me.js (/v1/me/marks and /v1/me/notes).
const Mark = require('../models/Mark')
const Note = require('../models/Note')
const { MAX_NOTE_LENGTH } = require('../models/Note')
const { signedOutAfterWrite } = require('../services/accountDeletion')

// problemStore is the loaded problem files, used to refuse new rows for unknown problems and to hide rows for removed ones
// (its Map lookups are safe for slugs like constructor, which a plain object lookup would treat as present)
const createMarksNotesController = (problemStore) => {
  // one query for the whole list; a removed problem is left out but its row stays in case the slug comes back
  const getMarks = async (req, res) => {
    // _id breaks ties so two marks made in the same millisecond keep a stable order
    const rows = await Mark.find({ userId: req.user._id }, { _id: 0, slug: 1 }).sort({ at: 1, _id: 1 }).lean()
    res.status(200).json({ marks: rows.map((r) => r.slug).filter((slug) => problemStore.bySlug.has(slug)) })
  }

  // the route has already refused unknown problems
  const putMark = async (req, res) => {
    const key = { userId: req.user._id, slug: req.params.slug }
    // $setOnInsert keeps the first time, so a repeat does not move the mark down the list; the unique key is the whole filter,
    // so MongoDB retries a lost insert race itself
    await Mark.updateOne(key, { $setOnInsert: { at: new Date() } }, { upsert: true })
    // the account may have been deleted while this ran; a mark must not outlive it
    if (await signedOutAfterWrite(req.user._id, () => Mark.deleteOne(key))) return res.status(401).json({ error: 'Signed out' })
    res.status(204).end()
  }

  // 204 whether or not a mark existed, so "unmark" is safe to repeat
  const deleteMark = async (req, res) => {
    await Mark.deleteOne({ userId: req.user._id, slug: req.params.slug })
    res.status(204).end()
  }

  // every note in one query, so a list page needs no request per problem; removed problems are left out like marks
  const getNotes = async (req, res) => {
    const rows = await Note.find({ userId: req.user._id }, { _id: 0, slug: 1, text: 1, updatedAt: 1 }).lean()
    const known = rows.filter((r) => problemStore.bySlug.has(r.slug))
    res.status(200).json({ notes: Object.fromEntries(known.map(({ slug, text, updatedAt }) => [slug, { text, updatedAt }])) })
  }

  // the route has checked only the slug's shape, because clearing a note must work for a removed problem too
  const putNote = async (req, res) => {
    // a request with no body has no req.body at all; it must be a 400, not a 500
    const { text } = req.body || {}
    if (typeof text !== 'string') return res.status(400).json({ error: 'text must be a string' })
    // length counts UTF-16 units, the same way the answer's limit does
    if (text.length > MAX_NOTE_LENGTH) return res.status(400).json({ error: `text must be at most ${MAX_NOTE_LENGTH} characters` })
    const key = { userId: req.user._id, slug: req.params.slug }
    // an emptied editor means "no note", so nothing blank is kept
    if (text.trim() === '') {
      await Note.deleteOne(key)
      return res.status(200).json({ text: '', updatedAt: null })
    }
    // only storing needs a real problem, so the table cannot fill with notes on things that do not exist
    if (!problemStore.bySlug.has(key.slug)) return res.status(404).json({ error: 'Problem not found' })
    const updatedAt = new Date()
    // stored as sent: indentation and trailing lines are the reader's own
    await Note.updateOne(key, { $set: { text, updatedAt } }, { upsert: true })
    // the account may have been deleted while this ran; a note must not outlive it
    if (await signedOutAfterWrite(req.user._id, () => Note.deleteOne(key))) return res.status(401).json({ error: 'Signed out' })
    res.status(200).json({ text, updatedAt })
  }

  return { getMarks, putMark, deleteMark, getNotes, putNote }
}

module.exports = { createMarksNotesController }
