'use strict'
// Why this file exists: the engine needs, for each endpoint, "which part does what, how many times, per request" (22 section 3,
// DeclaredCosts), e.g. `link_cache.get x1; links_db.read x0.1; link_cache.set x0.1`. The counts come from the problem's hld.yaml
// by ROLE ("a cache get"); this module maps each role to the parts of the drawing that play it on the endpoint's path, shares a
// count between the parts that share a role, and applies the two conventions that reshape counts:
//   * a CDN answers `cdn_hit_ratio` of the requests that reach it; only the miss share goes on to the origin (21 section 13, row 24)
//   * a cache answers `cache_hit_ratio` of the lookups; a row that follows that ratio is 0 when the drawing has no cache,
//     so a drawing without a cache sends every lookup to the store (hld.yaml says "the miss share is then 1")
// Counts are per ENDPOINT request, and every row carries two: `count`, the calls (latency, loss and the "calls per request" lines
// read it), and `work`, what those calls spend of the part's limit (count x the request units of the item's size, engine/ops.js
// unitsFor). Demand on a part = the endpoint's rate x `work`, summed over endpoints (22 section 4). `work` equals `count` wherever
// no item size applies. It is worked out here, once per drawing, so no engine step repeats it.
const { deepFreeze } = require('../load/freeze')
const { hiddenValue, costRowsFor, HIT_RATIO_RE, r12 } = require('../load/problemSpec')
const { unitsFor } = require('../engine/ops')

// Why optional: a cache or a CDN is an improvement, not a need. A drawing without one is still a complete answer, so a row
// for it is dropped quietly (and listed in `skipped`). A missing database or queue is a real gap (H-G03), listed in `missing`.
const OPTIONAL_ROLES = new Set(['cache', 'cdn'])

// Why a function: the value of a row depends on the drawing. A fixed number is itself. A scaled row is times x the hidden
// number, or times x (1 - the number) when `complement`. If the number is a role's hit ratio and the drawing has no part of
// that role where it matters, the thing that would have absorbed requests is absent, so its ratio is 0.
function rowValue(count, spec, roleIsPresent) {
  if (count.factor === null) return count.value
  const m = HIT_RATIO_RE.exec(count.factor)
  const raw = hiddenValue(spec, count.factor)
  const factor = m && !roleIsPresent(m[1]) ? 0 : raw
  return count.value * (count.complement ? 1 - factor : factor)
}

