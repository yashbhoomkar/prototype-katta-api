'use strict'
// The HLD judge (JUDGE.md 5.7): a verdict on a design that has no code yet, using the problem's own `hld` profile (written by scripts/hld-profiles.js) as each function's load.
// Runs the same scale stage as the code judge (scaleStage.js). Used by judge.js; pure functions, shared by the browser and the server.
const { buildLayout, fileKindOf } = require('./parts')
const { scaleFromProfiles, scaleTestsOf } = require('./scaleStage')
const { SINK } = require('./scale')

// the roles a call passes through on its way from a client to the part that serves it, like the simulator's routing (API-DESIGN 3.3.3)
const FRONT = new Set(['proxy', 'edge-cache'])
// the roles a server's data calls pass through: a proxy in front of a database (a gateway, a load balancer) is still the way to it
const PASS = new Set(['proxy'])
// what a function does per call when its judge file has no `hld` profile: a cached function reads (that is why it has a hit ratio), the rest write.
// Why a default at all: a problem added before its profile was generated still gets an HLD verdict, if a rougher one
const DEFAULT_READ = { cget: 1, read: 1, cset: 1 }
const DEFAULT_WRITE = { write: 1 }
// a consumer's work per message when the problem has no `hldHandler`: one write, the usual reason a message is queued
const DEFAULT_HANDLER = { write: 1 }

// how a part is called in a message: the label the reader gave it, else its id
const nameOf = (node) => node.label || node.id
// a profile figure counts only when it is a positive number, so a missing or bad figure means "none" and never NaN in the scale model
const num = (v) => (typeof v === 'number' && v > 0 ? v : 0)

// The canvas the HLD judge works on: every part that would hold a file gets a name of its own if it has none, so each part is its own stem.
// Why: the scale model finds parts by file stem (scale.js); a part with no code has no file yet, and without a stem it would carry no load at all.
// A part that already has a file keeps it, so a half-coded design is judged with its real names.
const hldCanvas = (canvas, lookup) => {
  const taken = new Set((canvas.nodes || []).map((n) => n.file).filter((f) => typeof f === 'string'))
  let k = 0
  const nodes = (canvas.nodes || []).map((n) => {
    if (typeof n.file === 'string' || !fileKindOf(lookup.get(n.component))) return n
    let file
    do file = `hld_${++k}.py`
    while (taken.has(file))
    return { ...n, file }
  })
  return { ...canvas, nodes }
}

// The parts reachable from one part through the given roles (parts.js has the same walk, memoised for the code judge's wiring rule)
const reachFrom = (layout, startIds, pass) => {
  const seen = new Set()
  const walked = new Set(startIds)
  const queue = [...startIds]
  while (queue.length) {
    for (const to of layout.out.get(queue.pop()) || []) {
      seen.add(to)
      const n = layout.nodes.get(to)
      if (n && pass.has(n.role) && !walked.has(to)) {
        walked.add(to)
        queue.push(to)
      }
    }
  }
  return [...seen].map((id) => layout.nodes.get(id)).filter(Boolean)
}

// A raw profile in the shape profiles.collect makes from traces, so profiles.compile and the scale model read it unchanged.
// Why misses equal gets: compile charges the work behind a miss as (n / misses) x (gets / runs) x (1 - hit); with both 1 per call that is n x (1 - hit),
// "every call misses at the cold rate the problem gives, the rest hit", which is exactly what the reference's profile says per call.
const newRaw = (key, kind, part, fn) => ({ key, kind, part, fn, runs: 1, inv: new Map([[part, 1]]), events: new Map(), cget: new Map() })
// events are merged by (part, kind, target, behind), so the scale model gets one row per kind of work and not one per call
const addEvent = (raw, stem, t, target, n, behind = '') => {
  if (!(n > 0)) return
  const k = `${stem}\u0000${t}\u0000${target}\u0000${behind}`
  const have = raw.events.get(k)
  if (have) have.n += n
  else raw.events.set(k, { stem, t, target, behind, n })
}

