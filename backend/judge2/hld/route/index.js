'use strict'
// Why this file exists: before any number can be worked out, the judge must know, for each endpoint, which parts a request
// really goes through: caller -> entry part -> load balancer, gateway or CDN -> the server that serves it (by its Serves list)
// -> the parts that server calls (22 section 3, "Paths"). This module answers that from the drawing alone: it knows nothing
// of hit ratios, capacity or faults, so shape rules, costs and the engine can all build on the same answer.
//
// A problem with a path (a caller with no arrow, an endpoint nobody serves) is DATA in `problems`, never an exception:
// the shape rules of phase H6 turn it into a Design Error that lists every problem at once (21 section 6.1).
const { deepFreeze } = require('../load/freeze')

// Why built once per drawing, not per endpoint: every endpoint walks the same arrows, and 22 section 1 asks for no repeated
// work. out lists keep the arrows' drawing order so the walk, and so its output, is deterministic.
function indexDesign(design) {
  const byId = new Map(design.parts.map((p) => [p.id, p]))
  const out = new Map(design.parts.map((p) => [p.id, []]))
  for (const a of design.arrows) out.get(a.from).push(a.to)
  return { byId, out }
}

// Why: one endpoint's path. `ep` is a ProblemSpec endpoint, `idx` the index above, `design` the DesignGraph.
function routeEndpoint(ep, idx, design) {
  const { byId, out } = idx
  const problems = []

  // A server serves an endpoint only when it has the endpoint in its Serves list (21 section 6.2); nothing else decides.
  const isServing = (p) => p.route === 'code' && p.serves.includes(ep.key)
  if (!design.parts.some(isServing)) problems.push({ code: 'no_part_serves', endpoint: ep.key })

  // `carries(id)`: does a request that arrives at this part get to a serving part by passing only through forwarding parts?
  // Memoised, so a part shared by many routes is judged once. A part on the current stack is a cycle: it is skipped and
  // reported, so a drawing with a loop cannot hang the judge.
  const memo = new Map()
  const onStack = new Set()
  const cycles = new Set()
  const carries = (id) => {
    if (memo.has(id)) return memo.get(id)
    const part = byId.get(id)
    let result = false
    if (isServing(part)) result = true
    else if (part.route === 'front') {
      onStack.add(id)
      for (const next of out.get(id)) {
        if (onStack.has(next)) {
          cycles.add(id)
          cycles.add(next)
        } else if (carries(next)) result = true
      }
      onStack.delete(id)
    }
    memo.set(id, result)
    return result
  }
  // the next parts a request can take from `id` (only those that lead on to a serving part, never a client)
  const carryingNext = (id) => out.get(id).filter((n) => byId.get(n).route !== 'source' && carries(n))

  // callers: each one the description lists for this endpoint, with the client parts that stand for it on the canvas
  const callers = ep.calledBy.map((callerId) => {
    const clients = design.parts.filter((p) => p.route === 'source' && p.caller === callerId).map((p) => p.id)
    const entry = []
    for (const c of clients) for (const n of carryingNext(c)) if (!entry.includes(n)) entry.push(n)
    const reached = entry.length > 0
    if (clients.length === 0) problems.push({ code: 'caller_not_on_canvas', caller: callerId })
    else if (!reached) {
      problems.push({
        code: 'caller_cannot_reach',
        caller: callerId,
        // has an arrow at all, or none: the two need different advice
        hasArrow: clients.some((c) => out.get(c).length > 0),
        // servers the request reaches that do not list this endpoint in their Serves list: the usual cause
        reachesNonServing: nonServingReached(clients, byId, out, ep),
      })
    }
    return { id: callerId, clients, entry, reached }
  })

  // Order the parts a request passes through, sources first: a depth-first walk reversed gives an order where every arrow
  // goes from an earlier part to a later one, which is what the cost step needs to push shares forward in one pass. The walk
  // takes arrows last-drawn first so that, once reversed, parts of equal rank come out in drawing order (api_a, api_b, api_c).
  const visited = new Set()
  const postorder = []
  const walk = (id) => {
    visited.add(id)
    if (!isServing(byId.get(id))) for (const n of carryingNext(id).reverse()) if (!visited.has(n)) walk(n)
    postorder.push(id)
  }
  const roots = callers.flatMap((c) => c.clients).reverse()
  for (const client of roots) if (!visited.has(client) && carryingNext(client).length > 0) walk(client)
  const order = postorder.reverse()

  // edges carry weights: where a part has several next parts, its traffic is shared in proportion to their units (a load
  // balancer spreads requests over server copies evenly, so a group of 22 takes twice the share of a group of 11). The weight
  // is left unrounded: three thirds add up to exactly 1, and the cost step rounds its final counts once.
  const nodes = []
  const edges = []
  const servingIds = []
  for (const id of order) {
    const part = byId.get(id)
    if (part.route === 'source') nodes.push({ part: id, as: 'client' })
    else if (isServing(part)) {
      nodes.push({ part: id, as: 'serving' })
      servingIds.push(id)
    } else nodes.push({ part: id, as: 'front' })
    if (isServing(part)) continue
    const nexts = carryingNext(id)
    const total = nexts.reduce((sum, n) => sum + byId.get(n).units, 0)
    for (const n of nexts) edges.push({ from: id, to: n, weight: byId.get(n).units / total })
  }

  // the parts each serving part calls: everything reachable from it by arrows, nearest first. Parts already on the request
  // path (callers, forwarding parts, servers) are not "called", so a server that points back at the load balancer adds nothing.
  const onPath = new Set(order)
  const serving = servingIds.map((sid) => {
    const calls = []
    const seen = new Set([sid])
    let frontier = [sid]
    for (let depth = 1; frontier.length > 0; depth++) {
      const next = []
      for (const u of frontier) {
        for (const v of out.get(u)) {
          if (seen.has(v) || onPath.has(v) || byId.get(v).route === 'source') continue
          seen.add(v)
          calls.push({ part: v, depth })
          next.push(v)
        }
      }
      frontier = next
    }
    return { part: sid, calls }
  })

  if (cycles.size > 0) problems.push({ code: 'cycle', parts: [...cycles].sort() })
  const ok = servingIds.length > 0 && callers.every((c) => c.reached)
  return { endpoint: ep.key, ok, callers, nodes, edges, serving, problems }
}

// Why only for a caller that did not get through: it explains WHY (the request reached servers, but none lists the endpoint),
// which is what the reader needs to hear; for a working path it would only cost time. Walks forwarding parts only.
function nonServingReached(clients, byId, out, ep) {
  const found = []
  const seen = new Set()
  const stack = [...clients]
  while (stack.length > 0) {
    const u = stack.pop()
    for (const v of out.get(u)) {
      if (seen.has(v)) continue
      seen.add(v)
      const p = byId.get(v)
      if (p.route === 'front') stack.push(v)
      else if (p.route === 'code' && !p.serves.includes(ep.key)) found.push(v)
    }
  }
  return found.sort()
}

// Why: Paths for every endpoint of the problem, in the problem's order. Pure: the same spec and design always give a deep-equal result.
function computePaths(spec, design) {
  const idx = indexDesign(design)
  return deepFreeze(spec.endpoints.map((ep) => routeEndpoint(ep, idx, design)))
}

// Why an accessor: callers hold an array (no author-controlled keys), and want one endpoint's path by its key
function pathFor(paths, endpointKey) {
  return paths.find((p) => p.endpoint === endpointKey) ?? null
}

module.exports = { computePaths, pathFor }
