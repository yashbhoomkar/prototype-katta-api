'use strict'
// Check `drains_within` (H-G17: "after a burst every queue empties within the problem's limit"). Why: a queue that grows in a burst
// is fine as long as it empties again; a queue that never empties is a design that cannot keep up even when the burst is over.
// params: { within_s, from_s } on a timeline report; from_s is when the burst ended. Queues are the parts whose job is to hold
// work: queue, topic, stream, worker and function. Their queue length is the sum over their limits (the timeline report's series).
// "Equal passes": a queue empty exactly `within_s` seconds after the burst passes.

// Why these roles: a queue holds messages, and a worker or function holds the messages it has not got to yet
const QUEUE_LIKE = new Set(['queue', 'topic', 'stream', 'worker', 'function', 'pipeline'])
// Why 1 request: the queue is a fluid number; under one whole request it is empty for every practical purpose
const EMPTY_BELOW = 1
const EPS = 1e-9

// Why: seconds from `fromS` until the part's queue is empty and stays empty; 0 if it never was above the line after `fromS`;
// null if it is still not empty at the end of the run
function drainTime(report, part, fromS) {
  const first = Math.max(0, Math.ceil((fromS * 1000) / report.stepMs - 1e-9))
  let lastFull = -1
  for (let i = first; i < part.queue.length; i++) if (part.queue[i] >= EMPTY_BELOW) lastFull = i
  if (lastFull === -1) return 0
  if (lastFull === part.queue.length - 1) return null
  return Math.max(0, ((lastFull + 1) * report.stepMs) / 1000 - fromS)
}

module.exports = {
  id: 'drains_within',
  check(report, params) {
    const bad = []
    let checked = 0
    for (const p of report.parts) {
      // Why `reader`: a server that takes its own work off a queue holds a backlog like a worker does
      if (!QUEUE_LIKE.has(p.role) && !p.reader) continue
      checked++
      const t = drainTime(report, p, params.from_s)
      if (t !== null && t <= params.within_s + EPS) continue
      bad.push({
        part: p.id,
        drainedAfterS: t === null ? null : Math.round(t * 10) / 10,
        reason: t === null ? `${p.id} still had a backlog when the run ended` : `${p.id} took ${Math.round(t * 10) / 10} s to empty; the limit is ${params.within_s} s`,
        safe: `Backlog: ${p.id} did not drain in time`,
      })
    }
    if (bad.length === 0) return { pass: true, checked }
    return { pass: false, parts: bad, checked, reason: bad.map((b) => b.reason).join('; ') + '.', safe: bad.map((b) => b.safe).join('; ') }
  },
}
