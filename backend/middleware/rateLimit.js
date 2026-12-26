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

// WHY a separate counter from createFixedWindow: Submit's limits count only a submission that was really inserted (JUDGE.md 6.1, 13), so a retried, pending or
// refused request must not use up the quota; that needs to look (check) without counting and to count (record) later, in the handler, which a middleware
// that counts on entry cannot do. Same fixed window and the same in-memory choice as above.
// check(key) -> 0 when another may be counted, else the whole seconds to wait; record(key) counts one; forget(key) takes one back
const createQuota = ({ limit, windowMs, now = Date.now }) => {
  const windows = new Map()
  let nextSweep = now() + windowMs
  const live = (key, t) => {
    const w = windows.get(key)
    return w && w.resetAt > t ? w : null
  }
  return {
    check: (key) => {
      const t = now()
      const w = live(key, t)
      return w && w.count >= limit ? Math.max(1, Math.ceil((w.resetAt - t) / 1000)) : 0
    },
    record: (key) => {
      const t = now()
      // expired windows are dropped here, at most once per window, as in createFixedWindow
      if (t >= nextSweep) {
        for (const [k, w] of windows) if (w.resetAt <= t) windows.delete(k)
        nextSweep = t + windowMs
      }
      const w = live(key, t)
      if (w) w.count += 1
      else windows.set(key, { count: 1, resetAt: t + windowMs })
    },
    // takes one back: what was counted in advance turned out to cost nothing
    forget: (key) => {
      const w = live(key, now())
      if (w && w.count > 0) w.count -= 1
    },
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
// WHY a loud guard: if nginx does not send X-Forwarded-For, req.ip is the proxy's own loopback address for every visitor, so all readers
// silently share one 60/min budget; the nginx fix is a server step this code cannot make, so the next best thing is one warning per process
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
// module-level (not per limiter) so the log shows each problem once, not once per limiter or per request
let warnedNoForwardedFor = false
// WHY a separate flag: the two misconfigurations are independent (nginx can send X-Forwarded-For and still not restore the Cloudflare
// visitor IP), so warning about one must not hide the other
let warnedCloudflareIp = false
// WHY the prefix is stripped from both sides: a dual-stack socket reports an IPv4 visitor as ::ffff:a.b.c.d while the header carries a.b.c.d;
// they are the same address, and a correctly configured server must not warn
const stripMapped = (ip) => (typeof ip === 'string' ? ip.trim().replace(/^::ffff:/i, '') : ip)
// WHY it never logs the header or the address: both are visitor data, and the message only has to name the fix
const warnIfProxyHeaderMissing = (req) => {
  if (process.env.NODE_ENV !== 'production') return
  const headers = req.headers || {}
  if (!warnedNoForwardedFor && !headers['x-forwarded-for'] && LOOPBACK.has(req.ip)) {
    warnedNoForwardedFor = true
    console.warn('rate limit: requests reach the API from a loopback address with no X-Forwarded-For, so all visitors share one budget; nginx must send X-Forwarded-For; see ops/DEPLOY.md')
  }
  // WHY compare with CF-Connecting-IP: behind Cloudflare, nginx may send X-Forwarded-For yet leave req.ip as a Cloudflare edge address for
  // everyone; where the real visitor IP is restored the two agree, so a difference means visitors behind one edge share a budget
  const cf = headers['cf-connecting-ip']
  if (!warnedCloudflareIp && typeof cf === 'string' && cf.trim() && stripMapped(cf) !== stripMapped(req.ip)) {
    warnedCloudflareIp = true
    console.warn("rate limit: req.ip differs from CF-Connecting-IP, so visitors behind one Cloudflare edge share a budget; nginx must set real_ip_header CF-Connecting-IP with Cloudflare's set_real_ip_from ranges; see ops/DEPLOY.md")
  }
}

const createIpLimiter = ({ limit = 60, windowMs = 60 * 1000, now = Date.now } = {}) => {
  const hit = createFixedWindow({ limit, windowMs, now })
  return (req, res, next) => {
    // only a warning: limiting behaviour is unchanged, so a misconfigured proxy never turns into an outage
    warnIfProxyHeaderMissing(req)
    const wait = hit(ipKey(req.ip))
    if (wait) return tooMany(res, wait)
    next()
  }
}

// test hook: the once-per-process flag is module state, so a test must be able to start from "not yet warned"
const resetProxyWarning = () => { warnedNoForwardedFor = false; warnedCloudflareIp = false }

module.exports = { createFixedWindow, createQuota, tooMany, createIpLimiter, ipKey, resetProxyWarning }
