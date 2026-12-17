// controller: decides what to do when a route is hit
const { DIFFICULTIES } = require('../models/Problem')
const { etagOf } = require('../services/contentStore')
const { sendCached } = require('./cache')

// problems are always public (the site is free), so shared caches may keep them
const SCOPE = 'public'

// the store is immutable after startup, so the controller only filters and serves precomputed entries
// judgeStore holds the judge files (services/judgeStore.js); without one (older tests build apps without it) no problem has a judge
const createProblemController = (store, judgeStore) => {
  // an unknown difficulty is a client mistake; say so (400) rather than return an empty list that hides the typo
  // topic is free-form: new topics appear with content, so an unmatched one is just an empty list
  const getProblems = (req, res) => {
    const { difficulty, topic } = req.query
    if (difficulty !== undefined && !DIFFICULTIES.includes(difficulty)) {
      return res.status(400).json({ error: `difficulty must be one of ${DIFFICULTIES.join(', ')}` })
    }
    // header fields only, so the list stays small however long the problem bodies get
    const problems = store.list
      .filter((p) => (!difficulty || p.difficulty === difficulty) && (!topic || p.topics.includes(topic)))
      .map(({ slug, number, title, difficulty, topics, updated }) => ({ slug, number, title, difficulty, topics, updated }))
    // the list is tiny and topic is unbounded, so it is hashed per request instead of cached per query
    const json = JSON.stringify({ problems })
    sendCached(req, res, json, etagOf(json), SCOPE)
  }

  // a missing slug must be a JSON 404 the frontend can show, not an HTML error page
  const getProblem = (req, res) => {
    const entry = store.bySlug.get(req.params.slug)
    if (!entry) return res.status(404).json({ error: 'Problem not found' })
    sendCached(req, res, entry.json, entry.etag, SCOPE)
  }

  // the public part of a problem's judge (JUDGE.md 10): the same for everyone and holding nothing hidden, so it is public and cacheable
  // WHY the same 404 for an unknown slug and a problem with no judge: to a reader there is nothing here either way, and the body is the one the problem route gives
  const getJudge = (req, res) => {
    const entry = judgeStore && judgeStore.bySlug.get(req.params.slug)
    if (!entry) return res.status(404).json({ error: 'Problem not found' })
    sendCached(req, res, entry.json, entry.etag, SCOPE)
  }

  return { getProblems, getProblem, getJudge }
}

module.exports = { createProblemController }
