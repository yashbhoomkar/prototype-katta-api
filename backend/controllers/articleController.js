// controller: decides what to do when a route is hit
const { etagOf } = require('../services/contentStore')
const { sendCached } = require('./cache')
const { SECTIONS } = require('../models/Article')

// the controller is built once per store so the per-section list cache lives as long as the process
// gated = sign-in is required for paid articles; free ones stay open (tech.katta.cc's rule)
const createArticleController = (store, gated = false) => {
  // `private` when gated, because the same address answers a reader and a visitor differently, so a shared cache must not keep either
  const scope = gated ? 'private' : 'public'
  // builds the header-only list for one section (or all); it runs at most once per section because listFor caches the result
  const summaries = (section) =>
    store.list
      .filter((a) => !section || a.section === section)
      .map(({ section: s, slug, group, no, tag, access, date, updated, title, dek, readingMinutes, fig }) => ({
        section: s, slug, group, no, tag, access, date, updated, title, dek, readingMinutes, ...(fig && { fig }),
      }))
  // lazy per-section cache: the store is immutable after startup, so each list is serialized and hashed on first request only
  const lists = new Map()
  const listFor = (section) => {
    if (!lists.has(section)) {
      // groups travel with the list so the page can name its groups without a second request (tech.katta.cc keeps them in site.json);
      // problemLinks too, so a "try it" card and the "Solve it" button resolve without asking for problems one by one
      const json = JSON.stringify({ articles: summaries(section), groups: store.groups, problemLinks: store.problemLinks })
      lists.set(section, { json, etag: etagOf(json) })
    }
    return lists.get(section)
  }

  // an unknown section is a client mistake; say so (400) rather than return an empty list that hides the typo
  // WHY the list is public even when sign-in is required: the sidebar, search and the landing need titles before anyone signs in, and the
  // list holds only headers (tech.katta.cc does the same)
  const getArticles = (req, res) => {
    const { section } = req.query
    if (section !== undefined && !SECTIONS.includes(section)) {
      return res.status(400).json({ error: `section must be one of ${SECTIONS.join(', ')}` })
    }
    const { json, etag } = listFor(section)
    sendCached(req, res, json, etag, scope)
  }

  // bodies and ETags were precomputed at load, so this does no work per request
  const getArticle = (req, res) => {
    const entry = store.bySlug.get(req.params.slug)
    if (!entry) return res.status(404).json({ error: 'Article not found' })
    // WHY the preview is chosen here and not by a guard: a guard would answer 401 and the page could not show the header and the sign-in card
    const open = !gated || entry.access === 'free' || Boolean(req.user)
    if (open) return sendCached(req, res, entry.json, entry.etag, scope)
    sendCached(req, res, entry.previewJson, entry.previewEtag, scope)
  }

  return { getArticles, getArticle }
}

module.exports = { createArticleController }
