// controller: the signed-in reader's ticks on articles and problems
const Progress = require('../models/Progress')
const { STATUSES } = require('../models/Progress')
const { signedOutAfterWrite } = require('../services/accountDeletion')

// the URL says "articles" or "problems", the stored kind is singular; one table so the two never drift
const KINDS = { articles: 'article', problems: 'problem' }

// the stores are the loaded content files, used to refuse and to skip slugs that are not content
const createProgressController = ({ articleStore, problemStore }) => {
  const stores = { article: articleStore, problem: problemStore }
  const notFound = { article: 'Article not found', problem: 'Problem not found' }

  // one query returns every tick, so a list page needs one call instead of one per row
  const getProgress = async (req, res) => {
    const rows = await Progress.find({ userId: req.user._id }, { _id: 0, kind: 1, slug: 1, status: 1, at: 1 }).lean()
    const result = { articles: {}, problems: {} }
    for (const { kind, slug, status, at } of rows) {
      // a slug removed from the content would show a tick on nothing, so rows for it are skipped (they stay stored in case it returns)
      if (!stores[kind].bySlug.has(slug)) continue
      result[`${kind}s`][slug] = { status, at }
    }
    res.status(200).json(result)
  }

  // the "Solved" tick by a problem's title (LeetCode's userQuestionStatus): one indexed read (the unique userId, kind, slug key), projected to
  // the two fields sent, so the problem page doesn't have to download every tick of GET /me/progress to show one
  // 404 for an unknown slug, like the PUT, so the page can tell a typo from a problem the reader simply hasn't ticked; null status (not 404) is the normal new-problem state
  const getProblemStatus = async (req, res) => {
    const { slug } = req.params
    if (!problemStore.bySlug.has(slug)) return res.status(404).json({ error: notFound.problem })
    const tick = await Progress.findOne({ userId: req.user._id, kind: 'problem', slug }, { _id: 0, status: 1, at: 1 }).lean()
    res.status(200).json(tick || { status: null })
  }

  // one handler per kind, built from the table, so the article and problem routes share the same checks
  const putProgress = (kind) => async (req, res) => {
    const { slug } = req.params
    // 404 before 400: an unknown slug is wrong whatever the body says, and it keeps ticks off content that doesn't exist
    if (!stores[kind].bySlug.has(slug)) return res.status(404).json({ error: notFound[kind] })
    const { status } = req.body || {}
    if (!STATUSES[kind].includes(status)) {
      return res.status(400).json({ error: `status must be one of ${STATUSES[kind].join(', ')}` })
    }
    const at = new Date()
    // upsert on the unique key, so the first and every later PUT are the same call; the key is the whole filter, so MongoDB retries a lost insert race itself
    await Progress.updateOne({ userId: req.user._id, kind, slug }, { $set: { status, at } }, { upsert: true })
    // same post-write guard as the workspace save: if the account was deleted while this ran, remove the tick just written and say
    // signed out; a failed cleanup is still a 401 (the deletion retry sweeps what is left), a failed check counts as a live account and answers 200 because the write worked (one query per write, none on reads)
    if (await signedOutAfterWrite(req.user._id, () => Progress.deleteOne({ userId: req.user._id, kind, slug }))) {
      return res.status(401).json({ error: 'Signed out' })
    }
    res.status(200).json({ status, at })
  }

  // 204 whether or not a tick existed, so "undo" is safe to repeat
  // an unknown kind is a wrong URL, so it gets the generic 404 like any unmatched route
  const deleteProgress = async (req, res) => {
    // hasOwn, not a plain lookup: names like constructor or __proto__ exist on every object and would otherwise pass as a kind and reach the database as a 500
    if (!Object.hasOwn(KINDS, req.params.kind)) return res.status(404).json({ error: 'Not found' })
    await Progress.deleteOne({ userId: req.user._id, kind: KINDS[req.params.kind], slug: req.params.slug })
    res.status(204).end()
  }

  return { getProgress, getProblemStatus, putArticle: putProgress('article'), putProblem: putProgress('problem'), deleteProgress }
}

module.exports = { createProgressController }
