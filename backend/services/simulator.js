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
  // every arrow out of each part (except into a client), before loops are cut
  const edgesOf = Array.from({ length: n }, () => [])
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
    edgesOf[from[e]].push(e)
  }

  // ---- 2. two depth-first passes: first the loops of live calls, then the topological order and the arrows that close an async loop ----
  // WHY depth-first rather than Kahn's: when Kahn stalls, every node left over is on or behind a loop and none of its arrows is "the" one
  // that closes it; the depth-first pass names exactly the arrow that points back at a part still being walked, in O(V+E), and its
  // reversed finishing order is a valid topological order of what remains; walking from the sources first makes the cut arrow the one that
  // points back up the request's path, which is the arrow a reader would call the mistake
  // a loop that passes through a queue, a fanout part (queue, stream, topic, pipeline) or a store's change arrow is legitimate, because the hop
  // is asynchronous (a worker calling back into the API); it is still cut here so the order stays well defined, but it is reported as information and its
  // traffic is added back after the main pass (section 4), while a loop of live calls only is an error and is ignored completely
  // WHY a store counts: the rest of the engine already treats a store's outbound arrows (change data capture) as asynchronous (passesSync excludes
  // stores, CALLS_ONWARD stops at them), so a loop closed through one is not a chain of live calls and must not be reported as a CYCLE
  const isAsync = (i) => role(i) === 'queue' || role(i) === 'fanout' || role(i) === 'store'
  // WHY a sink's arrows are not walked in either pass: a sink forwards nothing (section 3 gives its arrows share 0, so `carries` is 0 and its
  // target is never marked reached through it), so server -> external-service -> server is a drawing, not a loop of calls; walking those arrows
  // would report a CYCLE (or an ASYNC_LOOP) for a traffic path that does not exist. The arrow stays active, with 0 rps, so it still draws
  const isSink = (i) => role(i) === 'sink'
  // WHY two passes instead of judging each back edge by the path the walk happened to take: whether a loop is live must not depend on which way the
  // walk reached its parts (a part first reached through a queue makes the live arrow into it a forward edge, and the back edge's tree path then
  // contains the queue, hiding a loop that can be closed with live calls alone). A loop is live when it uses live arrows only, so the first pass
  // walks only the arrows that leave a non-async part (an arrow out of a queue, stream, topic, pipeline or store is asynchronous): every back edge
  // there closes a loop of live calls, whatever the order. Cutting those leaves the live arrows acyclic, so any loop the second pass finds over
  // all the remaining arrows must pass through an asynchronous arrow
  const state = new Uint8Array(n) // 0 not seen, 1 on the current path, 2 finished
  const cursor = new Int32Array(n)
  const looped = new Uint8Array(m)
  const finished = []
  // one iterative walk serves both passes (no recursion, so a long chain cannot overflow the stack); liveOnly skips the arrows out of async parts,
  // and an arrow cut as a CYCLE is already inactive, so the second pass never sees it
  const walk = (root, liveOnly) => {
    const stack = [root]
    state[root] = 1
    while (stack.length) {
      const u = stack[stack.length - 1]
      // an async part has no live arrows, so in the first pass it is finished at once, and a sink has none in either pass (see isSink);
      // otherwise skip the arrows already cut as a CYCLE
      const skipAll = isSink(u) || (liveOnly && isAsync(u))
      if (!skipAll) while (cursor[u] < edgesOf[u].length && !active[edgesOf[u][cursor[u]]]) cursor[u]++
      if (!skipAll && cursor[u] < edgesOf[u].length) {
        const e = edgesOf[u][cursor[u]++]
        const v = to[e]
        if (state[v] === 1) {
          if (liveOnly) {
            active[e] = 0
            raise('error', 'CYCLE', from[e], `The arrow from ${nameOf(from[e])} to ${nameOf(v)} closes a loop of live calls, so the run ignores it. Delete it, or put a queue in the loop so it is not a chain of live calls.`, e)
          } else {
            looped[e] = 1
            raise('info', 'ASYNC_LOOP', from[e], `The arrow from ${nameOf(from[e])} to ${nameOf(v)} closes a loop that passes through a queue, stream, topic, pipeline or a database's change arrow, which is a normal design. The run counts the traffic on this arrow once, after everything else, and does not follow it around again.`, e)
          }
        } else if (state[v] === 0) {
          state[v] = 1
          stack.push(v)
        }
      } else {
        state[u] = 2
        if (!liveOnly) finished.push(u)
        stack.pop()
      }
    }
  }
  // roots in canvas order, sources first, so the same canvas always names the same arrow
  const walkAll = (liveOnly) => {
    state.fill(0)
    cursor.fill(0)
    for (let i = 0; i < n; i++) if (role(i) === 'source' && state[i] === 0) walk(i, liveOnly)
    for (let i = 0; i < n; i++) if (state[i] === 0) walk(i, liveOnly)
  }
  walkAll(true)
  walkAll(false)
  const order = finished.reverse()
  // the arrows are sorted into lists once, so no later pass tests them: `all` is every arrow that still means something (the shares are worked
  // out over it, so a cut async arrow keeps its share of the traffic), `outs` is the ones the main pass follows, `loops` the cut async ones
  const all = Array.from({ length: n }, () => [])
  const loops = []
  for (let i = 0; i < n; i++) {
    all[i] = edgesOf[i].filter((e) => active[e])
    outs[i] = all[i].filter((e) => !looped[e])
    for (const e of all[i]) if (looped[e]) loops.push(e)
  }

  // ---- 3. routing multipliers: what share of its reads and writes each arrow carries (load-independent, so worked out once) ----
  const shareR = new Float64Array(m)
  const shareW = new Float64Array(m)
  // total partitions of the event streams that feed a part, set only for the parts a partition limit really applies to: a compute part
  // counted in instances (a worker, a server); a store, a cache or another stream is never limited by a stream's partitions
  const streamPartitions = new Float64Array(n)
  // WHY a Set of cache * n + store built once, instead of walking a cache's out-arrows for every server that calls it: with 200 servers calling
  // one cache that points at 199 stores the walk cost about 40,000 steps, the Set costs one pass over the arrows and every later question
  // ("does this cache point at that store?") is one lookup; n is at most 250, so cache * n + store is a unique small integer
  const forwards = new Set()
  for (let c = 0; c < n; c++) {
    if (role(c) !== 'cache') continue
    for (const f of all[c]) if (role(to[f]) === 'store') forwards.add(c * n + to[f])
  }
  const isInstanceConsumer = (i) => role(i) === 'compute' && spec[i].model.units === 'instances'
  for (let i = 0; i < n; i++) {
    const out = all[i]
    const k = out.length
    if (k === 0) continue
    const r = role(i)
    if (r === 'proxy' || r === 'queue') {
      // a proxy balances and a queue's consumers share the messages, so each target gets 1/k of everything; a queue's split is then
      // re-weighted by what each consumer has to spare once the first pass has shown the load (section 4)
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
      // writes go to the store, never to the cache (so the cache is not given a copy to keep warm in this model); if the cache also
      // points at that store the drawing means read-through, so the server sends that store only writes
      // WHY the reads are split across several caches: a read is answered by one cache, not asked of every cache in turn, so giving each
      // cache arrow the full read rate would count the same read once per cache (and show two caches each at the whole read load)
      let cacheCount = 0
      let hasStore = false
      for (const e of out) {
        const tr = role(to[e])
        if (tr === 'cache') {
          cacheCount++
        } else if (tr === 'store') hasStore = true
      }
      const aside = cacheCount > 0 && hasStore
      for (const e of out) {
        const tr = role(to[e])
        // a store's read share starts at 0 under cache-aside and is filled in below from the caches that do not forward to it
        shareR[e] = tr === 'cache' ? 1 / cacheCount : aside && tr === 'store' ? 0 : 1
        // WHY writes are split 1/cacheCount when there is no store to send them to directly: every cache forwards its writes (write-through), so
        // a full copy to each of k caches would reach a store behind them k times; with a direct store arrow the caches get no writes (0) and the store gets them once
        shareW[e] = tr === 'cache' ? (aside ? 0 : 1 / cacheCount) : 1
      }
      if (aside) {
        // WHY per cache and not one "behind a cache" flag for the store: a cache that points at the store forwards its own misses there (the
        // cache branch above), so counting them again from the server would double them; but a cache that does NOT point at it forwards
        // nothing, and its misses must still reach the store from the server, or they vanish. So each store gets, straight from the server,
        // the misses of exactly those caches that do not point at it (all forward: 0, read-through; none forward: the mean miss, cache-aside; with reads spread evenly the share the caches answer is the mean of their hit ratios, so the best one alone would hide the others' misses).
        // Cost: O(edges) once for the Set above, then per compute part one lookup per (its caches x its stores), so O(edges + the sum over
        // compute parts of caches x stores); that sum is at most (out-degree)^2 per part and in practice small, because every arrow is one
        // cache or one store of exactly one part (the canvas allows 400 arrows)
        for (const ce of out) {
          const c = to[ce]
          if (role(c) !== 'cache') continue
          const missShare = (1 - props[c].hitRatio) / cacheCount
          for (const e of out) if (role(to[e]) === 'store' && !forwards.has(c * n + to[e])) shareR[e] += missShare
        }
      }
    } else if (r === 'source' || r === 'fanout') {
      // a client that calls two things calls both; a topic or stream gives every subscriber the full copy
      for (const e of out) { shareR[e] = 1; shareW[e] = 1 }
    }
    // a sink does not forward, so its arrows keep share 0
    if (spec[i].block === 'event-stream') for (const e of out) if (isInstanceConsumer(to[e])) streamPartitions[to[e]] += props[i].partitions
  }
  // whether an arrow carries traffic at all, fixed here so that re-weighting a queue's split (which may give a consumer a share of 0)
  // never makes that consumer look unreached
  const carries = new Uint8Array(m)
  for (let e = 0; e < m; e++) carries[e] = shareR[e] > 0 || shareW[e] > 0 ? 1 : 0

  // ---- 4. the load pass: topological order ----
  const inR = new Float64Array(n)
  const inW = new Float64Array(n)
  const admR = new Float64Array(n) // what a part admits (less than inR only at a gateway over its limit)
  const admW = new Float64Array(n)
  const edgeRps = new Float64Array(m)
  // the traffic on a cut async arrow as the recording pass saw it (with the final shares), added back at its target in the final pass
  const loopR = new Float64Array(m)
  const loopW = new Float64Array(m)
  const reached = new Uint8Array(n)
  // true while the traffic came from a client through live calls only; a queue, a stream or a store's change arrows make the rest asynchronous
  const synchronous = new Uint8Array(n)
  // the part of each part's load that arrived from an event stream: only that share is limited by the stream's partitions
  const streamR = new Float64Array(n)
  const streamW = new Float64Array(n)
  const util = new Float64Array(n)
  const caps = new Array(n)
  const factor = new Array(n) // queueing factor, or null when overloaded

  // capacity of one part for the load it receives: per-unit model x units (x replicas for reads), special blocks aside
  // sR and sW are the part of r and w that came from an event stream
  const capacityOf = (i, r, w, sR, sW) => {
    const mod = spec[i].model
    const p = props[i]
    const special = SPECIAL_CAPACITY[spec[i].block]
    const base = special ? special(p, mod) : mod.capacity
    if (!base) return { read: null, write: null, instances: null, streamFactor: 1 }
    const partitions = streamPartitions[i]
    let units = null
    if (mod.units) {
      units = p[mod.units]
      const auto = AUTOSCALE[spec[i].block]
      if (auto && p[auto.flag]) {
        // the same busy figure as utilisation (reads and writes summed), so the instances chosen really leave it at 60 % or less; the load
        // that comes from a stream cannot use more instances than the stream has partitions, so for it extra instances do not help:
        // instances needed = enough that other / n + stream / min(n, partitions) <= target, and a stream that alone is over the
        // target needs the maximum (no number helps it, adding partitions does)
        const stream = partitions > 0 ? sR / base.read + sW / base.write : 0
        const other = r / base.read + w / base.write - stream
        let need = Math.ceil((other + stream) / AUTOSCALE_TARGET - EPSILON)
        if (partitions > 0 && need > partitions) {
          const room = AUTOSCALE_TARGET - stream / partitions
          need = room > 0 ? Math.max(partitions, Math.ceil(other / room - EPSILON)) : Infinity
        }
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
    const streamFactor = partitions > 0 && units > partitions ? units / partitions : 1
    return { read: base.read * readMult, write: base.write * mult, instances: units, streamFactor }
  }

  // one pass over the parts in topological order; inject is false for the passes that only measure and true for the final one (see below)
  const loadPass = (inject) => {
    for (const a of [inR, inW, streamR, streamW, reached, synchronous]) a.fill(0)
    // the second pass starts with the cut async arrows' traffic already waiting at their targets: the loop is counted once, not followed to a fixed point
    if (inject) {
      for (const e of loops) {
        inR[to[e]] += loopR[e]
        inW[to[e]] += loopW[e]
        if (spec[from[e]].block === 'event-stream') {
          streamR[to[e]] += loopR[e]
          streamW[to[e]] += loopW[e]
        }
      }
    }
    for (const i of order) {
      if (role(i) === 'source') {
        reached[i] = 1
        const emit = EMIT[spec[i].block]
        const [emitR, emitW] = emit ? emit(props[i]) : [0, 0]
        inR[i] = emitR
        inW[i] = emitW
      }
      const r = inR[i]
      const w = inW[i]
      // the gateway admits at most rateLimit; the excess is dropped in proportion, so the read/write mix is kept
      let aR = r
      let aW = w
      if (spec[i].block === 'api-gateway' && props[i].rateLimit > 0 && r + w > props[i].rateLimit) {
        const scale = props[i].rateLimit / (r + w)
        aR = r * scale
        aW = w * scale
      }
      admR[i] = aR
      admW[i] = aW

      const cap = capacityOf(i, aR, aW, streamR[i], streamW[i])
      caps[i] = cap
      // WHY a sum, not the larger of the two: reads and writes compete for the same instances, so each takes its share of the part's time
      // (reads / read capacity + writes / write capacity); a part doing 80 % of its read limit and 80 % of its write limit is not 80 % busy
      // but at its limit; a direction with no finite capacity (managed, or a source) adds nothing, so a part with none is 0
      // the stream share is counted again by the factor (see capacityOf), so a consumer with spare instances is still limited on stream traffic
      const extra = cap.streamFactor - 1
      let u = 0
      if (cap.read !== null) u += (aR + streamR[i] * extra) / cap.read
      if (cap.write !== null) u += (aW + streamW[i] * extra) / cap.write
      util[i] = u
      factor[i] = u < OVERLOADED_AT ? Math.min(1 / (1 - u), MAX_QUEUEING_FACTOR) : null

      // forward along the arrows that remain
      const passesSync = (spec[i].block === 'client' || synchronous[i]) && role(i) !== 'queue' && role(i) !== 'fanout' && role(i) !== 'store'
      for (const e of all[i]) {
        const er = aR * shareR[e]
        const ew = aW * shareW[e]
        if (looped[e]) {
          // WHY recorded only in a pass without injection, and its edgeRps never refreshed afterwards: the recording pass runs with the final shares,
          // so the amount kept here is the one added back at the target, and the arrow shows exactly that amount (shown = injected); the final
          // pass is not allowed to overwrite it, or the arrow, the target's load and what follows it would disagree
          if (!inject) {
            loopR[e] = er
            loopW[e] = ew
            edgeRps[e] = er + ew
          }
          continue
        }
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
        if (reached[i] && carries[e]) {
          reached[t] = 1
          if (passesSync) synchronous[t] = 1
        }
      }
    }
  }

  // what a queue's consumers have to spare for its traffic: for each arrow out, capacity for the queue's read/write mix times the share of it
  // still free (1 - busy from the other callers), never below 0; null when a consumer has no limit (it takes whatever comes)
  // used twice: to weight the split (below) and to say whether the backlog grows (section 6)
  const spareOf = (i) => {
    const arriving = inR[i] + inW[i]
    const fr = arriving > 0 ? inR[i] / arriving : 0
    const fw = 1 - fr
    const spares = []
    for (const e of all[i]) {
      const j = to[e]
      const readPer = caps[j].read === null ? 0 : fr / caps[j].read
      const writePer = caps[j].write === null ? 0 : fw / caps[j].write
      if (readPer + writePer === 0) return { arriving, spares: null }
      const fromQueue = edgeRps[e] * (readPer + writePer)
      spares.push(Math.max(0, 1 - Math.max(0, util[j] - fromQueue)) / (readPer + writePer))
    }
    return { arriving, spares }
  }

  loadPass(false)
  // WHY the extra passes are decided here and nowhere else: a queue with several consumers needs a pass to see what each consumer already
  // carries (the even-split pass 1) before its split can be re-weighted, and a cut async arrow needs its amount recorded under the FINAL
  // shares, because a cut arrow can sit downstream of a re-weighted queue and would otherwise inject a stale pass-1 amount
  const isMultiQueue = (i) => role(i) === 'queue' && all[i].length > 1
  // WHY the longest chain of multi-consumer queues: re-weighting one queue changes what reaches the queues behind it, and their weights were
  // taken from loads that did not know that yet, so each queue further down the chain needs one more round before its weights are right
  // (the depth of a part = the most multi-consumer queues on any path ending at it, one pass over the topological order)
  const depth = new Int32Array(n)
  let chain = 0
  for (const i of order) {
    if (isMultiQueue(i)) depth[i]++
    if (depth[i] > chain) chain = depth[i]
    for (const e of outs[i]) if (depth[to[e]] < depth[i]) depth[to[e]] = depth[i]
  }
  // WHY one round per queue in the chain: round 1 sees the true load of the first queue (nothing before it depends on a split), and each later
  // round sees the true load of the next queue down, so a chain of L queues is settled after L rounds; a single queue (L = 1) is therefore
  // exactly the one re-weight it always was. WHY at most 4: the canvas is small and this is a teaching model, so a longer chain stops at 4
  // rounds (its last queues are then a close approximation, not a fixed point); the loop also stops early when no share moves
  const maxRounds = Math.min(4, chain)
  // the new split of every multi-consumer queue from the latest loads, as a pending answer: it is applied only when something really moves
  // WHY weighted by spare capacity: consumers pull from a queue, so a busy one takes fewer messages and an idle one more; a consumer is then
  // overloaded only if the queue as a whole cannot keep up, which is what QUEUE_BACKLOG says; if nothing is spare, or a consumer has no
  // limit, the split stays even. Returns true when any share moved by more than EPSILON
  const pendingShare = new Float64Array(m)
  const reweightQueues = () => {
    let moved = false
    const updated = []
    for (let i = 0; i < n; i++) {
      if (!isMultiQueue(i)) continue
      const { spares } = spareOf(i)
      const total = spares === null ? 0 : spares.reduce((a, b) => a + b, 0)
      if (total <= 0) continue
      updated.push(i)
      all[i].forEach((e, k) => {
        pendingShare[e] = spares[k] / total
        if (Math.abs(pendingShare[e] - shareR[e]) > EPSILON) moved = true
      })
    }
    // all queues are judged on the same loads before any is changed, so the order the queues are visited in cannot change the answer
    if (moved) for (const i of updated) for (const e of all[i]) { shareR[e] = pendingShare[e]; shareW[e] = pendingShare[e] }
    return moved
  }
  // WHY a pass only after the shares moved: when they did not, the loads in hand were already measured with them (so pass 1 stays the only
  // pass for a design without a multi-consumer queue, and for one whose even split is already right); each pass that follows a move is also
  // the recording pass for the cut async arrows, because it runs with the shares that will be final if nothing moves again
  for (let round = 0; round < maxRounds; round++) {
    if (!reweightQueues()) break
    loadPass(false)
  }
  // the final pass injects each cut arrow's recorded traffic at its target once: the loop is counted once, not followed to a fixed point
  // (a documented approximation: what the injected traffic itself sends round the loop again is not added); without a loop the last
  // measuring pass already is the final one
  if (loops.length > 0) loadPass(true)

  // ---- the per-part answer and the issues that come from a single part ----
  const nodeOut = new Array(n)
  for (let i = 0; i < n; i++) {
    const cap = caps[i]
    const u = util[i]
    const r = inR[i]
    const w = inW[i]
    const status = u >= OVERLOADED_AT ? 'overloaded' : u >= HOT_AT ? 'hot' : 'ok'
    if (admR[i] + admW[i] < r + w - EPSILON) {
      const limit = props[i].rateLimit
      raise('warning', 'RATE_LIMITED', i, `${nameOf(i)} drops ${fmt(r + w - limit)} of ${fmt(r + w)} requests per second because they are over its limit of ${fmt(limit)}. Raise the limit, or spread callers across more gateways.`)
    }

    // the latency shown for the part is its own, weighted by the mix of reads and writes it receives
    const total = admR[i] + admW[i]
    const lat = ownLatency[i]
    const latencyMs = factor[i] === null ? null : round2((total > 0 ? (admR[i] * lat.read + admW[i] * lat.write) / total : lat.read) * factor[i])
    // the capacity shown is in total requests per second at the mix it receives now (null = managed, never the bottleneck)
    let shown = null
    if (cap.read !== null || cap.write !== null) {
      shown = u > 0 ? total / u : Math.min(cap.read === null ? Infinity : cap.read, cap.write === null ? Infinity : cap.write)
    }
    const out = { read: round2(r), write: round2(w), capacity: shown === null ? null : round2(shown), utilisation: round3(u), instances: cap.instances }
    // streamInstances: how many of those instances can work on the stream's messages, present only when the stream's partitions limit it
    if (cap.streamFactor > 1) out.streamInstances = streamPartitions[i]
    out.status = status
    out.latencyMs = latencyMs
    nodeOut[i] = out

    if (status === 'overloaded') {
      // when the stream's share of the load is the bigger part of the busy figure, more instances cannot fix it: the partitions are the limit
      const uStream = cap.streamFactor > 1 ? ((streamR[i] / cap.read) + (streamW[i] / cap.write)) * cap.streamFactor : 0
      const unitsProp = spec[i].model.units ? spec[i].propsByKey.get(spec[i].model.units) : null
      const advice = uStream > u - uStream ? `Most of its load comes from a stream that has only ${fmt(streamPartitions[i])} partitions, so only ${fmt(streamPartitions[i])} instances can work on it: add partitions to the stream.`
        : unitsProp ? `Raise its "${unitsProp.title}" setting, or put a cache or a queue in front of it.`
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
      // WHY the instance count the run used (caps) and not the setting: an autoscaled server that stayed at 1 (light load, or a max of 1) is
      // as much a single point of failure as a fixed one, while a server whose autoscale grew it past 1 for this load is not; the other two
      // branches (replicas, nodes) read settings that nothing scales, so they are unaffected
      if (r === 'compute' && mod.units === 'instances' && caps[i].instances === 1) {
        const advice = p.autoscale ? `Autoscale kept it at 1 instance, so set its instances (the least autoscale runs) to at least 2${p[AUTOSCALE[spec[i].block].max] < 2 ? ' and raise its max instances' : ''}.`
          : `Run at least 2 instances${spec[i].propsByKey.has('autoscale') ? ' (or turn on autoscale)' : ''}.`
        raise('warning', 'SINGLE_POINT_OF_FAILURE', i, `${nameOf(i)} runs as a single instance, so one crash stops everything that depends on it. ${advice}`)
      } else if (r === 'store' && mod.readReplicas && p[mod.readReplicas] === 0) {
        raise('warning', 'SINGLE_POINT_OF_FAILURE', i, `${nameOf(i)} has no replica, so if it fails the data is unavailable until it is rebuilt. Add at least one replica.`)
      } else if (MIN_NODES[spec[i].block] && p.nodes < MIN_NODES[spec[i].block]) {
        raise('warning', 'SINGLE_POINT_OF_FAILURE', i, `${nameOf(i)} has ${p.nodes} node${p.nodes === 1 ? '' : 's'}, and it needs at least ${MIN_NODES[spec[i].block]} to keep working when one fails. Raise its nodes.`)
      }
    }
    if (r === 'queue' || r === 'fanout') {
      if (all[i].length === 0) {
        raise('warning', 'NO_CONSUMER', i, `${nameOf(i)} has no arrow out, so what it receives goes nowhere. Draw an arrow from it to the worker, function or store that should take it.`)
      } else if (r === 'queue') {
        // the consumers share one backlog, so what they can drain adds up (see spareOf); a consumer with no limit drains it as fast as it fills
        const { arriving, spares } = spareOf(i)
        const drain = spares === null ? null : spares.reduce((a, b) => a + b, 0)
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
