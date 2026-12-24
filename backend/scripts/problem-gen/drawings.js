'use strict'
// Why this file exists: the context repo names the designs that were run ("key-value store with 12 partitions, cache of 2
// nodes, 8 servers in each of 3 zones") and the flaws to make. This draws them, for the HLD judge and as LLD sizes.
const { yaml, line } = require('./write')

const KINDS = { sql: 'sql-database', kv: 'key-value-store', docs: 'document-database', wide: 'wide-column-database' }
const NAMES = { sql: 'SQL database', kv: 'Key-value table', docs: 'Document database', wide: 'Wide-column database' }
const SUFFIX = { sql: '_db', kv: '_table', docs: '_docs', wide: '_rows' }
// Why 10,000: the requests a second of one load balancer node (capacity.yaml)
const LB_NODE = 10000
const up = (n, by) => Math.max(1, Math.ceil(n * by - 1e-9))

// The most requests a second any test sends: rush hour is 3 x the peak, a burst raises one endpoint
function highest(source) {
  const bursts = [...source.hld.visible, ...source.hld.hidden].map((t) => (t.load && t.load.multiplier) || 1)
  // Why 1 for a hot key: that test raises all traffic, only a share of it goes to the one key
  const share = (t) => t.kind === 'hot_key' ? 1 : (source.endpoints.find((e) => t.load && e.key === t.load.endpoint) || { share: 1 }).share
  return source.peak * Math.max(3, ...[...source.hld.visible, ...source.hld.hidden].map((t, i) => 1 + (bursts[i] - 1) * share(t)))
}
const lbNodes = (source) => Math.max(3, Math.ceil(highest(source) / LB_NODE) + 1)

// One drawing. `d` is a design of source.js, with: zone (the database sits in one zone), noStore (only a cache),
// viaJobs (the servers only hand the work on)
function draw(source, spec, d) {
  const zones = ['a', 'b', 'c'].slice(0, d.zones)
  const serves = source.endpoints.map((e) => e.key)
  const store = { id: 'store', kind: KINDS[d.store], name: NAMES[d.store], zone: d.zone || null, sizes: { shards: d.shards, ...(d.store === 'sql' || d.store === 'docs' ? { replicas: d.replicas } : {}) } }
  const parts = [
    ...Object.entries(spec.callers).map(([id, text]) => ({ id, kind: 'client', name: line(text).name, caller: id })),
    ...(d.cdn ? [{ id: 'cdn', kind: 'cdn', name: 'CDN', zone: null, sizes: { copies: d.cdn } }] : []),
    { id: 'lb', kind: 'load-balancer', name: 'Load balancer', zone: null, sizes: { nodes: lbNodes(source) } },
    ...zones.map((z) => ({ id: `api_${z}`, kind: 'server', name: `Servers (zone ${z})`, zone: `zone-${z}`, sizes: { copies: d.servers }, serves })),
    ...(d.cache ? [{ id: 'cache', kind: 'cache', name: 'Cache', zone: null, sizes: { nodes: d.cache } }] : []),
    ...(d.noStore ? [] : [store]),
    ...(d.workers ? [{ id: 'jobs', kind: d.stream ? 'event-stream' : 'queue', name: d.stream ? 'Event stream' : 'Queue', zone: null, ...(d.stream ? { sizes: { shards: d.streamShards || d.shards } } : {}) },
      ...zones.map((z) => ({ id: `worker_${z}`, kind: 'worker', name: `Workers (zone ${z})`, zone: `zone-${z}`, sizes: { copies: d.workers } }))] : []),
  ]
  // Why after the workers: work that calls another company leaves the drawing there, and the judge asks that whoever does it can reach it
  const outside = Object.values(source.work).flat().some((r) => r.role === 'external')
  if (outside) parts.push({ id: 'outside', kind: 'external-service', name: 'The other company', zone: null })
  const stores = [...(d.cache ? ['cache'] : []), ...(d.noStore ? [] : ['store'])]
  const arrows = [
    ...Object.keys(spec.callers).map((id) => ({ from: id, to: d.cdn ? 'cdn' : 'lb' })), ...(d.cdn ? [{ from: 'cdn', to: 'lb' }] : []),
    ...zones.map((z) => ({ from: 'lb', to: `api_${z}` })),
    ...zones.flatMap((z) => [...stores.filter((s) => !d.viaJobs || s === 'cache'), ...(d.workers ? ['jobs'] : [])].map((to) => ({ from: `api_${z}`, to }))),
    // Why: a flaw without workers must still reach the company, from the servers
    ...(outside && d.noStore && !d.workers ? zones.map((z) => ({ from: `api_${z}`, to: 'outside' })) : []),
    ...(d.workers ? zones.flatMap((z) => [{ from: 'jobs', to: `worker_${z}` }, ...[...stores, ...(outside ? ['outside'] : [])].map((to) => ({ from: `worker_${z}`, to }))]) : []),
  ]
  return { parts, arrows }
}

