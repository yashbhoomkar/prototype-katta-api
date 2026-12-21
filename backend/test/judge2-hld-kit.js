'use strict'
// Why this file exists: the three HLD test files (load, route, costs) need the same inputs: the real capacity file built once, a
// small made-up problem whose numbers are easy to do by hand, and a short way to write a drawing. It is not a test file
// (the name does not end in .test.js), so `npm test` does not run it on its own.
const { buildCapacity, parseYaml, buildProblemSpec, buildDesignGraph } = require('../judge2/hld/load')
const { createNodeStore, readCapacityText } = require('../judge2/hld/load/nodeStore')

// built once: parsing 1,600 lines per test would only slow the suite, and the result is frozen so no test can change it
const capacity = buildCapacity(parseYaml(readCapacityText(), 'capacity.yaml'))
const store = createNodeStore()

// Why a made-up problem: 1,000 requests a second split 90/10 gives round numbers (900 reads, 100 writes), so every expected
// count in a test can be checked by head. Two callers so a test can leave one of them unconnected.
const tinyProblem = () => ({
  version: 1,
  slug: 'tiny',
  title: 'Tiny',
  callers: [
    { id: 'user', name: 'User' },
    { id: 'admin', name: 'Admin' },
  ],
  traffic: { peak_rps: 1000 },
  endpoints: [
    { title: 'Read', method: 'GET', path: '/items/{id}', called_by: ['user'], traffic_share: 0.9, target: { p99_ms: 100 }, safe_to_retry: true },
    { title: 'Write', method: 'POST', path: '/items', called_by: ['admin'], traffic_share: 0.1, target: { p99_ms: 200 }, safe_to_retry: false },
  ],
  data: { horizon_days: 30, entities: [{ name: 'item', record_bytes: 100, initial_records: 10, growth_per_day: 5 }] },
  key_skew: { top_fraction: 0.01, top_share: 0.5 },
  targets: { max_error_rate: 0.01, recover_within_s: 30 },
  caps: { copies: 10, replicas: 2, nodes: 4, shards: 4 },
})

// Why these rows: the same shape as the URL shortener's hld.yaml (server, cache, db read on a miss, cache fill), plus a
// write, so the tests exercise the conventions on a problem whose numbers are not the real one's.
const tinyHld = () => ({
  tests_version: 1,
  costs: {
    'GET /items/{id}': [
      { role: 'server', op: 'handle', count: 1 },
      { role: 'cache', op: 'get', count: 1 },
      { role: 'db', op: 'read', count: { factor: 'cache_hit_ratio', complement: true } },
      { role: 'cache', op: 'set', count: { factor: 'cache_hit_ratio', complement: true } },
    ],
    'POST /items': [
      { role: 'server', op: 'handle', count: 1 },
      { role: 'db', op: 'write', count: 1 },
    ],
  },
  hidden: { cache_hit_ratio: { value: 0.8, why: 'a test number' } },
})

// builds the tiny spec, after letting a test change either document first
function tinySpec(mutate) {
  const p = tinyProblem()
  const h = tinyHld()
  if (mutate) mutate(p, h)
  return buildProblemSpec(p, h)
}

// Why helpers for parts: a drawing in a test should read like the picture. `serves` defaults to both endpoints of the tiny
// problem, because most tests want a server that serves everything.
const BOTH = ['GET /items/{id}', 'POST /items']
const client = (id, caller) => ({ id, kind: 'client', name: id, caller })
const server = (id, copies, serves = BOTH, zone = 'zone-a') => ({ id, kind: 'server', name: id, zone, sizes: { copies }, serves })
const part = (id, kind, sizes, zone = null) => ({ id, kind, name: id, zone, sizes })
const arrows = (...pairs) => pairs.map(([from, to]) => ({ from, to }))
const design = (parts, arrowList, options) => buildDesignGraph({ parts, arrows: arrowList }, capacity, options)

// Why here: the timeline tests (and later the judge) build the engine's input the same way the steady tests do: route, then costs
function inputOf(spec, d) {
  const { computePaths } = require('../judge2/hld/route')
  const { computeCosts } = require('../judge2/hld/costs')
  const paths = computePaths(spec, d)
  return { spec, design: d, paths, costs: computeCosts(spec, d, paths), capacity }
}

// the real URL shortener, loaded the way a script would: through the Node store
async function realProblem() {
  const { loadProblemSpec } = require('../judge2/hld/load')
  return loadProblemSpec(store, 'url-shortener')
}
async function realDesign(file) {
  const { loadDesignGraph } = require('../judge2/hld/load')
  const spec = await realProblem()
  return loadDesignGraph(store, `url-shortener/hld/designs/${file}.yaml`, capacity, { endpointKeys: spec.endpoints.map((e) => e.key) })
}

// Why tolerant comparison: counts are rounded to 12 decimals, so 1/3 is 0.333333333333, not 1/3; times a rate of thousands a second
// that leaves an error far below 1e-6
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps

// Why a memory store: the judge-level tests (verdicts, Run against Submit, the plan) need a whole problem in a few strings, with the
// judge's own data files (capacity, generic tests) read for real. `files` maps "<slug>/..." paths to text; a missing path is null,
// which is how the browser sees a hidden file.
function memoryStore(files) {
  return {
    readText: async (p) => (Object.hasOwn(files, p) ? files[p] : null),
    readJudgeText: (name) => store.readJudgeText(name),
    listFiles: () => [],
  }
}

module.exports = { memoryStore, capacity, store, tinyProblem, tinyHld, tinySpec, BOTH, client, server, part, arrows, design, inputOf, realProblem, realDesign, near }
