// controller: decides what to do when a route is hit
const { DIFFICULTIES } = require('../models/Problem')
const { etagOf } = require('../services/contentStore')
const { sendCached } = require('./cache')
const { acceptanceOf } = require('../services/finalStats')

// problems are always public (the site is free), so shared caches may keep them
const SCOPE = 'public'

// the store is immutable after startup, so the controller only filters and serves precomputed entries
// judgeStore holds the judge files (services/judgeStore.js); without one (older tests build apps without it) no problem has a judge
// stats is { readAll, readOne } from services/finalStats.js (the submission counters); without it (older tests build apps with no database) every problem reads as
// no submissions, so the response keeps one shape
const createProblemController = (store, judgeStore, stats, solutionStore) => {
  // an unknown difficulty is a client mistake; say so (400) rather than return an empty list that hides the typo
  // topic is free-form: new topics appear with content, so an unmatched one is just an empty list
  const getProblems = async (req, res) => {
    const { difficulty, topic } = req.query
    if (difficulty !== undefined && !DIFFICULTIES.includes(difficulty)) {
      return res.status(400).json({ error: `difficulty must be one of ${DIFFICULTIES.join(', ')}` })
    }
    // WHY ONE read for the whole list: the counters are one tiny row per problem, so the acceptance column costs a single query however many problems there are
    // (never one per row); it is started after the cheap 400 above so a bad request costs no query
    const counts = stats ? await stats.readAll() : new Map()
    // header fields only, so the list stays small however long the problem bodies get
    const problems = store.list
      .filter((p) => (!difficulty || p.difficulty === difficulty) && (!topic || p.topics.includes(topic)))
      .map(({ slug, number, title, difficulty, topics, updated }) => {
        const c = counts.get(slug)
        return { slug, number, title, difficulty, topics, updated, submissions: c ? c.submissions : 0, acceptance: acceptanceOf(c) }
      })
    // the list is tiny and topic is unbounded, so it is hashed per request instead of cached per query
    const json = JSON.stringify({ problems })
    sendCached(req, res, json, etagOf(json), SCOPE)
  }

  // a missing slug must be a JSON 404 the frontend can show, not an HTML error page
  const getProblem = async (req, res) => {
    const entry = store.bySlug.get(req.params.slug)
    if (!entry) return res.status(404).json({ error: 'Problem not found' })
    // one lookup by the unique slug index, and only after the 404 so an unknown slug costs no query
    const c = stats ? await stats.readOne(entry.slug) : null
    // WHY the two fields are spliced into the precomputed body and not the body rebuilt: the body is large and fixed, and JSON.stringify of an object always ends with
    // "}", so appending keeps the per-request work to a small concatenation and one hash; the ETag is of what is sent, so it changes exactly when the figures do
    const json = `${entry.json.slice(0, -1)},"submissions":${c ? c.submissions : 0},"acceptance":${JSON.stringify(acceptanceOf(c))}}`
    sendCached(req, res, json, etagOf(json), SCOPE)
  }

  // the public part of a problem's judge (JUDGE.md 10): the same for everyone and holding nothing hidden, so it is public and cacheable
  // WHY the same 404 for an unknown slug and a problem with no judge: to a reader there is nothing here either way, and the body is the one the problem route gives
  const getJudge = (req, res) => {
    const entry = judgeStore && judgeStore.bySlug.get(req.params.slug)
    if (!entry) return res.status(404).json({ error: 'Problem not found' })
    sendCached(req, res, entry.json, entry.etag, SCOPE)
  }

  // the reference solution (canvas, files and the write-up slot): signed-in readers only, and never cached
  // WHY only sign-in is checked here (by the route's guard) and not "has this reader submitted": the page decides when to offer it (a first submission or time spent) and
  // offers "Show anyway" after a warning, so the server must answer whenever the reader is signed in
  // WHY no-store: the body is for signed-in readers, so no shared cache or back-button copy may hand it to someone who is signed out
  // WHY the same 404 for an unknown slug and a problem with no solution yet: to a reader there is nothing to show either way
  const getSolution = (req, res) => {
    const entry = solutionStore && solutionStore.bySlug.get(req.params.slug)
    if (!entry || !store.bySlug.has(req.params.slug)) return res.status(404).json({ error: 'Solution not found' })
    res.set('Cache-Control', 'no-store')
    res.status(200).type('application/json').send(entry.json)
  }

  return { getProblems, getProblem, getJudge, getSolution }
}

module.exports = { createProblemController }
