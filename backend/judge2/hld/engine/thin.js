'use strict'
// Why this file exists: a refused request never reaches what is behind it. Without this, turned-away calls and their retries
// keep loading a slow store, so it never recovers and the servers never empty. The timeline asks only for the calls of requests
// that got through the stages BEFORE a part (front parts, then the server, then a reader the server waits for), as measured
// in the step before. A part is never thinned by its own losses: a request that fails at a store did load it. Parts called side
// by side by one server do not thin each other: the drawing does not say which is called first.

// Why once per routing: who is in front of whom is a fact of the drawing, so a step only multiplies.
// Returns `stages` in request order (what feeds each, with weights, and its own rows) and `gates`: row -> what its calls passed
function thinPlan(path, holders, rows, unitsOf) {
  const own = new Map()
  // Why not `later` rows: they are fed by the accepted requests only (planReaders). A row with no group loses nothing
  for (const r of rows) if (!r.later && r.gi >= 0) (own.get(r.part) ?? own.set(r.part, []).get(r.part)).push(r)
  const stages = []
  const known = new Set()
  const add = (part, from) => {
    known.add(part)
    stages.push({ part, from, rows: own.get(part) ?? [] })
  }
  const incoming = new Map()
  for (const e of path.edges) (incoming.get(e.to) ?? incoming.set(e.to, []).get(e.to)).push(e.from)
  // Why the client is left out: nothing is refused before it, and a missing value reads as 1
  for (const n of path.nodes) if (n.as !== 'client') add(n.part, (incoming.get(n.part) ?? []).map((id) => [id, unitsOf(id)]))
  const readers = holders.filter((h) => h.level === 'reader')
  const serving = holders.filter((h) => h.level !== 'reader')
  // Why after the path: a reader that is a server stands behind the servers that wait for it, and can refuse too
  for (const h of readers) if (!known.has(h.part)) add(h.part, serving.filter((s) => s.waits.includes(h.part)).map((s) => [s.part, s.share]))
  const gates = new Map()
  for (const r of rows) {
    if (r.later || known.has(r.part)) continue
    // Why the reader first: what a waited reader calls is behind the server AND the reader
    const deep = readers.filter((h) => h.waits.includes(r.part))
    const by = deep.length > 0 ? deep : serving.filter((h) => h.waits.includes(r.part))
    if (by.length > 0) gates.set(r.part, by.map((h) => [h.part, h.share]))
  }
  return { stages, gates }
}

// Why a weighted mean: parts side by side feed the same part, each with its own share of the requests
function mean(from, values) {
  let sum = 0
  let total = 0
  for (const [id, w] of from) {
    sum += w * (values.get(id) ?? 1)
    total += w
  }
  return total > 0 ? sum / total : 1
}

// Why in request order, in one pass: what reaches a stage is what got out of the ones before it. `keep(rows)` is the share of
// the arriving requests that a stage does not fail. Fills `into` (part -> share reaching it) and `out` (share getting past it)
function throughShares(plan, keep, into, out) {
  for (const s of plan.stages) {
    const reach = mean(s.from, out)
    into.set(s.part, reach)
    out.set(s.part, reach * keep(s.rows))
  }
}

// Why one function: the share of requests whose call of this row is made. 1 for a part nothing stands before
function rowShare(plan, part, into, out) {
  const gate = plan.gates.get(part)
  return gate ? mean(gate, out) : (into.get(part) ?? 1)
}

module.exports = { thinPlan, throughShares, rowShare }
