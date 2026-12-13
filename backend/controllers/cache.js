// controller helper: one place for the caching rules, so articles and problems can never drift apart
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

module.exports = { sendCached }