const sizesText = (d) => [
  d.noStore ? 'no database' : `${NAMES[d.store]} with ${d.shards} partitions${d.replicas ? ` and ${d.replicas} read copies` : ''}${d.zone ? ' in one zone' : ''}`,
  d.cache ? `a cache of ${d.cache} nodes` : 'no cache', ...(d.cdn ? [`a CDN of ${d.cdn}`] : []), ...(d.workers ? [`${d.workers} workers in each zone`] : []), `${d.servers} servers in each of ${d.zones} zones`,
].join(', ')

function drawingYaml(source, spec, d, { expect, why, mustFail }) {
  const { parts, arrows } = draw(source, spec, d)
  return [
    `# ${expect === 'correct' ? 'A design that meets the requirements' : 'A design with one flaw'}. It tests our tests; a reader's design is never compared with it.`,
    `# Why: says in words what this drawing shows.\n${yaml({ expect, why: `${why ? `${why} ` : ''}${sizesText(d)}.` })}`,
    ...(mustFail ? [`# Why: the other half of each test's \`catches\`.\nmust_fail: [${mustFail.join(', ')}]`] : []),
    `# Why zone null: a managed part whose copies the provider spreads over all zones.\n${yaml({ parts })}`,
    `arrows:\n${arrows.map((a) => `  - { from: ${a.from}, to: ${a.to} }`).join('\n')}`,
  ].join('\n') + '\n'
}

// Each flaw of the context repo as a change of a good design. `step` 0, 1, 2... makes it harsher until its tests notice it.
// Why steps: the sizes in the context repo were tried on an older judge, and a flaw that is not noticed shows nothing.
const HARSHER = [1, 0.7, 0.5, 0.3, 0.15, 0.05]
const FLAWS = {
  // Why no stream or workers: "only in the cache" has none; with them the judge finds a store that decides, and the flaw never fails
  'only-in-cache': { from: () => true, change: (d) => ({ ...d, cache: d.cache || 2, noStore: true, workers: 0, stream: false, viaJobs: false }) },
  'one-zone-database': { from: () => true, change: (d, h) => ({ ...d, shards: up(d.shards, 0.5 * h), replicas: 0, zone: 'zone-a' }) },
  'half-the-servers': { from: () => true, change: (d, h) => ({ ...d, servers: up(d.servers, 0.45 * h) }) },
  'far-too-few-partitions': { from: () => true, change: (d, h) => ({ ...d, shards: up(d.shards, 0.25 * h) }) },
  'too-few-partitions': { from: () => true, change: (d, h) => ({ ...d, shards: up(d.shards, 0.45 * h) }) },
  'small-store-behind-cache': { from: (d) => d.cache > 0, change: (d, h) => ({ ...d, shards: up(d.shards, 0.3 * h) }) },
  'one-cache-node-small-store': { from: (d) => d.cache > 0, change: (d, h) => ({ ...d, cache: 1, shards: up(d.shards, 0.3 * h) }) },
  'few-sql-shards': { from: (d) => d.store === 'sql', change: (d, h) => ({ ...d, shards: up(d.shards, 0.33 * h) }) },
  'no-cache': { from: (d) => d.cache > 0, change: (d) => ({ ...d, cache: 0 }) },
  'too-few-workers': { from: (d) => d.workers > 0, change: (d, h) => ({ ...d, workers: up(d.workers, 0.45 * h) }) },
  'plain-queue': { from: (d) => d.stream, change: (d) => ({ ...d, stream: false }) },
  // Why both: the same mistake in two stories, the answer is given before anything is decided
  'assign-later': { from: () => true, change: (d) => ({ ...d, workers: d.workers || d.servers, stream: true, viaJobs: true }) },
  'count-later': { from: () => true, change: (d) => ({ ...d, workers: d.workers || d.servers, stream: true, viaJobs: true }) },
  'one-cache-node': { from: (d) => d.cache > 0, change: (d) => ({ ...d, cache: 1 }) },
}
const nameOf = (d) => [d.store, d.cache ? 'cache' : 'no-cache', ...(d.cdn ? ['cdn'] : []), ...(d.workers ? [d.stream ? 'stream' : 'queue'] : []), `${d.zones === 3 ? 'three' : 'two'}-zones`].join('-')

module.exports = { draw, drawingYaml, FLAWS, HARSHER, KINDS, SUFFIX, nameOf, lbNodes, up }
