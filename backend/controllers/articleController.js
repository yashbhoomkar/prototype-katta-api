// controller: decides what to do when a route is hit
const crypto = require('crypto')
const { TYPES } = require('../models/Article')

// 5 minutes fresh, then serve stale for a day while revalidating: browsers and the CDN reuse copies and content changes only on deploy
const CACHE_CONTROL = 'max-age=300, stale-while-revalidate=86400'

// we compare If-None-Match ourselves because `fetch` sends Cache-Control: no-cache, which makes req.fresh false
// true when If-None-Match lists this ETag (or is *); weak tags (W/) count as a match
const matches = (header, etag) =>
  !!header && header.split(',').some((t) => t.trim() === '*' || t.trim().replace(/^W\//, '') === etag)

// ETag/304 lets browsers and the CDN reuse their copy without re-downloading the body
// sends a precomputed JSON string, or 304 when the browser already has it
const sendCached = (req, res, json, etag, scope) => {
  res.set('ETag', etag)
  res.set('Cache-Control', `${scope}, ${CACHE_CONTROL}`)
  if (matches(req.get('If-None-Match'), etag)) return res.status(304).end()
  res.status(200).type('application/json').send(json)
}

// the controller is built once per store so the per-type list cache lives as long as the process
// gated = sign-in is required, so shared caches must not keep the responses
const createArticleController = (store, gated = false) => {
  // `private` when gated, so shared caches don't keep gated content
  const scope = gated ? 'private' : 'public'
  // the list never changes after startup, so build it once per type
  const summaries = (type) =>
    store.list
      .filter((a) => !type || a.type === type)
      .map(({ slug, type, series, title, dek, updated, readingMinutes }) => ({
        slug, type, series, title, dek, updated, readingMinutes,
      }))
  // lazy per-type cache: the store is immutable after startup, so each list is built and hashed once
  const lists = new Map()
  const listFor = (type) => {
    if (!lists.has(type)) {
      const json = JSON.stringify({ articles: summaries(type) })
      const etag = `"${crypto.createHash('sha1').update(json).digest('hex')}"`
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