// Why one function per endpoint: costs are independent between endpoints, and the engine sums them later.
function costsForEndpoint(spec, ep, path, idx) {
  const { byId } = idx
  const rows = costRowsFor(spec, ep.key)
  const missing = []
  const skipped = []

  // 1. How much of the endpoint's traffic arrives at each part on the path. Walk the path's parts in order (sources first)
  //    and push each part's share along its weighted edges. A CDN passes on only its miss share, and only for an endpoint
  //    whose rows say the CDN can answer it (a CDN row): a create passes straight through.
  const cdnHit = hiddenValue(spec, 'cdn_hit_ratio')
  const endpointUsesCdn = rows.some((r) => r.role === 'cdn')
  const arrive = new Map()
  const callerShare = path.callers.length === 0 ? 0 : 1 / path.callers.length
  const onPath = new Set(path.nodes.map((n) => n.part))
  for (const c of path.callers) {
    const live = c.clients.filter((id) => onPath.has(id))
    for (const id of live) arrive.set(id, (arrive.get(id) ?? 0) + callerShare / live.length)
  }
  const edgesFrom = new Map()
  for (const e of path.edges) {
    if (!edgesFrom.has(e.from)) edgesFrom.set(e.from, [])
    edgesFrom.get(e.from).push(e)
  }
  for (const node of path.nodes) {
    const here = arrive.get(node.part) ?? 0
    const part = byId.get(node.part)
    // the share this part passes on
    const passes = part.role === 'cdn' && endpointUsesCdn && cdnHit !== null ? here * (1 - cdnHit) : here
    for (const e of edgesFrom.get(node.part) ?? []) arrive.set(e.to, (arrive.get(e.to) ?? 0) + passes * e.weight)
  }

  // 2. Which parts play which role. `server` is the serving parts themselves; `cdn` is the CDN parts on the path; any other
  //    role is the parts a serving part calls whose component has that role.
  const servingNodes = path.serving
  const cdnParts = path.nodes.filter((n) => byId.get(n.part).role === 'cdn').map((n) => n.part)
  const calleesOf = new Map(
    servingNodes.map((s) => [s.part, s.calls.map((c) => c.part)]),
  )
  const rolePresentFor = (servingId) => (role) => {
    if (role === 'cdn') return cdnParts.length > 0
    if (role === 'server') return true
    return (calleesOf.get(servingId) ?? []).some((id) => byId.get(id).role === role)
  }
  // for a row about the path as a whole (a CDN row), "present" means anywhere on it
  const anywhere = (role) => (role === 'cdn' ? cdnParts.length > 0 : servingNodes.some((s) => rolePresentFor(s.part)(role)))

  // 3. Turn each row into counts on parts. Contributions are added per (part, op), in the order first seen.
  const total = new Map()
  // Why the size is applied per contribution and not to the sum: two rows of one (part, op) may move items of different sizes
  const bump = (part, op, source, value, note, bytes) => {
    if (value === 0) return
    const { role, capKind } = byId.get(part)
    const work = value * unitsFor(capKind, op, bytes)
    const key = `${part}\u0000${op}`
    const prev = total.get(key)
    if (prev) {
      prev.count += value
      prev.work += work
    } else total.set(key, { part, role, op, source, count: value, work, note })
  }

  for (const row of rows) {
    const { role, op, count, note, bytes } = row
    if (role === 'cdn') {
      if (cdnParts.length === 0) {
        skipped.push({ role, op, reason: 'no_part_of_role' })
        continue
      }
      // each CDN part counts the requests that arrive at it
      for (const id of cdnParts) bump(id, op, 'declared', rowValue(count, spec, anywhere) * (arrive.get(id) ?? 0), note, bytes)
    } else if (role === 'server') {
      if (servingNodes.length === 0) {
        missing.push({ role, op, reason: 'no_serving_part' })
        continue
      }
      for (const s of servingNodes) bump(s.part, op, 'declared', rowValue(count, spec, rolePresentFor(s.part)) * (arrive.get(s.part) ?? 0), note, bytes)
    } else {
      let found = false
      // the row's own role first, then the other kinds the problem says can do this work (`or`), in the order it lists them
      const choices = [role, ...row.or]
      for (const s of servingNodes) {
        const callees = calleesOf.get(s.part) ?? []
        // Why per serving part: each server uses what IT reaches, so one with a database and one with only an object store both count
        const wanted = choices.find((r) => callees.some((id) => byId.get(id).role === r))
        if (wanted === undefined) continue
        const targets = callees.filter((id) => byId.get(id).role === wanted)
        found = true
        // the serving part's requests that reach the store are shared over the parts of that role by their units
        const share = (arrive.get(s.part) ?? 0) * rowValue(count, spec, rolePresentFor(s.part))
        const units = targets.reduce((sum, id) => sum + byId.get(id).units, 0)
        for (const id of targets) bump(id, op, 'declared', (share * byId.get(id).units) / units, note, bytes)
      }
      if (!found) (OPTIONAL_ROLES.has(role) ? skipped : missing).push({ role, op, reason: servingNodes.length === 0 ? 'no_serving_part' : 'no_part_of_role' })
    }
  }

  // 4. A part that only forwards (load balancer, gateway, DNS, WAF, a CDN with no row of its own) still sees the traffic.
  //    The engine needs that load too (22 section 4: "lb: 20,200 a second"), so it is a row, marked as coming from the path.
  const declaredCdn = new Set([...total.values()].filter((r) => r.role === 'cdn').map((r) => r.part))
  for (const node of path.nodes) {
    if (node.as !== 'front' || declaredCdn.has(node.part)) continue
    bump(node.part, 'forward', 'path', arrive.get(node.part) ?? 0, null, null)
  }

  const out = [...total.values()].map((r) => ({ part: r.part, role: r.role, op: r.op, source: r.source, count: r12(r.count), work: r12(r.work), note: r.note ?? null }))
  // the share of the endpoint's requests that reach a server at all (1 without a CDN; the CDN's miss share with one)
  const originShare = r12(servingNodes.reduce((sum, s) => sum + (arrive.get(s.part) ?? 0), 0))
  return { endpoint: ep.key, rows: out, originShare, missing, skipped }
}

// Why: DeclaredCosts for every endpoint, in the problem's order. `paths` is the output of route/computePaths for the same spec
// and design. Pure: the same inputs always give a deep-equal result.
function computeCosts(spec, design, paths) {
  const idx = { byId: new Map(design.parts.map((p) => [p.id, p])) }
  const pathByKey = new Map(paths.map((p) => [p.endpoint, p]))
  return deepFreeze(spec.endpoints.map((ep) => costsForEndpoint(spec, ep, pathByKey.get(ep.key), idx)))
}

// Why an accessor: callers hold an array and want one endpoint's costs by its key
function costsFor(costs, endpointKey) {
  return costs.find((c) => c.endpoint === endpointKey) ?? null
}

module.exports = { computeCosts, costsFor, OPTIONAL_ROLES }
