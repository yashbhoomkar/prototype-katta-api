// service: the traffic simulator behind POST /v1/simulate (API-DESIGN 3.3.3)
// WHY a pure function with no Express, Mongoose or file access: the browser can run the very same code later, so the numbers a reader sees
// while editing and the numbers the server returns can never disagree; it teaches, it does not grade, and every number it uses is a round
// teaching assumption that lives in content/components.json (never a provider's limit or price)
// simulate(doc, lookup) -> { nodes, edges, clients, issues }; doc is a canvas that passed validateCanvas, lookup is the components lookup

// the thresholds of the contract: 70 % busy is "hot" (latency is already visibly rising), 100 % is "overloaded" (requests time out)
const HOT_AT = 0.7
const OVERLOADED_AT = 1
// latency grows by 1 / (1 - utilisation), the textbook queueing curve, capped so a part at 99.9 % does not show 1000x; at the cap it is
// already "hot", and from 100 % the latency is null because the requests would time out
const MAX_QUEUEING_FACTOR = 10
// autoscale keeps a server at most 60 % busy, the usual scaling target, which leaves room for a spike while new instances start
const AUTOSCALE_TARGET = 0.6
// more than 10 secrets lookups a second means the app asks on every request instead of once at startup
const SECRETS_RPS_LIMIT = 10
// one broken design could otherwise flood the page with issues; errors sort first, so the cap only ever drops the least important
const MAX_ISSUES = 100
// float noise guard: 3000 / (0.6 * 500) can come out as 10.000000000000002, and ceil would then add a whole phantom instance
const EPSILON = 1e-9

// the blocks whose settings scale the capacity in a way no declarative field expresses; keyed by block id on purpose, because the
// behaviour belongs to the block, not to the cloud service that fills it, and the file validator checks each block declares these settings
// function: Little's law, requests in flight / time each takes, so capacity = concurrency / latency (not per instance: there are none)
// external-service: the third party's own rate limit is its capacity, 0 meaning none (so it is never the bottleneck)
// data-pipeline: it is rated by the events per second it can move, a setting, not a per-unit figure; its role is fanout, so it hands every
// event to every target and the request's latency stops there (a pipeline works after the request is answered)
const SPECIAL_CAPACITY = {
  function: (p, m) => ({ read: (p.maxConcurrency * 1000) / m.latencyMs.read, write: (p.maxConcurrency * 1000) / m.latencyMs.write }),
  'external-service': (p) => (p.rateLimit > 0 ? { read: p.rateLimit, write: p.rateLimit } : null),
  'data-pipeline': (p) => ({ read: p.throughput, write: p.throughput }),
}
// a third party's response time is whatever the reader says it is, so it is a setting instead of a fixed model number
const SPECIAL_LATENCY = {
  'external-service': (p) => ({ read: p.latencyMs, write: p.latencyMs }),
}
// the only block that can autoscale: the setting that turns it on and the one that caps it
const AUTOSCALE = { server: { flag: 'autoscale', max: 'maxInstances' } }
// where each source's traffic starts; both are the contract's: a client sends rps split by readRatio, a scheduler only writes
const EMIT = {
  client: (p) => [p.rps * p.readRatio, p.rps * (1 - p.readRatio)],
  scheduler: (p) => [0, p.jobsPerMinute / 60],
}
// a wide-column cluster needs a quorum of 3 to survive losing a node, so fewer is a single point of failure whatever else is set
const MIN_NODES = { 'wide-column-database': 3 }
// roles whose latency adds up the latency of what they call; the others stop (a queue or stream answers at once, a store's change
// arrows are asynchronous, a sink is the end of the line)
const CALLS_ONWARD = new Set(['source', 'proxy', 'edge-cache', 'cache', 'compute'])

const round2 = (v) => Math.round(v * 100) / 100
const round3 = (v) => Math.round(v * 1000) / 1000
// numbers inside messages: whole when large, one decimal when small, with thousands separators, in one fixed locale so a message is the same everywhere
const fmt = (v) => Number(v.toFixed(v >= 100 ? 0 : 1)).toLocaleString('en-US')

const SEVERITY_RANK = { error: 0, warning: 1, info: 2 }

