// The design as the engine sees it: every part with its model, units, zone and the settings of the reader's own files
// that decide how it fails (23 section 6). Built from the same part specs the Python world is built from.
'use strict'

const { MODELS } = require('./models')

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

// The server parts each load balancer rule spreads its requests over (a `forward_to` list, parts/lb.py).
function spreadsOf(specs) {
  return specs.filter((s) => s.kind === 'load-balancer')
    .flatMap((s) => (block(s.config).rules || []).map((r) => r && r.forward_to))
    .filter((to) => Array.isArray(to) && to.length > 1)
}

// Why these kinds: they keep keys, so two of one kind with the same file may be one store split by key
const KEYED_KINDS = new Set(['sql-database', 'document-database', 'key-value-store', 'wide-column-database', 'cache', 'object-storage', 'search-engine'])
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

// specs: build/canvas.js partSpecs -> { parts: Map(name -> part), spreads, twins, spreadOf, timeouts: { balancer } }
function engineDesign(specs) {
  const parts = new Map()
  for (const spec of specs) {
    const model = MODELS[spec.kind]
    if (!model) continue
    const sizes = spec.sizes || {}
    parts.set(spec.name, {
      name: spec.name,
      kind: spec.kind,
      model,
      zone: spec.zone || null,
      ...model.layout(sizes),
      // Why the account's default and never a canvas value: the HLD gate's hash covers no concurrency, so a number typed
      // here would be capacity the HLD judge never saw
      concurrency: model.slotsMax || null,
      // Why only replicas make a failover: with one unit there is nothing to promote (row 79)
      failoverS: spec.kind === 'server' ? detectSeconds(specs, spec) : model.failoverS ?? 0,
      replaceS: model.replaceS ?? null,
    })
  }
  const balancer = specs.find((s) => s.kind === 'load-balancer')
  const spreads = spreadsOf(specs)
  // Why the first name as the set's: it only has to be the same for every server of the set
  const twins = twinsOf(specs)
  const spreadOf = new Map([...spreads, ...twins].flatMap((set) => set.map((name) => [name, `spread ${set[0]}`])))
  return { parts, spreads, twins, spreadOf, balancerTimeoutS: (balancer && block(balancer.config).timeout_seconds) || LB_TIMEOUT_S }
}

module.exports = { engineDesign }
