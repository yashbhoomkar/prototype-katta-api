// middleware: the fixed-window counter that every limiter shares, so the write limiter (per user) and the simulate limiter (per IP) count the same way

// WHY a fixed window, in memory: one process runs the API (ops/DEPLOY.md), so a Map is enough; a fixed window is O(1) per request and a
// burst at a window edge (up to twice the limit across two windows) is harmless at these limits
// returns hit(key) -> 0 when the call is allowed, else the whole seconds to wait; `now` is injectable so a test needs no real clock
const createFixedWindow = ({ limit, windowMs, now = Date.now }) => {
  // key -> { count, resetAt }
  const windows = new Map()
  let nextSweep = now() + windowMs

  return (key) => {
    const t = now()
    // expired windows are deleted here, at most once per window, so the map holds only keys active in the last minute
    // (no timer to start or stop, and the cost is spread over many requests)
    if (t >= nextSweep) {
      for (const [k, w] of windows) if (w.resetAt <= t) windows.delete(k)
      nextSweep = t + windowMs
    }
    let w = windows.get(key)
    if (!w || w.resetAt <= t) {
      w = { count: 0, resetAt: t + windowMs }
      windows.set(key, w)
    }
    w.count += 1
    // at least 1 so a client never gets "retry after 0" and hammers again at once
    return w.count > limit ? Math.max(1, Math.ceil((w.resetAt - t) / 1000)) : 0
  }
}

// the one 429 answer, so every limiter tells clients the same thing and sets the same backoff hint
const tooMany = (res, retryAfter) => {
  res.set('Retry-After', String(retryAfter))
  return res.status(429).json({ error: 'too_many_requests' })
}

// per-IP limiter for the public simulate route: a signed-out reader has no user id to key on, so the IP is the only handle
// 60 a minute is a run a second, far above a reader pressing Run by hand or a debounced live preview, yet stops a script from using
// the CPU for free; req.ip is the real client only when Express trusts the one proxy in front (app.js `trust proxy`), otherwise every
// visitor would share the proxy's address and one bucket
const createIpLimiter = ({ limit = 60, windowMs = 60 * 1000, now = Date.now } = {}) => {
  const hit = createFixedWindow({ limit, windowMs, now })
  return (req, res, next) => {
    const wait = hit(req.ip)
    if (wait) return tooMany(res, wait)
    next()
  }
}

module.exports = { createFixedWindow, tooMany, createIpLimiter }
