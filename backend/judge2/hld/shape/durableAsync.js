'use strict'
// Requirement rule `durable_async` (22 section 6.2: "an accepted message is never lost when a worker dies"). Why: once the caller
// has its answer, the work must still get done whatever dies. That asks two things only: the work is kept in a second zone, and
// something picks it up again. Or nothing is left to do, because the server did it all before it answered. A queue or stream that
// hands a message out again does the first two; so does a record in a store that a worker looks at. A part that only forwards
// (a topic with no redelivery) or only remembers (a cache) does not.
const { servingSplit, endpointsFor, readersOf, survivesZoneLoss, arrowsFrom, REDELIVERING_KINDS } = require('./graph')
const { placeWork } = require('./placement')
const { costRowsFor } = require('../load/problemSpec')

// Why grouped: two holders are copies of each other only when they hold the same work, which the drawing shows as a shared
// reader. A queue or store kept for other work, in another zone or regional, keeps nothing of this one.
function byWork(holders) {
  let groups = []
  for (const { part, readers } of holders) {
    const shares = (g) => readers.some((r) => g.readers.has(r))
    const same = groups.filter(shares)
    groups = [...groups.filter((g) => !shares(g)), { parts: [...same.flatMap((g) => g.parts), part], readers: new Set([...same.flatMap((g) => [...g.readers]), ...readers]) }]
  }
  return groups.map((g) => g.parts)
}

// Why a function: what is wrong with one serving part's handling of accepted work, or null when nothing is
function lost(design, spec, derived, ep, served) {
  const { part, direct, split } = served
  const later = costRowsFor(spec, ep.key).some((r) => r.later)
  const queues = direct.filter((c) => REDELIVERING_KINDS.has(c.capKind))
  // Why picked stores only without a queue: when a queue drives the work, a store that some other worker looks at holds none of it
  const picked = new Set(split?.queued ? [] : split?.picked)
  const lookers = (store) => design.arrows.flatMap((a) => (a.from === store ? [a.to] : a.to === store ? [a.from] : [])).filter((id) => split.pickers.includes(id))
  const holders = split?.queued
    ? queues.map((q) => ({ part: q, readers: readersOf(design, q) })).filter((h) => h.readers.length > 0)
    : direct.filter((c) => picked.has(c.id)).map((c) => ({ part: c, readers: lookers(c.id) }))
  if (holders.length > 0) {
    return byWork(holders).every(survivesZoneLoss) ? null : ['single_zone', `what ${part.name} accepts waits in one zone only, so losing that zone loses it.`]
  }
  // nothing holds it: fine only if the server can do all of it before it answers (placement.js says so)
  if (later) {
    const idx = { design, byId: new Map(design.parts.map((p) => [p.id, p])), out: split && arrowsFrom(design) }
    const pathParts = new Set(derived.paths.find((p) => p.endpoint === ep.key).nodes.map((n) => n.part))
    const work = placeWork(spec, ep.key, idx, part.id, direct.map((c) => c.id), pathParts)
    if (work.split.readers.length === 0 && !work.missing.some((m) => m.later)) return null
  }
  if (queues.length > 0) return ['queue_not_read', `what ${part.name} accepts is left where nothing picks it up, so accepted work is never done.`]
  return ['no_redelivery', `work that ${part.name} has accepted is lost when the part doing it dies: nothing keeps it and picks it up again.`]
}

module.exports = {
  id: 'durable_async',
  title: 'Accepted work is not lost',
  why: 'Work that is accepted must be done before the answer, or kept in a second zone until something that can pick it up again has done it.',
  requirement: true,
  // Why this default: the verdict a failing row gets when the row does not say (`on_fail`)
  defaultOnFail: 'not_fault_tolerant',
  severity: 'error',
  check(design, spec, derived, params) {
    const findings = []
    for (const ep of endpointsFor(spec, params)) {
      for (const served of servingSplit(design, spec, derived.paths, ep.key)) {
        const what = lost(design, spec, derived, ep, served)
        if (what) findings.push({ code: what[0], endpoint: ep.key, part: served.part.id, message: `${ep.key}: ${what[1]}` })
      }
    }
    return findings
  },
}