// Lays one profile (reads, writes, cache gets, publishes, outside calls per call) over what a serving part reaches on the canvas.
// Returns the problems found ({ code, part, message }) when the design has nowhere to put some of that work.
const layProfile = ({ raw, layout, servers, profile, label, facts }) => {
  const stem = servers[0].stem
  const near = reachFrom(layout, servers.map((s) => s.id), PASS)
  // the stems, each once, of the parts the server reaches (through proxies only) that match a test
  const stems = (role) => [...new Set(near.filter((n) => role(n) && n.stem).map((n) => n.stem))]
  const stores = stems((n) => n.role === 'store')
  const caches = stems((n) => n.role === 'cache')
  const topics = stems((n) => n.kind === 'topic')
  const hasSink = near.some((n) => n.role === 'sink')
  const who = nameOf(servers[0])
  const problems = []
  const reads = num(profile.read)
  const writes = num(profile.write)
  // Why work is split evenly over several stores or caches: the reader drew them side by side and the profile says how much work there is, not
  // where; an even split is the simulator's own rule for parts side by side (API-DESIGN 3.3.3)
  if ((reads || writes) && !stores.length) problems.push({ code: 'hld_no_store', part: servers[0].id, message: `${label} ${writes ? 'saves' : 'reads'} data, but ${who} reaches no database: draw an arrow from it to the store that keeps it` })
  const cached = num(profile.cget) > 0 && caches.length > 0
  if (cached) {
    for (const c of caches) {
      const g = num(profile.cget) / caches.length
      addEvent(raw, stem, 'cget', c, g)
      raw.cget.set(c, { gets: g, misses: g })
      // the cache is filled after a miss, like cache-aside; profiles.hitRatios counts a cache only when it is both read and filled
      addEvent(raw, stem, 'cset', c, (num(profile.cset) || num(profile.cget)) / caches.length, c)
      const f = facts.get(c) || { gets: 0, sets: 0, minSetTtl: null }
      f.gets += 1
      f.sets += 1
      facts.set(c, f)
    }
  }
  for (const s of stores) {
    // reads behind a miss of every cache the server reaches; Why the first cache only: compile needs one `behind`, and the caches share the gets evenly
    addEvent(raw, stem, 'read', s, reads / stores.length, cached ? caches[0] : '')
    addEvent(raw, stem, 'write', s, writes / stores.length)
  }
  if (num(profile.publish)) {
    if (!topics.length) problems.push({ code: 'hld_no_topic', part: servers[0].id, message: `${label} hands work to a queue, but ${who} reaches no queue, stream or pub/sub: draw an arrow from it to one` })
    for (const t of topics) addEvent(raw, stem, 'publish', t, num(profile.publish) / topics.length)
  }
  if (num(profile.external)) {
    if (!hasSink) problems.push({ code: 'hld_no_external', part: servers[0].id, message: `${label} calls an outside service, but ${who} reaches none: draw an arrow from it to the outside service` })
    else addEvent(raw, stem, 'external', SINK, num(profile.external))
  }
  return { problems, topics }
}

// How many of the kinds of work a profile needs a server reaches (a database, a cache, a queue, an outside service), to pick the server of a function
const fitOf = (layout, stem, profile) => {
  const near = reachFrom(layout, layout.byStem.get(stem).map((n) => n.id), PASS)
  // does any part this function can reach look like what the profile says it does? one fit point per kind of work
  const has = (test) => near.some(test)
  let fit = 0
  if ((num(profile.read) || num(profile.write)) && has((n) => n.role === 'store')) fit++
  if (num(profile.cget) && has((n) => n.role === 'cache')) fit++
  if (num(profile.publish) && has((n) => n.kind === 'topic')) fit++
  if (num(profile.external) && has((n) => n.role === 'sink')) fit++
  return fit
}

