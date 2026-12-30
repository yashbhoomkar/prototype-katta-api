// middleware: the guards every /v1/me route shares, so they are written, ordered and tested in one place
const { createFixedWindow, tooMany } = require('./rateLimit')

// GET and HEAD change nothing, so they need neither the Origin check nor the write limit
const isRead = (method) => method === 'GET' || method === 'HEAD'

// personal data must never sit in a shared cache or the browser's history cache (API-DESIGN rule 3)
// set before anything can fail, so 401, 403 and 429 answers are marked too
const noStore = (req, res, next) => {
  res.set('Cache-Control', 'no-store')
  next()
}

// clientOrigin is one address or a list of them; empty ones (unset, or only slashes) are dropped, so they can never match
const originsOf = (clientOrigin) => [clientOrigin ?? []].flat().map((one) => one.replace(/\/+$/, '')).filter(Boolean)

// the cookie is SameSite=Lax, which is not a full CSRF defence for writes, so a write must also come from our own frontend
// fails closed: with no clientOrigin configured nothing can match, so writes are refused rather than left open
// it runs before requireAuth: it is a header compare, so a forged cross-site request costs no session or user lookup
// (and can't trigger a session renewal write)
// a browser's Origin header never ends in a slash, but an env value easily does ("https://x.cc/"), which would then refuse the real
// frontend on every write; so the configured value is trimmed of trailing slashes once, here (the header itself is compared exactly)
const createRequireOrigin = (clientOrigin) => {
  const allowed = originsOf(clientOrigin)
  return (req, res, next) => {
    if (isRead(req.method)) return next()
    // an unset value gives an empty list, and a missing Origin is undefined, so both fail closed
    if (!allowed.includes(req.get('Origin'))) return res.status(403).json({ error: 'bad_origin' })
    next()
  }
}

// fixed-window limiter per user for writes: a runaway autosave loop or a script can't flood the database
// 120 a minute is far above the ~12 a minute of a debounced autosave, yet stops a loop within seconds
// must run after requireAuth because the key is the user id (an IP would punish everyone behind one office address)
// the counting itself is shared with the simulate limiter (middleware/rateLimit.js), so the two cannot drift apart
const createWriteLimiter = ({ limit = 120, windowMs = 60 * 1000, now = Date.now } = {}) => {
  const hit = createFixedWindow({ limit, windowMs, now })
  return (req, res, next) => {
    if (isRead(req.method)) return next()
    const wait = hit(String(req.user._id))
    if (wait) return tooMany(res, wait)
    next()
  }
}

module.exports = { originsOf, noStore, createRequireOrigin, createWriteLimiter }