const simulate = (doc, lookup) => {
  const { nodes: docNodes, edges: docEdges } = doc
  const n = docNodes.length
  const m = docEdges.length

  // everything that depends only on the document and the file is worked out once here, so the passes below are plain loops
  const index = new Map()
  const spec = new Array(n)
  // each node's settings with the defaults filled back in (a saved canvas drops values equal to the default)
  const props = new Array(n)
  const ownLatency = new Array(n)
  docNodes.forEach((node, i) => {
    index.set(node.id, i)
    spec[i] = lookup.get(node.component)
    props[i] = { ...spec[i].defaults, ...node.props }
    const special = SPECIAL_LATENCY[spec[i].block]
    ownLatency[i] = special ? special(props[i]) : spec[i].model.latencyMs
  })
  const role = (i) => spec[i].role
  // a part is named the way the reader sees it: its title, then the label they gave it
  const nameOf = (i) => (docNodes[i].label ? `${spec[i].title} "${docNodes[i].label}"` : spec[i].title)

  // issues carry a sort key (severity, then node order) so the list is stable and the worst come first
  const found = []
  const raise = (severity, code, ni, message, edge) => {
    const issue = { severity, code, node: ni >= 0 ? docNodes[ni].id : null, message }
    if (edge !== undefined) issue.edge = { from: docEdges[edge].from, to: docEdges[edge].to }
    found.push({ rank: SEVERITY_RANK[severity], ni, issue })
  }

  // ---- 1. wiring: which arrows count ----
  const from = new Int32Array(m)
  const to = new Int32Array(m)
  const active = new Uint8Array(m)
  const outs = Array.from({ length: n }, () => [])
  let hasSource = false
  for (let i = 0; i < n; i++) if (role(i) === 'source') hasSource = true
  for (let e = 0; e < m; e++) {
    from[e] = index.get(docEdges[e].from)
    to[e] = index.get(docEdges[e].to)
    // a client only starts requests, so an arrow into one carries nothing; it is reported and left out of the run
    if (role(to[e]) === 'source') {
      raise('error', 'ARROW_INTO_CLIENT', to[e], `${nameOf(to[e])} only starts requests, so nothing can send traffic into it. Delete this arrow, or draw it the other way round.`, e)
      continue
    }
    active[e] = 1
    outs[from[e]].push(e)
  }

  // ---- 2. one depth-first pass: the topological order, and the arrows that close a loop ----
  // WHY depth-first rather than Kahn's: when Kahn stalls, every node left over is on or behind a loop and none of its arrows is "the" one
  // that closes it; the depth-first pass names exactly the arrow that points back at a part still being walked, in O(V+E), and its
  // reversed finishing order is a valid topological order of what remains; walking from the sources first makes the cut arrow the one that
  // points back up the request's path, which is the arrow a reader would call the mistake
  const state = new Uint8Array(n) // 0 not seen, 1 on the current path, 2 finished
  const cursor = new Int32Array(n)
  const finished = []
  const walk = (root) => {
    const stack = [root]
    state[root] = 1
    while (stack.length) {
      const u = stack[stack.length - 1]
      if (cursor[u] < outs[u].length) {
        const e = outs[u][cursor[u]++]
        const v = to[e]
        if (state[v] === 1) {
          active[e] = 0
          raise('error', 'CYCLE', from[e], `The arrow from ${nameOf(from[e])} to ${nameOf(v)} closes a loop, so the run ignores it. Delete it, or put a queue in the loop so it is not a chain of live calls.`, e)
        } else if (state[v] === 0) {
          state[v] = 1
          stack.push(v)
        }
      } else {
        state[u] = 2
        finished.push(u)
        stack.pop()
      }
    }
  }
  for (let i = 0; i < n; i++) if (role(i) === 'source' && state[i] === 0) walk(i)
  for (let i = 0; i < n; i++) if (state[i] === 0) walk(i)
  const order = finished.reverse()
  // the cut arrows are dropped from the lists once, so no later pass tests them
  for (let i = 0; i < n; i++) outs[i] = outs[i].filter((e) => active[e])

  // ---- 3. routing multipliers: what share of its reads and writes each arrow carries (load-independent, so worked out once) ----
  const shareR = new Float64Array(m)
  const shareW = new Float64Array(m)
  // total partitions of the event streams that feed a part, set only for the parts a partition limit really applies to: a compute part
  // counted in instances (a worker, a server); a store, a cache or another stream is never limited by a stream's partitions
  const streamPartitions = new Float64Array(n)
  const isInstanceConsumer = (i) => role(i) === 'compute' && spec[i].model.units === 'instances'
  for (let i = 0; i < n; i++) {
    const out = outs[i]
    const k = out.length
    if (k === 0) continue
    const r = role(i)
    if (r === 'proxy' || r === 'queue') {
      // a proxy balances and a queue's consumers share the messages, so each target gets 1/k of everything
      for (const e of out) { shareR[e] = 1 / k; shareW[e] = 1 / k }
    } else if (r === 'edge-cache' || r === 'cache') {
      // hits are answered here; the misses and all writes (write-through) go on, and with several targets they are split evenly like a
      // proxy's: a cache that fed every target a full copy would turn one miss into k requests (cache-aside, where a server asks both a
      // cache and a store, is the compute branch below and is unaffected)
      const miss = 1 - props[i].hitRatio
      for (const e of out) { shareR[e] = miss / k; shareW[e] = 1 / k }
    } else if (r === 'store') {
      // an arrow out of a store is change data capture: it carries what was written, never what was read
      for (const e of out) { shareR[e] = 0; shareW[e] = 1 }
    } else if (r === 'compute') {
      // cache-aside: when a server calls both a cache and a store it asks the cache first and only misses reach the store;
      // writes go to the store, never to the cache (so the cache is not given a copy to keep warm in this model)
      let hit = -1
      let hasStore = false
      for (const e of out) {
        const tr = role(to[e])
        if (tr === 'cache') hit = Math.max(hit, props[to[e]].hitRatio)
        else if (tr === 'store') hasStore = true
      }
      const aside = hit >= 0 && hasStore
      for (const e of out) {
        const tr = role(to[e])
        shareR[e] = aside && tr === 'store' ? 1 - hit : 1
        shareW[e] = aside && tr === 'cache' ? 0 : 1
      }
    } else if (r === 'source' || r === 'fanout') {
      // a client that calls two things calls both; a topic or stream gives every subscriber the full copy
      for (const e of out) { shareR[e] = 1; shareW[e] = 1 }
    }
    // a sink does not forward, so its arrows keep share 0
    if (spec[i].block === 'event-stream') for (const e of out) if (isInstanceConsumer(to[e])) streamPartitions[to[e]] += props[i].partitions
  }

  // ---- 4. the load pass: topological order, once ----
  const inR = new Float64Array(n)
  const inW = new Float64Array(n)
  const edgeRps = new Float64Array(m)
  const reached = new Uint8Array(n)
  // true while the traffic came from a client through live calls only; a queue, a stream or a store's change arrows make the rest asynchronous
  const synchronous = new Uint8Array(n)
  // the part of each part's load that arrived from an event stream: only that share is limited by the stream's partitions
  const streamR = new Float64Array(n)
  const streamW = new Float64Array(n)
  const util = new Float64Array(n)
  // each part's own read and write capacity (null = unlimited), kept so the queue-backlog check can work out what a consumer has to spare
  const capRead = new Array(n)
  const capWrite = new Array(n)
  const factor = new Array(n) // queueing factor, or null when overloaded

  // capacity of one part for the load it receives: per-unit model x units (x replicas for reads), special blocks aside
  const capacityOf = (i, r, w) => {
    const mod = spec[i].model
    const p = props[i]
    const special = SPECIAL_CAPACITY[spec[i].block]
    const base = special ? special(p, mod) : mod.capacity
    if (!base) return { read: null, write: null, instances: null }
    let units = null
    if (mod.units) {
      units = p[mod.units]
      const auto = AUTOSCALE[spec[i].block]
      if (auto && p[auto.flag]) {
        // the same busy figure as utilisation (reads and writes summed), so the instances chosen really leave it at 60 % or less
        const need = Math.ceil((r / base.read + w / base.write) / AUTOSCALE_TARGET - EPSILON)
        units = Math.max(units, Math.min(p[auto.max], need))
      }
    }
    const mult = units === null ? 1 : units
    // replicas serve reads only (writes still go to the primary); a setting can turn that off, and without one they always serve reads
    let readMult = mult
    if (mod.readReplicas && (!mod.readFromReplicas || p[mod.readFromReplicas])) readMult *= 1 + p[mod.readReplicas]
    // WHY a factor, not a lower instance count: a stream hands each partition to one consumer instance, so only that stream's share of the
    // load is limited to min(instances, partitions) instances; whatever else the part receives (a direct call, a queue) can use them all.
    // Stream traffic therefore counts 1 / usable-fraction times in the busy figure, which is the same as the stream share over the
    // usable instances plus the other share over all of them; 1 when nothing limits it
    const streamFactor = streamPartitions[i] > 0 && units > streamPartitions[i] ? units / streamPartitions[i] : 1
    return { read: base.read * readMult, write: base.write * mult, instances: units, streamFactor }
  }

  const nodeOut = new Array(n)
  for (const i of order) {
    let r = inR[i]
    let w = inW[i]
    if (role(i) === 'source') {
      reached[i] = 1
      const emit = EMIT[spec[i].block]
      const [emitR, emitW] = emit ? emit(props[i]) : [0, 0]
      r = emitR
      w = emitW
      inR[i] = r
      inW[i] = w
    }
    // the gateway admits at most rateLimit; the excess is dropped in proportion, so the read/write mix is kept
    let admR = r
    let admW = w
    if (spec[i].block === 'api-gateway' && props[i].rateLimit > 0 && r + w > props[i].rateLimit) {
      const scale = props[i].rateLimit / (r + w)
      admR = r * scale
      admW = w * scale
      raise('warning', 'RATE_LIMITED', i, `${nameOf(i)} drops ${fmt(r + w - props[i].rateLimit)} of ${fmt(r + w)} requests per second because they are over its limit of ${fmt(props[i].rateLimit)}. Raise the limit, or spread callers across more gateways.`)
    }

    const cap = capacityOf(i, admR, admW)
    // WHY a sum, not the larger of the two: reads and writes compete for the same instances, so each takes its share of the part's time
    // (reads / read capacity + writes / write capacity); a part doing 80 % of its read limit and 80 % of its write limit is not 80 % busy
    // but at its limit; a direction with no finite capacity (managed, or a source) adds nothing, so a part with none is 0
    // the stream share is counted again by the factor (see capacityOf), so a consumer with spare instances is still limited on stream traffic
    const extra = cap.streamFactor - 1
    let u = 0
    if (cap.read !== null) u += (admR + streamR[i] * extra) / cap.read
    if (cap.write !== null) u += (admW + streamW[i] * extra) / cap.write
    capRead[i] = cap.read
    capWrite[i] = cap.write
    util[i] = u
    factor[i] = u < OVERLOADED_AT ? Math.min(1 / (1 - u), MAX_QUEUEING_FACTOR) : null
    const status = u >= OVERLOADED_AT ? 'overloaded' : u >= HOT_AT ? 'hot' : 'ok'

    // the latency shown for the part is its own, weighted by the mix of reads and writes it receives
    const total = admR + admW
    const lat = ownLatency[i]
    const latencyMs = factor[i] === null ? null : round2((total > 0 ? (admR * lat.read + admW * lat.write) / total : lat.read) * factor[i])
    // the capacity shown is in total requests per second at the mix it receives now (null = managed, never the bottleneck)
    let shown = null
    if (cap.read !== null || cap.write !== null) {
      shown = u > 0 ? total / u : Math.min(cap.read === null ? Infinity : cap.read, cap.write === null ? Infinity : cap.write)
    }
    nodeOut[i] = { read: round2(r), write: round2(w), capacity: shown === null ? null : round2(shown), utilisation: round3(u), instances: cap.instances, status, latencyMs }

    if (status === 'overloaded') {
      const unitsProp = spec[i].model.units ? spec[i].propsByKey.get(spec[i].model.units) : null
      const advice = unitsProp ? `Raise its "${unitsProp.title}" setting, or put a cache or a queue in front of it.`
        : spec[i].block === 'function' ? 'Raise its "Max concurrent runs" setting, or put a queue in front of it.'
          : 'Put a cache or a queue in front of it, or run more copies.'
      raise('error', 'OVERLOADED', i, `${nameOf(i)} is overloaded: it receives ${fmt(total)} requests per second but can handle about ${fmt(shown)}. ${advice}`)
    } else if (status === 'hot') {
      raise('warning', 'HOT', i, `${nameOf(i)} is ${Math.round(u * 100)}% busy. It still answers, but every extra request makes it slower: add capacity before it saturates.`)
    }
    if (cap.streamFactor > 1) {
      const usable = streamPartitions[i]
      raise('info', 'CONSUMERS_CAPPED', i, `${nameOf(i)} is set to ${fmt(cap.instances)} instances, but the stream it reads has only ${fmt(usable)} partitions, so only ${fmt(usable)} instances can work on the stream's messages. Add partitions to the stream to use the rest.`)
    }

    // forward along the arrows that remain
    const passesSync = (spec[i].block === 'client' || synchronous[i]) && role(i) !== 'queue' && role(i) !== 'fanout' && role(i) !== 'store'
    for (const e of outs[i]) {
      const er = admR * shareR[e]
      const ew = admW * shareW[e]
      edgeRps[e] = er + ew
      const t = to[e]
      inR[t] += er
      inW[t] += ew
      if (spec[i].block === 'event-stream') {
        streamR[t] += er
        streamW[t] += ew
      }
      // WHY only from a reached part: a part nobody calls sends nothing in a real system, so what it points at must not count as reached
      // (an orphan server's database would otherwise look fine); reached parts are the only ones that start a path
      if (reached[i] && (shareR[e] > 0 || shareW[e] > 0)) {
        reached[t] = 1
        if (passesSync) synchronous[t] = 1
      }
    }
  }

  // ---- 5. latency per client: reverse topological order, so every part is worked out after the parts it calls ----
  // the time a request takes entering a part = the part's own (load-adjusted) latency + what it waits for: each arrow's share of the
  // calls, times the time at the target; null as soon as any part on the way is overloaded, because that request would time out
  const timeR = new Array(n)
  const timeW = new Array(n)
  for (let k = order.length - 1; k >= 0; k--) {
    const i = order[k]
    if (factor[i] === null) {
      timeR[i] = null
      timeW[i] = null
      continue
    }
    let tr = ownLatency[i].read * factor[i]
    let tw = ownLatency[i].write * factor[i]
    if (CALLS_ONWARD.has(role(i))) {
      for (const e of outs[i]) {
        const t = to[e]
        if (shareR[e] > 0) tr = timeR[t] === null || tr === null ? null : tr + shareR[e] * timeR[t]
        if (shareW[e] > 0) tw = timeW[t] === null || tw === null ? null : tw + shareW[e] * timeW[t]
      }
    }
    timeR[i] = tr
    timeW[i] = tw
  }

  // ---- 6. issues that need the whole picture ----
  if (!hasSource) raise('error', 'NO_CLIENT', -1, 'Nothing starts any traffic. Add a Client (or a Scheduler) and draw an arrow from it to the first part that receives requests.')
  for (let i = 0; i < n; i++) {
    const r = role(i)
    const p = props[i]
    const mod = spec[i].model
    // with no source at all every part would be "unreachable", which only repeats NO_CLIENT
    if (hasSource && r !== 'source' && !reached[i]) {
      raise('warning', 'UNREACHABLE', i, `Nothing sends traffic to ${nameOf(i)}. Draw an arrow into it from a part that receives requests, or delete it.`)
    }
    if (reached[i]) {
      if (r === 'compute' && mod.units === 'instances' && !p.autoscale && p.instances === 1) {
        raise('warning', 'SINGLE_POINT_OF_FAILURE', i, `${nameOf(i)} runs as a single instance, so one crash stops everything that depends on it. Run at least 2 instances${spec[i].propsByKey.has('autoscale') ? ' (or turn on autoscale)' : ''}.`)
      } else if (r === 'store' && mod.readReplicas && p[mod.readReplicas] === 0) {
        raise('warning', 'SINGLE_POINT_OF_FAILURE', i, `${nameOf(i)} has no replica, so if it fails the data is unavailable until it is rebuilt. Add at least one replica.`)
      } else if (MIN_NODES[spec[i].block] && p.nodes < MIN_NODES[spec[i].block]) {
        raise('warning', 'SINGLE_POINT_OF_FAILURE', i, `${nameOf(i)} has ${p.nodes} node${p.nodes === 1 ? '' : 's'}, and it needs at least ${MIN_NODES[spec[i].block]} to keep working when one fails. Raise its nodes.`)
      }
    }
    if (r === 'queue' || r === 'fanout') {
      if (outs[i].length === 0) {
        raise('warning', 'NO_CONSUMER', i, `${nameOf(i)} has no arrow out, so what it receives goes nowhere. Draw an arrow from it to the worker, function or store that should take it.`)
      } else if (r === 'queue') {
        // consumers share one backlog, so what they can drain adds up; but a consumer that also has other work only drains with what it has
        // left, so each one counts its capacity for this queue's mix times the share of it that is still free (capacity x (1 - busy from
        // the other callers)); any consumer with no limit drains it as fast as it fills
        const arriving = inR[i] + inW[i]
        const fr = arriving > 0 ? inR[i] / arriving : 0
        const fw = 1 - fr
        let drain = 0
        for (const e of outs[i]) {
          const j = to[e]
          const perRequest = (capRead[j] === null ? 0 : fr / capRead[j]) + (capWrite[j] === null ? 0 : fw / capWrite[j])
          if (perRequest === 0) { drain = null; break }
          const fromQueue = (capRead[j] === null ? 0 : edgeRps[e] * fr / capRead[j]) + (capWrite[j] === null ? 0 : edgeRps[e] * fw / capWrite[j])
          const other = Math.max(0, util[j] - fromQueue)
          drain += Math.max(0, 1 - other) / perRequest
        }
        if (drain !== null && arriving > drain) {
          raise('warning', 'QUEUE_BACKLOG', i, `Messages reach ${nameOf(i)} at ${fmt(arriving)} per second, but its consumers can finish only ${fmt(drain)}, so the backlog grows by ${fmt(arriving - drain)} every second. Add consumers or make them faster.`)
        }
      }
    }
    if (spec[i].block === 'data-warehouse' && synchronous[i] && inR[i] > 0) {
      raise('warning', 'ANALYTICS_IN_REQUEST_PATH', i, `${nameOf(i)} answers live requests, but a warehouse is built for slow reports. Feed it through a queue or a pipeline, and serve users from a database instead.`)
    }
    if (spec[i].block === 'secrets' && inR[i] + inW[i] > SECRETS_RPS_LIMIT) {
      raise('warning', 'SECRETS_PER_REQUEST', i, `${nameOf(i)} is asked for secrets ${fmt(inR[i] + inW[i])} times a second, which looks like one lookup per request. Read secrets once at startup and keep them in memory.`)
    }
  }
  for (let e = 0; e < m; e++) {
    if (!active[e] || spec[from[e]].block !== 'client') continue
    const target = to[e]
    if ((role(target) === 'store' && spec[target].block !== 'object-storage') || role(target) === 'cache') {
      raise('warning', 'DIRECT_DATABASE_ACCESS', target, `${nameOf(from[e])} talks to ${nameOf(target)} directly, so the data store is exposed to every client. Put a server or an API gateway in between.`, e)
    }
  }

  // ---- 7. the answer ----
  // WHY a null-prototype object: node ids match [A-Za-z0-9_-], so "__proto__" is a legal id, and assigning it on a plain object would
  // change the object's prototype instead of adding a key
  const nodesOut = Object.create(null)
  const clients = Object.create(null)
  for (let i = 0; i < n; i++) {
    nodesOut[docNodes[i].id] = nodeOut[i]
    if (spec[i].block === 'client') clients[docNodes[i].id] = { readMs: timeR[i] === null ? null : round2(timeR[i]), writeMs: timeW[i] === null ? null : round2(timeW[i]) }
  }
  const edgesOut = docEdges.map((e, k) => ({ from: e.from, to: e.to, rps: round2(edgeRps[k]) }))
  // Array.prototype.sort is stable, so equal keys keep the order they were found in
  found.sort((a, b) => a.rank - b.rank || a.ni - b.ni)
  const issues = found.slice(0, MAX_ISSUES).map((f) => f.issue)
  return { nodes: nodesOut, edges: edgesOut, clients, issues }
}

module.exports = { simulate }
