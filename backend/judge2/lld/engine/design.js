// The design as the engine sees it: every part with its model, units, zone and the settings of the reader's own files
// that decide how it fails (23 section 6). Built from the same part specs the Python world is built from.
'use strict'

const { modelFor } = require('./models')
const { serviceOf } = require('./services')

// Why these: the load balancer's own defaults for a target group with no health_check (runtime/katta/parts/lb.py)
const CHECK_INTERVAL_S = 10
const UNHEALTHY_AFTER = 2
// Why 30 s: ALB's and Google's default request timeout, and lb.py's (timeout_seconds)
const LB_TIMEOUT_S = 30
// Why 30 s: a server with no load balancer in front has no health check of the reader's; a caller's name lookup then
// moves traffic no faster than this
const NO_CHECK_S = 30

const block = (config) => (config && config.load_balancer) || {}

// Seconds until the load balancer in front of `server` stops sending a dead copy its share.
// Why from the file: the reader's health check is what decides it (21 section 7.2 step 3)
function detectSeconds(specs, server) {
  const front = specs.find((s) => s.kind === 'load-balancer' && s.arrows.includes(server.name))
  if (!front) return NO_CHECK_S
  const group = ((block(front.config).target_groups || {})[server.name] || {}).health_check || {}
  return (group.interval_seconds || CHECK_INTERVAL_S) * (group.unhealthy_threshold || UNHEALTHY_AFTER)
}

// Why a list either way: a condition or a `forward_to` is written as one value or several (parts/lb.py)
const listOf = (v) => [v].flat().filter((x) => typeof x === 'string')

// Each load balancer's rules in the file's order, as { match, to } (`to`: the servers it forwards to).
function balancersOf(specs) {
  return specs.filter((s) => s.kind === 'load-balancer')
    .map((s) => ({ name: s.name, rules: (block(s.config).rules || []).filter(Boolean).map((r) => ({ match: r.match || {}, to: listOf(r.forward_to) })) }))
}

// Why the same as lb.py's compile_glob: `*` is any run of characters, `?` exactly one, over the whole path
const glob = (pattern) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 's')

// Whether a rule takes the requests of an endpoint ("GET /links/{code}"). Why '~' for a path value: a rule for every
// value matches it, one written for a few values does not, and those few are only a slice of the endpoint's requests.
function ruleTakes({ match }, endpoint) {
  const [method, path] = endpoint.split(' ')
  if (match.method && !listOf(match.method).includes(method)) return false
  return !match.path || listOf(match.path).some((p) => glob(p).test(path.replace(/\{\w+\}/g, '~')))
}

// The server lists one endpoint's requests are spread over, of all `endpoints`. Why per rule: a server that only a
// GET rule names serves no POST, so pooling every list moved load onto servers that never get it.
function spreadsFor(design, endpoint, endpoints) {
  // Why: a design written by hand (tests) has the lists and no rules
  if (!design.balancers) return design.spreads
  const on = new Set([...endpoint.calls, ...endpoint.after].map((r) => r.part))
  return design.balancers.filter((b) => on.has(b.name)).flatMap((b) => {
    const firstFor = (name) => b.rules.find((r) => ruleTakes(r, name))
    const own = firstFor(endpoint.name)
    const taken = new Set(endpoints.map((e) => firstFor(e.name)))
    // Why also a rule no endpoint's own path meets: it is for calls between servers, which the endpoint may cause. Not
    // when it names a server of the endpoint's own rule, whose rows are then the endpoint's own requests.
    const internal = (r) => !taken.has(r) && !(own && own.to.some((s) => r.to.includes(s)))
    return b.rules.filter((r) => r.to.length > 1 && (r === own || internal(r))).map((r) => r.to)
  })
}

// Why these kinds: they keep keys, so two of one kind with the same file may be one store split by key
const KEYED_KINDS = new Set(['sql-database', 'document-database', 'key-value-store', 'wide-column-database', 'cache', 'object-storage', 'search-engine', 'identity', 'data-warehouse'])
// A part's file without what does not change what it does (comments are already gone from parsed data)
const contentOf = (spec) => JSON.stringify([spec.kind, spec.statements && spec.statements.map((s) => s.text.replace(/\s+/g, ' ')), spec.config ?? null])

// Stores of one kind with the same schema or settings (two shards of the reader's own making).
function twinsOf(specs) {
  const sets = new Map()
  for (const spec of specs.filter((s) => KEYED_KINDS.has(s.kind))) {
    if (!sets.has(contentOf(spec))) sets.set(contentOf(spec), [])
    sets.get(contentOf(spec)).push(spec.name)
  }
  return [...sets.values()].filter((set) => set.length > 1)
}

// specs: build/canvas.js partSpecs -> { parts: Map(name -> part), balancers, twins, balancerTimeoutS }
function engineDesign(specs) {
  const parts = new Map()
  for (const spec of specs) {
    const model = modelFor(spec)
    if (!model) continue
    const sizes = spec.sizes || {}
    const layout = model.layout(sizes)
    parts.set(spec.name, {
      name: spec.name,
      kind: spec.kind,
      model,
      zone: spec.zone || null,
      ...layout,
      // Why by units for a store that spreads its data over them: every node adds room, and each extra copy of the data a
      // search engine keeps (`copies`) takes it again. A sharded store holds a whole shard on each of its instances instead.
      room: model.groupBytes ? model.groupBytes * (model.spreadsData ? layout.perGroup / (layout.copies || 1) : layout.groups) : null,
      // Why only an outside service: its limit is the problem's figure for that provider (build/build.js standInRates)
      rate: spec.rate_limit_per_s ?? null,
      // Why the account's default and never a canvas value: the HLD gate's hash covers no concurrency, so a number typed
      // here would be capacity the HLD judge never saw
      concurrency: model.slotsMax || null,
      // Why only replicas make a failover: with one unit there is nothing to promote (row 79)
      failoverS: spec.kind === 'server' ? detectSeconds(specs, spec) : model.failoverS ?? 0,
      replaceS: model.replaceS ?? null,
      // Why apart from failoverS: it applies only when a shard has no drawn unit left (state.js stateAt)
      standby: serviceOf(spec)?.standby ?? null,
      // Why: a durable in-memory store (MemoryDB) is never emptied by the flush fault
      durable: spec.component === 'aws.memorydb',
    })
  }
  const balancer = specs.find((s) => s.kind === 'load-balancer')
  const balancers = balancersOf(specs)
  // Why kept: whether any list exists at all, which saves the work of spreading for a design with none
  const spreads = balancers.flatMap((b) => b.rules.map((r) => r.to)).filter((to) => to.length > 1)
  return { parts, balancers, spreads, twins: twinsOf(specs), balancerTimeoutS: (balancer && block(balancer.config).timeout_seconds) || LB_TIMEOUT_S }
}

module.exports = { engineDesign, spreadsFor }
