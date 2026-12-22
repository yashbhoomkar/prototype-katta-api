// The cache's hit ratio at the problem's size (23-LLD-JUDGE-PLAN.md section 6): from the memory limit, eviction policy
// and time to live the reader set, the problem's key skew and data size. Why a model and not the sample: a few hundred
// requests on a few hundred keys cannot show how a cache behaves with hundreds of millions of keys.
//
// The model (Claude's choice, owner to confirm): reads arrive at random (Poisson), evenly over the hot keys and evenly
// over the rest. A key is in the cache for a time that ends when it is evicted or expires; with a rate r of reads and a
// mean time in cache L, the share of reads that hit is rL / (1 + rL).
//   * expiry alone: L = the time to live T (set when written, not renewed by reads);
//   * LRU: an entry goes when it was not read for a time w (Che's approximation), so L = (e^(rw) - 1) / r;
//   * other policies (random, by time to live, noeviction): every key stays a mean time w, so L = w;
//   * both eviction and T: L (1 - e^(-T / L)), the mean of the shorter of the two;
//   * LFU: the most read keys hold the memory.
// w is the value at which the cache is exactly full.
'use strict'

// Why 100: halving a range of 24 orders of magnitude this often leaves no difference that shows in a ratio
const STEPS = 100
// Why that range: from a picosecond to 30,000 years, past any time an entry could stay
const [W_MIN, W_MAX] = [1e-12, 1e12]

// The mean time one key stays in the cache: evicted after about `life` seconds or expired after `ttl`.
function stay(life, ttl) {
  if (life === Infinity) return ttl
  if (ttl === Infinity) return life
  return life * -Math.expm1(-ttl / life)
}

// The share of one key's reads that hit (also the share of time it is in the cache, reads being random).
function share(rate, life, ttl) {
  const x = rate * stay(life, ttl)
  return x === Infinity ? 1 : x / (1 + x)
}

// The mean time a key read `rate` times a second stays when the cache's window is w (see the model above).
const LIFE = {
  lru: (rate, w) => (w === Infinity ? Infinity : Math.expm1(rate * w) / rate),
  even: (rate, w) => w,
}

// Why an error: a ratio that is not a number would make every demand behind the cache one too, and pass every limit
function checked(ratio) {
  if (!Number.isFinite(ratio)) throw new Error(`the hit ratio came out as ${ratio}`)
  return ratio
}

// { keys, topFraction, topShare, readsPerSecond, entryBytes, capacityBytes (Infinity: no limit), policy, ttlSeconds
// (null: never expires) } -> the hit ratio, 0 to 1.
function hitRatio({ keys, topFraction, topShare, readsPerSecond, entryBytes, capacityBytes, policy, ttlSeconds }) {
  // Why checked first: a NaN here turns into a plausible ratio (a NaN memory limit reads as no limit)
  const inputs = { keys, topFraction, topShare, readsPerSecond, entryBytes }
  const bad = Object.keys(inputs).find((name) => !Number.isFinite(inputs[name]))
  if (bad || Number.isNaN(Number(capacityBytes)) || Number.isNaN(Number(ttlSeconds))) throw new Error(`the hit ratio got a ${bad || 'memory limit or time to live'} that is not a number`)
  if (!(keys > 0) || !(readsPerSecond > 0)) return 0
  const hot = Math.min(keys, Math.max(1, Math.round(keys * topFraction)))
  // Why two classes: problem.yaml states the skew as a top fraction and its share; with no rest, all reads are the top's
  const classes = [
    { n: hot, reads: hot === keys ? readsPerSecond : readsPerSecond * topShare },
    { n: keys - hot, reads: readsPerSecond * (1 - topShare) },
  // Why the unread ones left out: with a rate of 0 the LRU formula is 0 / 0, and they neither hit nor take memory
  ].filter((c) => c.n > 0 && c.reads > 0).map((c) => ({ ...c, rate: c.reads / c.n }))
  const ttl = ttlSeconds === null || ttlSeconds === undefined ? Infinity : ttlSeconds
  const slots = capacityBytes / Math.max(1, entryBytes)

  if (policy.includes('lfu')) {
    let free = slots
    let hits = 0
    // Why the hot class first: it is read most, so it is what stays
    for (const c of [...classes].sort((a, b) => b.rate - a.rate)) {
      const p = share(c.rate, Infinity, ttl)
      const held = p > 0 ? Math.min(1, free / (c.n * p)) : 0
      free -= held * c.n * p
      hits += c.reads * held * p
    }
    return checked(hits / readsPerSecond)
  }

  const life = policy.includes('lru') ? LIFE.lru : LIFE.even
  const used = (w) => classes.reduce((sum, c) => sum + c.n * share(c.rate, life(c.rate, w), ttl), 0)
  let w = Infinity
  if (used(Infinity) > slots) {
    let lo = W_MIN
    let hi = W_MAX
    // Why the geometric middle: w may be a microsecond or a month
    for (let i = 0; i < STEPS; i++) {
      const mid = Math.sqrt(lo * hi)
      if (used(mid) > slots) hi = mid
      else lo = mid
    }
    w = lo
  }
  return checked(classes.reduce((sum, c) => sum + c.reads * share(c.rate, life(c.rate, w), ttl), 0) / readsPerSecond)
}

module.exports = { hitRatio }
