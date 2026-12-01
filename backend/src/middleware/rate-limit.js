/**
 * Fixed-window in-memory rate limiter with bounded key capacity.
 * Expired windows are swept at most once per second when the map is full;
 * existing keys are never evicted early so a flood cannot reset an attacker's count.
 */
export function makeLimiter({ maxKeys = 100_000, now = () => Date.now() } = {}) {
  const hits = new Map();
  let sweptAt = -Infinity;

  return function limit(key, max, windowMs) {
    const t = now();
    const h = hits.get(key);
    if (h && t - h.start <= windowMs) {
      h.n += 1;
      return h.n > max;
    }
    if (!h && hits.size >= maxKeys) {
      if (t - sweptAt >= 1_000) {
        sweptAt = t;
        for (const [k, v] of hits) {
          if (t - v.start > v.windowMs) hits.delete(k);
        }
      }
      if (hits.size >= maxKeys) return true;
    }
    hits.set(key, { start: t, n: 1, windowMs });
    return false;
  };
}
