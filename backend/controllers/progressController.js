// controller: the signed-in reader's ticks on articles and problems, plus the judge's Accepted marks beside them (JUDGE.md 9.2).
// Used by routes/me.js (GET and PUT /v1/me/progress...); the marks are read through services/accepted.js.
const Progress = require('../models/Progress')
const { STATUSES } = require('../models/Progress')
const { signedOutAfterWrite } = require('../services/accountDeletion')
const { acceptedMarks, acceptedInfo, hldMarks, hldAcceptedAt } = require('../services/accepted')
const { passedProblems } = require('../gates/hldPassed')
const lldSubmissions = require('../judge2/lld/submit/repo')

// the URL says "articles" or "problems", the stored kind is singular; one table so the two never drift
const KINDS = { articles: 'article', problems: 'problem' }

// the stores are the loaded content files, used to refuse and to skip slugs that are not content
// withAccepted adds the judge's Accepted marks to the two reads (JUDGE.md 9.2); off where there is no judge, so those apps answer exactly what they always did
// withHldPassed adds the problems whose design passed the HLD judge; on where that judge's Submit is, so other apps answer as before
// withLldPassed adds the problems solved on the LLD judge's Submit, the same way
const createProgressController = ({ articleStore, problemStore, withAccepted = false, withHldPassed = false, withLldPassed = false }) => {
  const stores = { article: articleStore, problem: problemStore }
  const notFound = { article: 'Article not found', problem: 'Problem not found' }

  // one query returns every tick, so a list page needs one call instead of one per row
  const getProgress = async (req, res) => {
    // the reads start together: they are independent, so a list page waits for the slowest one, not the sum
    const [rows, accepted, hld, passed, solved] = await Promise.all([
      Progress.find({ userId: req.user._id }, { _id: 0, kind: 1, slug: 1, status: 1, at: 1 }).lean(),
      withAccepted ? acceptedMarks(req.user._id) : null,
      withAccepted ? hldMarks(req.user._id) : null,
      withHldPassed ? passedProblems(req.user._id) : null,
      withLldPassed ? lldSubmissions.passedProblems(req.user._id) : null,
    ])
    const result = { articles: {}, problems: {} }
    for (const { kind, slug, status, at } of rows) {
      // a slug removed from the content would show a tick on nothing, so rows for it are skipped (they stay stored in case it returns)
      if (!stores[kind].bySlug.has(slug)) continue
      result[`${kind}s`][slug] = { status, at }
    }
    // the Accepted marks are their own map, beside the ticks (JUDGE.md 9.2): `problems` stays ticks only, and unticking never touches a mark
    // (a problem removed from the content is left out, like a tick on one)
    if (accepted) {
      result.accepted = {}
      // the slugs whose Accepted marks are all "solved with solution", beside the map, so a list can label those rows without a request each
      result.solvedWithSolution = []
      for (const [slug, at] of accepted.at) {
        if (!problemStore.bySlug.has(slug)) continue
        result.accepted[slug] = at
        if (accepted.assisted.has(slug)) result.solvedWithSolution.push(slug)
      }
      // the design half's marks, beside `accepted` (JUDGE.md 9.2): a slug is here once Design Accepted or Accepted was reached; never changes `accepted` or the solved counts
      result.hldAccepted = {}
      for (const [slug, at] of hld) if (problemStore.bySlug.has(slug)) result.hldAccepted[slug] = at
    }
    // { slug: date } of the passes on the HLD judge, kept apart from the old judge's marks above (a removed problem is left out, like theirs)
    if (passed) result.hldPassed = Object.fromEntries([...passed].filter(([slug]) => problemStore.bySlug.has(slug)))
    // { slug: date } of the problems Solved on the LLD judge, the same shape
    if (solved) result.lldPassed = Object.fromEntries([...solved].filter(([slug]) => problemStore.bySlug.has(slug)))
    res.status(200).json(result)
  }

  // the "Solved" tick by a problem's title (LeetCode's userQuestionStatus): one indexed read (the unique userId, kind, slug key), projected to
  // the two fields sent, so the problem page doesn't have to download every tick of GET /me/progress to show one
  // 404 for an unknown slug, like the PUT, so the page can tell a typo from a problem the reader simply hasn't ticked; null status (not 404) is the normal new-problem state
  const getProblemStatus = async (req, res) => {
    const { slug } = req.params
    if (!problemStore.bySlug.has(slug)) return res.status(404).json({ error: notFound.problem })
    const [tick, accepted, hldAt] = await Promise.all([
      Progress.findOne({ userId: req.user._id, kind: 'problem', slug }, { _id: 0, status: 1, at: 1 }).lean(),
      withAccepted ? acceptedInfo(req.user._id, slug) : undefined,
      withAccepted ? hldAcceptedAt(req.user._id, slug) : undefined,
    ])
    // acceptedAt comes from the submissions, so it is there whatever the tick says (JUDGE.md 9.2)
    // solvedWithSolution says the Accepted was only ever of a design copied from the solution: the page shows "Solved with solution" and not "Solved"
    res.status(200).json({ ...(tick || { status: null }), ...(withAccepted && { acceptedAt: accepted.at, solvedWithSolution: accepted.assisted, hldAcceptedAt: hldAt }) })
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
