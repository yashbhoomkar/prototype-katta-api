'use strict'
// Why this file exists: a server copy handles only so many requests at once, and each one that waits for a slow part keeps its
// place (40-REALISTIC-COMPONENTS.md, batch D). Little's law: places used = requests a second x seconds each is held. Both engines
// work it out from the same list, so they agree at rest.
const { capacityOf } = require('../load/capacity')
const { opFor } = require('./ops')

// Why a name in one place: the capacity row, the report and the messages all use it
const HELD_LIMIT = 'requests_in_progress'

// Why from the file and not a kind name: a kind has places to fill when capacity.yaml gives it the limit. null when it has none
function placesOf(capacity, part) {
  const cap = part.capKind === null ? null : capacityOf(capacity, part.capKind, HELD_LIMIT, part.sizes)
  // Why the op `*`: its limit is the request rate that full places cap, not the second limit for bytes
  return cap === null ? null : { perUnit: cap.perUnit, requestLimit: opFor(part.capKind, '*').limit }
}

// Why once per set of rows: which server waits on which row does not change between steps, so no step searches for it again.
// `later` rows are left out (the caller has its answer) and so are `volume` rows (the second limit of a call already counted).
// A row that several servers of one level wait on is split by the share of requests each takes.
function heldPairs(rows, holders) {
  const waits = holders.map((h) => new Set(h.waits))
  const pairs = []
  for (const row of rows) {
    if (row.later || row.volume) continue
    const totals = new Map()
    holders.forEach((h, i) => {
      if (waits[i].has(row.part)) totals.set(h.level, (totals.get(h.level) ?? 0) + h.share)
    })
    holders.forEach((h, i) => {
      const total = totals.get(h.level)
      if (waits[i].has(row.part) && total > 0) pairs.push({ row, server: h.part, weight: h.share / total, own: row.part === h.part })
    })
  }
  return pairs
}

// Why 250 ms: our own estimate (not a documented default) of the short timeout a client sets on a part whose miss the caller
// can survive. Only for a cache read with a store behind it (costs `softRead`); a cache that alone holds the data is waited for
const SOFT_WAIT_MS = 250

// Why one helper for held places and p99 in both engines: a caller gives up on a soft read and treats it as a miss
function callMs(soft, ms, waitMs, hopMs) {
  const full = hopMs + ms + waitMs
  return soft ? Math.min(full, SOFT_WAIT_MS) : full
}

// Why one rule for both engines: the time one call keeps its place. The server's own row is its own work only: no hop, and not
// its queue for CPU, which its request rate limit already judges. Anything else is a call it waits for
function heldMs(own, soft, ms, waitMs, hopMs) {
  return own ? ms : callMs(soft, ms, waitMs, hopMs)
}

// Why the biggest wait is kept: the message names the part that fills the servers. `by`: part id -> places its calls take
function biggestWait(by) {
  let best = null
  for (const x of by) if (best === null || x[1] > best[1]) best = x
  return best === null ? null : best[0]
}

module.exports = { HELD_LIMIT, SOFT_WAIT_MS, placesOf, heldPairs, callMs, heldMs, biggestWait }
