// controller: decides what to do when a route is hit
const { etagOf } = require('../services/contentStore')
const { sendCached } = require('./cache')
const { TYPES } = require('../models/Article')

// the controller is built once per store so the per-type list cache lives as long as the process
// gated = sign-in is required, so shared caches must not keep the responses
const createArticleController = (store, gated = false) => {
  // `private` when gated, so shared caches don't keep gated content
  const scope = gated ? 'private' : 'public'
  // builds the header-only list for one type (or all); it runs at most once per type because listFor caches the result
  const summaries = (type) =>
    store.list
      .filter((a) => !type || a.type === type)
      .map(({ slug, type, series, title, dek, updated, readingMinutes }) => ({
        slug, type, series, title, dek, updated, readingMinutes,
      }))
  // lazy per-type cache: the store is immutable after startup, so each list is serialized and hashed on first request only
  const lists = new Map()
  const listFor = (type) => {
    if (!lists.has(type)) {
      const json = JSON.stringify({ articles: summaries(type) })
      const etag = etagOf(json)
      lists.set(type, { json, etag })
    }
    return lists.get(type)
  }

  // an unknown type is a client mistake; say so (400) rather than return an empty list that hides the typo
  const getArticles = (req, res) => {
    const { type } = req.query
    if (type !== undefined && !TYPES.includes(type)) {
      return res.status(400).json({ error: `type must be one of ${TYPES.join(', ')}` })
    }
    const { json, etag } = listFor(type)
    sendCached(req, res, json, etag, scope)
  }

  // bodies and ETags were precomputed at load, so this does no work per request
  const getArticle = (req, res) => {
    const entry = store.bySlug.get(req.params.slug)
    if (!entry) return res.status(404).json({ error: 'Article not found' })
    sendCached(req, res, entry.json, entry.etag, scope)
  }

  return { getArticles, getArticle }
}

module.exports = { createArticleController }
