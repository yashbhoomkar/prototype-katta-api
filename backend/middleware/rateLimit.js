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

// WHY the limiter's key is not the raw address: an IPv6 visitor normally holds a whole /64 (2^64 addresses) and can send from any of them,
// so keying on the full address would give one machine unlimited buckets; the first four hextets (the /64 prefix) are the unit that is
// hard to multiply, and an IPv4-mapped address (::ffff:a.b.c.d, which a dual-stack socket reports for an IPv4 visitor) is the IPv4 itself,
// so the same visitor never gets two buckets; IPv4 stays as it is
// an address that does not parse (it should not happen behind Express) is used as given, which is still a stable key
const ipKey = (ip) => {
  if (typeof ip !== 'string' || !ip.includes(':')) return String(ip)
  // a zone id ("fe80::1%eth0") is local to the machine and not part of the address
  let text = ip.split('%')[0].toLowerCase()
  // an embedded dotted IPv4 tail ("::ffff:1.2.3.4") becomes two hextets so the rest of the code sees only hextets
  const dotted = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number)
    if ([a, b, c, d].some((x) => x > 255)) return ip
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  // "::" stands for the missing run of zero hextets
  const [head, tail, extra] = text.split('::')
  if (extra !== undefined) return ip
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const missing = 8 - left.length - right.length
  if (tail === undefined ? left.length !== 8 : missing < 1) return ip
  const hextets = tail === undefined ? left : [...left, ...Array(missing).fill('0'), ...right]
  if (!hextets.every((h) => /^[0-9a-f]{1,4}$/.test(h))) return ip
  const value = hextets.map((h) => parseInt(h, 16))
  if (value.slice(0, 5).every((v) => v === 0) && value[5] === 0xffff) {
    return `${value[6] >> 8}.${value[6] & 255}.${value[7] >> 8}.${value[7] & 255}`
  }
  return `${value.slice(0, 4).map((v) => v.toString(16)).join(':')}::/64`
}

// per-IP limiter for the public simulate route: a signed-out reader has no user id to key on, so the IP is the only handle
// 60 a minute is a run a second, far above a reader pressing Run by hand or a debounced live preview, yet stops a script from using
// the CPU for free; req.ip is the real client only when Express trusts the one proxy in front (app.js `trust proxy`), otherwise every
// visitor would share the proxy's address and one bucket
const createIpLimiter = ({ limit = 60, windowMs = 60 * 1000, now = Date.now } = {}) => {
  const hit = createFixedWindow({ limit, windowMs, now })
  return (req, res, next) => {
    const wait = hit(ipKey(req.ip))
    if (wait) return tooMany(res, wait)
    next()
  }
}

module.exports = { createFixedWindow, tooMany, createIpLimiter, ipKey }
