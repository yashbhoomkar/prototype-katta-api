'use strict'
// Check `under_busy` (22 section 8: `check(report, params) -> pass or a reason`). Why: "no part is over 100 % busy" is the one
// question H-G06, H-G08, H-G10 and H-G12 all ask of a steady report, so it is asked the same way everywhere.
// params: { max_busy } (default 1). "Equal to the limit passes" (21 section 13, row 39): 100 % busy is full, not overloaded.
// Returns { pass, reason, safe, parts }: `reason` has the numbers (for a visible test), `safe` has none (for a hidden one).

// Why a tolerance: busy is rounded to 12 decimals, so exactly at the limit must not read as over it by rounding noise
const EPS = 1e-9
// Why these: the parts a cache's misses fall on
const STORE_ROLES = new Set(['db', 'object_store', 'search'])

// Why words: the limit's name is the capacity table's key ("reads_per_second"), which is not something a reader should have to decode
const BYTE_WORDS = Object.freeze({
  throughput_mb_s: 'bytes a second', network_gbps: 'network bytes a second', bandwidth_gbps: 'bytes a second',
  write_mb_per_second: 'bytes written a second', read_mb_per_second: 'bytes read a second',
})
const limitWords = (limit) => BYTE_WORDS[limit] ?? String(limit).replace(/_per_second$/, ' a second').replace(/_/g, ' ')

// Why no percentage for what is gone: a part (or a shard of a split database) with no unit left can do nothing, and the busy
// figure the engine gives it is only its cap ("100,000 %"), which tells the reader nothing
function lostText(p) {
  if (p.down) return `Nothing is left to do the work of ${p.id}`
  if (p.shardsLost) return `Nothing is left to do the work of ${p.shardsLost} of the ${p.shards} shards of ${p.id}`
  return null
}

module.exports = {
  // Why exported: headroom names the limit that breaks first, in the same words
  limitWords,
  id: 'under_busy',
  check(report, params = {}) {
    const max = params.max_busy ?? 1
    const over = report.parts
      .filter((p) => p.busy > max + EPS)
      .map((p) => ({ part: p.id, limit: p.limit, busy: p.busy, lost: lostText(p) }))
      // the worst first, so the message names the part that matters most; ties keep drawing order (a stable sort)
      .sort((a, b) => b.busy - a.busy)
    if (over.length === 0) return { pass: true }
    const worst = over[0]
    // Why "over 100 %" only for a limit of exactly 1: any other limit is a number the reader was not told, so it is not printed
    const bound = max === 1 ? 'over 100 %' : 'over its limit'
    // Why said here: a store over its limit behind a cache too small for the hot set looks like a store problem only; the
    // hidden sizes go in `reason` (a visible test), never in `safe`
    const short = report.cacheShort && over.some((o) => STORE_ROLES.has(report.parts.find((p) => p.id === o.part).role)) ? report.cacheShort : null
    // Why said: a reader who adds search nodes as shards sees the load stay the same and cannot tell why
    const searched = over.some((o) => report.parts.find((p) => p.id === o.part).groups?.some((g) => g.limit === o.limit && g.everyShard))
    // Why said: more workers than partitions add nothing, which the busy figure alone does not show
    const waiting = (o) => {
      const g = report.parts.find((p) => p.id === o.part).groups?.find((x) => x.limit === o.limit)
      return g?.readers === undefined ? '' : `, as a partition is read by one worker and only ${Math.floor(g.readers)} of its ${g.units} can work`
    }
    const said = over.map((o) => o.lost ?? `${o.part} is ${Math.round(o.busy * 100)} % busy (${limitWords(o.limit)}${waiting(o)})`).join('; ')
    return {
      pass: false,
      parts: over.map(({ part, limit, busy }) => ({ part, limit, busy })),
      // the limit is only said when a percentage is
      reason: `${said}${over.some((o) => !o.lost) ? `; the limit is ${Math.round(max * 100)} %` : ''}.${short ? ` The cache holds ${short.heldGb} of the ${short.hotSetGb} GB that are asked for most, so more lookups reach the store.` : ''}${searched ? ' Every search is sent to every shard, so only more replicas add searches a second; more shards only add room.' : ''}`,
      safe: `${worst.lost ?? `Busiest part: ${worst.part}, ${bound}`}${short ? '; the cache is too small for the data asked for most' : ''}`,
    }
  },
}
