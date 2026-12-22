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

// specs: build/canvas.js partSpecs -> { parts: Map(name -> part), timeouts: { balancer } }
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
  return { parts, balancerTimeoutS: (balancer && block(balancer.config).timeout_seconds) || LB_TIMEOUT_S }
}

module.exports = { engineDesign }