// Builds the HLD profiles of a design: one class per contract function (traffic from the problem), and one handler class per consumer of a topic the
// functions publish to. Returns { raws, facts, declared, problems }.
// plain: the reader pressed the design button (phase 'hld'), so no message here may talk about writing code
const hldProfiles = ({ judge, layout, plain = false }) => {
  const raws = new Map()
  const facts = new Map()
  const problems = []
  const handlers = []
  const published = new Set()
  const taken = new Map() // server stem -> functions already given to it
  const servedFor = new Map() // client -> the server stems its functions were given to
  const picks = [] // the hints that say which server each function was judged on
  for (const f of judge.functions || []) {
    const clients = layout.clients.filter((c) => c.app === f.client)
    const label = f.name
    if (!clients.length) {
      problems.push({ code: 'hld_no_client', message: `${label} comes from ${f.client}, which is not on the canvas: add it` })
      continue
    }
    const profile = f.hld || (f.hitRatio !== undefined ? DEFAULT_READ : DEFAULT_WRITE)
    // the part that serves the function, among the compute parts the client reaches through load balancers, gateways and CDNs. With no code nothing says
    // which server runs which function, so the judge picks as a reader would mean it: the one that reaches what the function needs (a database for
    // reads and writes, a cache for cached reads, a queue for publishes, an outside service for outside calls), then one no other function took yet
    // (a design with an upload server and a view server means one each), then canvas order.
    // Before an unused one, though, a server this client's other calls already went to. A hint names the pick whenever there was a choice.
    const candidates = [...new Set(reachFrom(layout, clients.map((c) => c.id), FRONT).filter((n) => n.role === 'compute' && n.stem).sort((a, b) => a.order - b.order).map((n) => n.stem))]
    if (!candidates.length) {
      problems.push({ code: 'hld_no_server', part: clients[0].id, message: `${label} never reaches a server: draw an arrow from ${nameOf(clients[0])} (through the load balancer or gateway) to the server that handles it` })
      continue
    }
    // Why the client's own server comes before an unused one: one app usually talks to one service, so a customer app's calls stay together and only
    // another app's calls (an owner's uploads, a courier's updates) go to the other server
    const mine = servedFor.get(f.client) || new Set()
    const scored = candidates.map((stem, i) => ({ stem, i, fit: fitOf(layout, stem, profile), same: mine.has(stem) ? 1 : 0, used: taken.get(stem) || 0 }))
    scored.sort((a, b) => b.fit - a.fit || b.same - a.same || a.used - b.used || a.i - b.i)
    const pick = scored[0].stem
    taken.set(pick, (taken.get(pick) || 0) + 1)
    servedFor.set(f.client, mine.add(pick))
    if (candidates.length > 1) picks.push({ code: 'hld_server_pick', part: layout.byStem.get(pick)[0].id, message: `${label} was judged as handled by ${nameOf(layout.byStem.get(pick)[0])}${plain ? '' : '; once you write code, your services decide'}` })
    const servers = layout.byStem.get(pick)
    const raw = newRaw(f.name, 'call', pick, f.name)
    const out = layProfile({ raw, layout, servers, profile, label, facts })
    problems.push(...out.problems)
    for (const t of out.topics) published.add(t)
    raws.set(f.name, raw)
  }
  // consumers: every compute part a topic the functions publish to has an arrow into, with the problem's per-message profile
  for (const topic of published) {
    const tNode = layout.byStem.get(topic)[0]
    const consumers = [...new Set((layout.out.get(tNode.id) || []).map((id) => layout.nodes.get(id)).filter((n) => n && n.role === 'compute' && n.stem).map((n) => n.stem))]
    if (!consumers.length) {
      problems.push({ code: 'hld_no_consumer', part: tNode.id, message: `Nothing reads the messages put on ${nameOf(tNode)}: draw an arrow from it to the server that handles them` })
      continue
    }
    for (const c of consumers) {
      const key = `handler:${c}.handle`
      handlers.push({ topic, service: c, fn: 'handle' })
      if (raws.has(key)) continue
      const raw = newRaw(key, 'handler', c, 'handle')
      const out = layProfile({ raw, layout, servers: layout.byStem.get(c), profile: judge.hldHandler || DEFAULT_HANDLER, label: `Handling a message from ${nameOf(tNode)}`, facts })
      problems.push(...out.problems)
      raws.set(key, raw)
    }
  }
  return { raws, facts, declared: { handlers, schedules: [], caches: {}, topics: {} }, problems, picks }
}

// Judges a design on its canvas alone (JUDGE.md 5.7). toCode: the parts whose code is still to write, named on the result.
// Returns a result in judge.js's shape. Verdicts: Design Error (the canvas can't carry a function), Doesn't Scale, Not Fault Tolerant, Design Accepted.
// Why never Accepted: Accepted means working code (owner, 2026-12-16); a design that passes here has passed the scale tests, not the correctness ones.
const judgeHld = ({ judge, canvas, lookup, mode, visible, toCode = [], hints = [], plain = false }) => {
  const c = hldCanvas(canvas, lookup)
  const layout = buildLayout(c, lookup)
  const { raws, facts, declared, problems, picks } = hldProfiles({ judge, layout, plain })
  hints = [...hints, ...picks]
  const base = { stage: 'design', passed: 0, total: visible.length, hiddenPassed: false, results: [], hld: true, toCode }
  if (problems.length) return { ...base, verdict: 'Design Error', message: problems[0].message, errors: problems, hints }
  const all = scaleTestsOf(judge)
  const tests = mode === 'run' ? all.filter((t) => t.hidden !== true) : all
  const s = scaleFromProfiles({ raws, facts, declared, judge, mode, canvas: c, layout, lookup, tests })
  const shown = { ...base, hints: [...hints, ...s.hints], scale: s.scale }
  if (s.failure) return { ...shown, verdict: s.failure.verdict, stage: 'scale', message: s.failure.message, failed: s.failure.failed, parts: s.failure.parts }
  const rest = toCode.length ? `; code still to write: ${toCode.map((p) => p.name).join(', ')}` : ''
  return { ...shown, verdict: 'Design Accepted', message: `the design holds every load, stress and failure test${rest}` }
}

module.exports = { judgeHld, hldProfiles, hldCanvas }
