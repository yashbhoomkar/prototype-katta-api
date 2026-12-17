'use strict'
// Why this file exists: JUDGE.md 5.5 says the scale stage uses "the existing model's (API-DESIGN 3.3.3) capacity, utilisation, autoscale,
// status and latency", not a second one. Those rules lived inside the simulator's closure, where only the simulator could reach them. They
// are here as plain functions of (block spec, settings, load), so services/simulator.js and the judge's scale stage call the very same code and
// a change to a teaching number or to the busy figure changes both at once. Plain JavaScript with no Node-only APIs, like the rest of core/.

// the thresholds of the contract: 70 % busy is "hot" (latency is already visibly rising), 100 % is "overloaded" (requests time out)
const HOT_AT = 0.7
const OVERLOADED_AT = 1
// latency grows by 1 / (1 - utilisation), the textbook queueing curve, capped so a part at 99.9 % does not show 1000x; at the cap it is
// already "hot", and from 100 % the latency is null because the requests would time out
const MAX_QUEUEING_FACTOR = 10
// autoscale keeps a server at most 60 % busy, the usual scaling target, which leaves room for a spike while new instances start
const AUTOSCALE_TARGET = 0.6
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

// a wide-column cluster needs a quorum of 3 to survive losing a node, so fewer is a single point of failure whatever else is set
const MIN_NODES = { 'wide-column-database': 3 }

// The SINGLE_POINT_OF_FAILURE warning of a part that traffic reaches, or null (API-DESIGN 3.3.3): a compute part the run left at one instance (an
// autoscaled server counts too when autoscale kept it at 1), a store with replicas and none set, or a cluster below its quorum. Managed parts and
// the key-value store are skipped. WHY the instance count the run used (`instances`) and not the setting: an autoscaled server that stayed at 1
// (light load, or a max of 1) is as much a single point of failure as a fixed one, while a server whose autoscale grew it past 1 for this load is not;
// the other two branches (replicas, nodes) read settings that nothing scales, so they are unaffected. name: how the part is called in the message.
const singlePointOfFailure = (spec, p, instances, name) => {
  const mod = spec.model
  if (spec.role === 'compute' && mod.units === 'instances' && instances === 1) {
    const advice = p.autoscale ? `Autoscale kept it at 1 instance, so set its instances (the least autoscale runs) to at least 2${p[AUTOSCALE[spec.block].max] < 2 ? ' and raise its max instances' : ''}.`
      : `Run at least 2 instances${spec.propsByKey.has('autoscale') ? ' (or turn on autoscale)' : ''}.`
    return `${name} runs as a single instance, so one crash stops everything that depends on it. ${advice}`
  }
  if (spec.role === 'store' && mod.readReplicas && p[mod.readReplicas] === 0) return `${name} has no replica, so if it fails the data is unavailable until it is rebuilt. Add at least one replica.`
  if (MIN_NODES[spec.block] && p.nodes < MIN_NODES[spec.block]) return `${name} has ${p.nodes} node${p.nodes === 1 ? '' : 's'}, and it needs at least ${MIN_NODES[spec.block]} to keep working when one fails. Raise its nodes.`
  return null
}

// Capacity of one part for the load it receives: per-unit model x units (x replicas for reads), special blocks aside.
//   spec: the components lookup entry (role, block, model); p: the part's settings with defaults filled in
//   partitions: total partitions of the event streams that feed the part (0 when none), sR and sW: the part of r and w that came from a stream
//   managed: optional ceiling in requests a second from the judge's caps (JUDGE.md 8.3.1); a part whose model has no capacity gets it as its
//   capacity, and one that has a capacity may not exceed it. The simulator never passes it, so its numbers are unchanged.
const capacityOf = (spec, p, partitions, r, w, sR, sW, managed) => {
  const mod = spec.model
  const special = SPECIAL_CAPACITY[spec.block]
  const base = special ? special(p, mod) : mod.capacity
  if (!base) {
    // WHY a managed ceiling is the capacity of a part that has none: JUDGE.md 8.3.1, so a design built only of managed blocks still has a breaking point
    if (managed !== undefined && managed !== null) return { read: managed, write: managed, instances: null, streamFactor: 1 }
    return { read: null, write: null, instances: null, streamFactor: 1 }
  }
  let units = null
  if (mod.units) {
    units = p[mod.units]
    const auto = AUTOSCALE[spec.block]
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
  let read = base.read * readMult
  let write = base.write * mult
  if (managed !== undefined && managed !== null) {
    read = Math.min(read, managed)
    write = Math.min(write, managed)
  }
  return { read, write, instances: units, streamFactor }
}

// WHY a sum, not the larger of the two: reads and writes compete for the same instances, so each takes its share of the part's time
// (reads / read capacity + writes / write capacity); a part doing 80 % of its read limit and 80 % of its write limit is not 80 % busy
// but at its limit; a direction with no finite capacity (managed, or a source) adds nothing, so a part with none is 0
// the stream share is counted again by the factor (see capacityOf), so a consumer with spare instances is still limited on stream traffic
const utilisationOf = (cap, r, w, sR, sW) => {
  const extra = cap.streamFactor - 1
  let u = 0
  if (cap.read !== null) u += (r + sR * extra) / cap.read
  if (cap.write !== null) u += (w + sW * extra) / cap.write
  return u
}

// the queueing factor of a busy figure, or null when overloaded (an overloaded part has no latency: its requests time out)
const queueingFactor = (u) => (u < OVERLOADED_AT ? Math.min(1 / (1 - u), MAX_QUEUEING_FACTOR) : null)

const statusOf = (u) => (u >= OVERLOADED_AT ? 'overloaded' : u >= HOT_AT ? 'hot' : 'ok')

module.exports = {
  HOT_AT,
  OVERLOADED_AT,
  MAX_QUEUEING_FACTOR,
  AUTOSCALE_TARGET,
  EPSILON,
  SPECIAL_CAPACITY,
  SPECIAL_LATENCY,
  AUTOSCALE,
  capacityOf,
  utilisationOf,
  queueingFactor,
  statusOf,
  MIN_NODES,
  singlePointOfFailure,
}
