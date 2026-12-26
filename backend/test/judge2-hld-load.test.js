// tests: the HLD judge's load step (backend/judge2/hld/load): capacity lookup, ProblemSpec and DesignGraph. Why: every later step
// trusts these frozen objects, so a wrong unit count, a swallowed typo or an error that hides the other errors would turn
// into a wrong verdict far from its cause.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')
const L = require('../judge2/hld/load')
const { capacity, store, tinyProblem, tinyHld, tinySpec, client, server, part, design, realProblem, realDesign } = require('./judge2-hld-kit')

// the problems of a throwing call, as "where: message" lines, so a test can say what the author would read
const problemsOf = (fn) => {
  try {
    fn()
  } catch (e) {
    assert.ok(e instanceof L.HldLoadError, `expected an HldLoadError, got ${e}`)
    return e.problems.map((p) => `${p.where}: ${p.message}`)
  }
  assert.fail('expected the call to throw')
}
const has = (lines, ...parts) => lines.some((l) => parts.every((p) => l.includes(p)))

// ---- capacity.yaml -------------------------------------------------------------------------------------------------

// Intent: a kind or pool missing from the lookup would make a whole component invisible to the engine
test('capacity.yaml builds into a frozen lookup with every kind, canvas kind and pool', () => {
  // Why: a kind missing from the lookup would make a whole component invisible to the judge
  assert.strictEqual(Object.keys(capacity.kinds).length, 33)
  assert.strictEqual(capacity.byCanvasKind['sql-database'], 'sql_database')
  assert.strictEqual(capacity.byCanvasKind['search-engine'], 'search')
  assert.ok(Object.isFrozen(capacity) && Object.isFrozen(capacity.kinds.cache.limits.ops_per_second))
  // Why the lowest value: a pool is one budget, and the judge uses the weakest cloud's figure (the file's header)
  assert.strictEqual(capacity.pools.aws_api_gateway_account.rate.value, 10000)
  assert.strictEqual(capacity.pools.aws_api_gateway_account.burst.value, 5000)
  assert.strictEqual(capacity.pools.azure_service_bus_namespace.rate.value, 300)
  assert.deepStrictEqual(
    capacity.pools.azure_service_bus_namespace.rate.members.map((m) => `${m.kind}.${m.limit}`),
    ['queue.messages_per_second', 'pubsub.publish_messages_per_second'],
  )
})

// Intent: reads grow with every node but writes only go to the primary; mixing them up would let a write-heavy design pass
test('capacityOf: a unit limit grows with units, a part limit does not', () => {
  // Why: a primary and 2 read replicas are 3 nodes that each serve reads, but writes only ever go to the primary
  const reads = L.capacityOf(capacity, 'sql_database', 'reads_per_second', { replicas: 2 })
  assert.deepStrictEqual([reads.units, reads.perUnit, reads.total, reads.shareKey], [3, 5000, 15000, null])
  const writes = L.capacityOf(capacity, 'sql_database', 'writes_per_second', { replicas: 2 })
  assert.deepStrictEqual([writes.units, writes.total], [null, 1000])
  // Why: a size the reader left out is the default of one
  assert.strictEqual(L.capacityOf(capacity, 'key_value_store', 'reads_per_second', {}).total, 3000)
  assert.strictEqual(L.capacityOf(capacity, 'key_value_store', 'reads_per_second', { shards: 4 }).total, 12000)
  assert.strictEqual(L.capacityOf(capacity, 'load_balancer', 'requests_per_second', { nodes: 3 }).total, 30000)
  assert.strictEqual(L.capacityOf(capacity, 'server', 'requests_per_second', { copies: 22 }).total, 4400)
  // Why document_store: api #125 point 5, a node is a primary or a replica, as in sql_database
  assert.strictEqual(L.capacityOf(capacity, 'document_store', 'reads_per_second', { replicas: 1 }).total, 8000)
  // Why null: "no such number" must be told apart from zero
  assert.strictEqual(L.capacityOf(capacity, 'cache', 'no_such_limit', {}), null)
  assert.strictEqual(L.capacityOf(capacity, 'no_such_kind', 'x', {}), null)
})

// Intent: api #125 points 1 and 2: shared quotas must be one budget, or two parts would double what the cloud really allows
test('capacityOf: account and namespace limits are one budget for the whole drawing', () => {
  // Why: api #125 point 1, two schedulers in one account share one quota instead of doubling it
  const s = L.capacityOf(capacity, 'scheduler', 'max_schedules', {})
  assert.deepStrictEqual([s.scope, s.total, s.shareKey], ['account', 1000, 'account:scheduler.max_schedules'])
  assert.strictEqual(L.capacityOf(capacity, 'event_stream', 'max_units', { shards: 5 }).shareKey, 'namespace:event_stream.max_units')
  // Why: api #125 point 2, a function has a per-function cap and an account-wide cap, each with its own key
  const f = L.capacityOf(capacity, 'function', 'account_max_environments', { copies: 7 })
  assert.deepStrictEqual([f.total, f.shareKey], [250, 'account:function.account_max_environments'])
  assert.strictEqual(L.capacityOf(capacity, 'function', 'max_environments', { copies: 7 }).total, 100)
})

// Intent: api #125 points 3 and 7: parts of different kinds that draw on one cloud quota must see the same budget and key
test('capacityOf: pooled limits of different kinds share one key and take the lowest value', () => {
  // Why: api #125 point 3, a queue and a topic in one namespace must not each get the whole budget
  const q = L.capacityOf(capacity, 'queue', 'messages_per_second', {})
  const t = L.capacityOf(capacity, 'pubsub', 'publish_messages_per_second', {})
  assert.strictEqual(q.shareKey, 'pool:azure_service_bus_namespace:rate')
  assert.strictEqual(t.shareKey, q.shareKey)
  assert.strictEqual(q.total, 300)
  assert.strictEqual(t.total, 300)
  // Why: api #125 point 7, the burst bucket is the same pool's second budget, never compared with the rate
  const burst = L.capacityOf(capacity, 'api_gateway', 'burst_requests', {})
  const rate = L.capacityOf(capacity, 'api_gateway', 'requests_per_second', {})
  assert.deepStrictEqual([burst.shareKey, burst.total], ['pool:aws_api_gateway_account:burst', 5000])
  assert.deepStrictEqual([rate.shareKey, rate.total], ['pool:aws_api_gateway_account:rate', 10000])
  assert.strictEqual(L.capacityOf(capacity, 'realtime_gateway', 'account_requests_per_second', {}).shareKey, rate.shareKey)
})

// Intent: api #125 point 6: a search limit follows replicas or partitions, and picking the wrong one halves or doubles capacity
test('capacityOf: scales_with picks the size a search limit follows (api #125 point 6)', () => {
  const sizes = { replicas: 2, shards: 3 }
  // queries per second follow replicas (1 + 2 = 3 units), storage follows partitions (3), the kind's own unit is both (9)
  assert.deepStrictEqual(
    [L.capacityOf(capacity, 'search', 'queries_per_second', sizes).total, L.capacityOf(capacity, 'search', 'storage_gb_per_unit', sizes).total],
    [300, 480],
  )
  assert.strictEqual(L.unitsFor(capacity, 'search', sizes), 9)
  assert.strictEqual(L.unitsFor(capacity, 'search', {}), 1)
})

// Intent: a typo in capacity.yaml must stop the load with every mistake named, not quietly change a limit
test('buildCapacity names every mistake in capacity.yaml at once', () => {
  const doc = YAML.parse(fs.readFileSync(path.join(__dirname, '..', 'judge2', 'hld', 'capacity.yaml'), 'utf8'))
  doc.kinds.cache.limits[0].scope = 'everywhere'
  // scales_with on a fixed ceiling, a pool on a per-unit limit, a typo in units_from, and a duplicate canvas kind
  doc.kinds.cache.limits[1].scope = 'part'
  doc.kinds.cache.limits[1].scales_with = 'replicas'
  doc.kinds.cache.limits[2].shared_pool = 'p'
  doc.kinds.server.units_from = 'copys'
  doc.kinds.worker.canvas_kind = 'server'
  const lines = problemsOf(() => L.buildCapacity(doc))
  assert.ok(has(lines, 'kinds.cache.limits[0].scope', 'expected one of'))
  assert.ok(has(lines, 'kinds.cache.limits[1].scales_with', 'only a limit with scope unit'))
  assert.ok(has(lines, 'kinds.cache.limits[2].shared_pool', 'account or namespace'))
  assert.ok(has(lines, 'kinds.server.units_from', 'expected one of'))
  assert.ok(has(lines, 'kinds.worker.canvas_kind', 'already used by server'))
})

// Intent: a rate and a burst bucket have different units; adding them would compare a surge with a rate
test('buildCapacity refuses a pool budget that mixes a rate with a bucket', () => {
  // Why: summing "requests/s" with "requests" would compare a rate with a surge; the pool_budget field exists to prevent it
  const doc = YAML.parse(fs.readFileSync(path.join(__dirname, '..', 'judge2', 'hld', 'capacity.yaml'), 'utf8'))
  delete doc.kinds.api_gateway.limits.find((l) => l.name === 'burst_requests').pool_budget
  const lines = problemsOf(() => L.buildCapacity(doc))
  assert.ok(has(lines, 'pools.aws_api_gateway_account.rate', 'measured differently'))
})

// ---- ProblemSpec ---------------------------------------------------------------------------------------------------

// Intent: the peak rates, skew, caps and counts are the starting point of every number the judge shows
test('ProblemSpec of the URL shortener: endpoints with their peak rates, callers, skew, caps and counts', async () => {
  const spec = await realProblem()
  // Why: 4,000 a second x 0.99 and x 0.01 are the numbers every demand figure in the plan starts from
  assert.deepStrictEqual(spec.endpoints.map((e) => [e.key, e.peakRps, e.p99Ms, e.calledBy]), [
    ['GET /links/{code}', 3960, 100, ['customer']],
    ['POST /links', 40, 200, ['marketing']],
  ])
  assert.deepStrictEqual(spec.callers.map((c) => c.id), ['customer', 'marketing'])
  assert.deepStrictEqual(spec.keySkew, { topFraction: 0.01, topShare: 0.9 })
  assert.deepStrictEqual(spec.caps, { copies: 1000, replicas: 5, nodes: 16, shards: 24, parts: 30 })
  assert.strictEqual(spec.data.horizonDays, 1095)
  assert.strictEqual(spec.hld.testsVersion, 3)
  assert.deepStrictEqual(spec.hld.hidden.map((h) => [h.name, h.value]), [['cache_hit_ratio', 0.9], ['cache_hot_set_gb', 0.5], ['cdn_hit_ratio', 0.8]])
  const get = spec.hld.costs.find((c) => c.endpoint === 'GET /links/{code}')
  // a fixed count and a scaled one come out in one shape: value x (factor or 1 - factor)
  assert.deepStrictEqual(get.rows[0].count, { value: 1, factor: null, complement: false })
  assert.deepStrictEqual(get.rows[2].count, { value: 1, factor: 'cache_hit_ratio', complement: true })
})

// Intent: one step changing the spec in place would change what the next step sees; frozen makes that loud
test('ProblemSpec is frozen and the same input gives deep-equal output', () => {
  const a = tinySpec()
  const b = tinySpec()
  assert.deepStrictEqual(a, b)
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a.endpoints[0]) && Object.isFrozen(a.hld.costs[0].rows[0]))
  assert.throws(() => {
    'use strict'
    a.endpoints[0].peakRps = 1
  }, TypeError)
})

// Intent: an author fixing a file needs every mistake and its field at once, not one per run
test('ProblemSpec: problem.yaml mistakes are listed together and name their field', () => {
  const lines = problemsOf(() =>
    tinySpec((p) => {
      p.endpoints[0].called_by = ['nobody']
      p.endpoints[1].traffic_share = 0.5
      p.traffic.peak_rps = 0
      delete p.caps
    }),
  )
  assert.ok(has(lines, 'endpoints[0].called_by', '"nobody" is not one of the callers'))
  assert.ok(has(lines, 'traffic.peak_rps'))
  assert.ok(has(lines, 'caps'))
  // 0.9 + 0.5: the shares must add up to 1
  assert.ok(has(lines, 'endpoints', 'add up to 1.4'))
})

// Intent: a cost row for an endpoint that does not exist, or a number that is not defined, would be silently ignored by the engine
test('ProblemSpec: hld.yaml is checked against problem.yaml and against itself', () => {
  const lines = problemsOf(() =>
    tinySpec((p, h) => {
      h.costs['DELETE /ghost'] = [{ role: 'db', op: 'read', count: 1 }]
      delete h.costs['POST /items']
      h.costs['GET /items/{id}'].push({ role: 'cach', op: 'get', count: 1 })
      h.costs['GET /items/{id}'].push({ role: 'db', op: 'read', count: { factor: 'no_such_number' } })
      h.costs['GET /items/{id}'].push({ role: 'cdn', op: 'get', count: 1 })
      h.hidden.cache_hit_ratio.value = 1.5
    }),
  )
  assert.ok(has(lines, 'DELETE /ghost', 'is not an endpoint of problem.yaml'))
  assert.ok(has(lines, 'POST /items', 'is missing'))
  assert.ok(has(lines, '.role', 'expected one of'))
  assert.ok(has(lines, 'count.factor', '"no_such_number" is not in hidden'))
  assert.ok(has(lines, 'hidden.cdn_hit_ratio', 'is required'))
  assert.ok(has(lines, 'hidden.cache_hit_ratio.value', 'from 0 to 1'))
})

// Intent: the author must know which of the two files to open
test('ProblemSpec: an error in problem.yaml is reported as invalid_problem, one in hld.yaml as invalid_hld', () => {
  // Why: the author must know which file to open
  assert.throws(() => tinySpec((p) => delete p.slug), (e) => e.code === 'invalid_problem')
  assert.throws(() => tinySpec((p, h) => delete h.tests_version), (e) => e.code === 'invalid_hld')
})

// ---- the store ------------------------------------------------------------------------------------------------------

// Intent: the loader must work with any store (the browser's is not a folder), and a missing file must name its path
test('loadProblemSpec reads through the passed-in store, and a missing file is a clear error', async () => {
  // Why a fake store: the loader must not care where files live (the browser's store is not a folder)
  const seen = []
  const fake = {
    async readText(p) {
      seen.push(p)
      return p.endsWith('problem.yaml') ? YAML.stringify(tinyProblem()) : p.endsWith('hld.yaml') ? YAML.stringify(tinyHld()) : null
    },
  }
  const spec = await L.loadProblemSpec(fake, 'tiny')
  assert.deepStrictEqual(seen.sort(), ['tiny/hld/hld.yaml', 'tiny/problem.yaml'])
  assert.strictEqual(spec.endpoints.length, 2)
  await assert.rejects(L.loadProblemSpec(store, 'no-such-problem'), (e) => e.code === 'missing_file' && /no-such-problem\/problem\.yaml/.test(e.message))
})

// Intent: a duplicate key silently drops the first value in plain YAML; it must fail and name the file
test('a YAML syntax error and a duplicate key are reported with the file name', async () => {
  const bad = { readText: async () => 'a: 1\na: 2\n' }
  await assert.rejects(L.loadDesignGraph(bad, 'x/d.yaml', capacity), (e) => e.code === 'invalid_yaml' && e.problems[0].where === 'x/d.yaml')
})

// Intent: the store is handed slug strings that may one day come from a request; `..` must not leave the folder
test('the Node store cannot read outside its folder', async () => {
  assert.strictEqual(await store.readText('../../package.json'), null)
  assert.strictEqual(await store.readText('url-shortener/no-such-file.yaml'), null)
})

// ---- DesignGraph ---------------------------------------------------------------------------------------------------

// Intent: units, zones and routing kinds are what capacity, faults and route read; a wrong one changes every verdict
test('DesignGraph of a correct URL shortener design: parts with units, zones and placement', async () => {
  const d = await realDesign('correct/kv-cache-three-zones')
  const by = (id) => d.parts.find((p) => p.id === id)
  assert.deepStrictEqual(d.parts.map((p) => p.id), ['phone', 'marketing', 'lb', 'api_a', 'api_b', 'api_c', 'cache', 'store'])
  // Why units: 3 balancer nodes, 22 copies, 3 cache nodes, and a key-value table's 4 shards are the counts capacity multiplies by
  assert.deepStrictEqual(['lb', 'api_a', 'cache', 'store'].map((id) => by(id).units), [3, 22, 3, 4])
  assert.deepStrictEqual([by('phone').placement, by('lb').placement, by('api_a').placement], ['outside', 'regional', 'zone'])
  assert.deepStrictEqual([by('api_b').zone, by('lb').zone, by('phone').zone], ['zone-b', null, null])
  assert.deepStrictEqual([by('lb').route, by('api_a').route, by('cache').route, by('phone').route], ['front', 'code', 'callee', 'source'])
  assert.deepStrictEqual([by('store').capKind, by('store').role, by('cache').role], ['key_value_store', 'db', 'cache'])
  assert.deepStrictEqual(by('api_a').serves, ['GET /links/{code}', 'POST /links'])
  assert.strictEqual(d.arrows.length, 11)
  assert.deepStrictEqual(d.warnings, [])
  assert.ok(Object.isFrozen(d) && Object.isFrozen(d.parts[0].sizes))
})

// Intent: a read replica and a CDN copy are units that carry load; counting them wrong mis-sizes the part
test('DesignGraph: a SQL primary and its replicas are units, a CDN and a balancer count their own sizes', async () => {
  const b = await realDesign('correct/cdn-sql-cache')
  assert.strictEqual(b.parts.find((p) => p.id === 'store').units, 3) // a primary and 2 read replicas
  assert.strictEqual(b.parts.find((p) => p.id === 'cdn').units, 2)
  const c = await realDesign('correct/sql-replicas-two-zones')
  assert.strictEqual(c.parts.find((p) => p.id === 'store').units, 12) // 2 shards, each a primary and 5 read replicas
})

// Intent: a wrong drawing is wrong for the tests to find, so the loader must accept it (the caps check has to see 80 copies)
test('every calibration drawing of the URL shortener loads, the wrong ones too', async () => {
  // Why: a wrong drawing is wrong for the tests to find, never because the loader refused it (the caps check must SEE 80 copies)
  const dir = path.join(__dirname, '..', '..', 'content', 'problems2', 'url-shortener', 'hld', 'designs')
  let count = 0
  for (const kind of ['correct', 'wrong']) {
    for (const f of fs.readdirSync(path.join(dir, kind))) {
      await realDesign(`${kind}/${f.replace(/\.yaml$/, '')}`)
      count++
    }
  }
  assert.strictEqual(count, 15)
})

// Intent: the reader's drawing is untrusted input; every problem must be reported with its place, in one error
test('DesignGraph: every mistake in a drawing is listed at once, each with its place', () => {
  const lines = problemsOf(() =>
    L.buildDesignGraph(
      {
        parts: [
          { id: 'a', kind: 'client' },
          { id: 'a', kind: 'server', copies: 3 },
          { id: 'b', kind: 'cache', sizes: { nodes: 0, copies: 'x', bogus: 1 }, serves: ['GET /x'] },
          { id: 'c', kind: 'aws.nothing' },
          { id: 'd', kind: 'server', caller: 'user', zone: 'Zone A' },
          { id: 'e kind', kind: 'server' },
        ],
        arrows: [{ from: 'a', to: 'zzz' }, { from: 'b', to: 'b' }, { from: 'b', color: 'red' }],
      },
      capacity,
    ),
  )
  assert.ok(has(lines, 'parts[0]', 'caller', 'must name the problem caller'))
  assert.ok(has(lines, 'parts[1].id', 'used by two parts'))
  assert.ok(has(lines, 'parts[1].copies', 'is not a known field'))
  assert.ok(has(lines, 'sizes.nodes', 'from 1 to'))
  assert.ok(has(lines, 'sizes.copies', 'whole number'))
  assert.ok(has(lines, 'sizes.bogus', 'is not a size'))
  assert.ok(has(lines, 'b).serves', 'only a server or function has a Serves list, not cache'))
  assert.ok(has(lines, 'aws.nothing', 'is not a component the judge knows'))
  assert.ok(has(lines, 'd).caller', 'only a client has a caller'))
  assert.ok(has(lines, 'd).zone', 'expected a zone name'))
  assert.ok(has(lines, 'parts[5].id', 'expected letters'))
  assert.ok(has(lines, 'arrows[0].to', '"zzz" is not a part'))
  assert.ok(has(lines, 'arrows[1]', 'arrow to itself'))
  assert.ok(has(lines, 'arrows[2].color', 'is not a known field'))
  assert.ok(has(lines, 'arrows[2].to', 'is not a part'))
})

// Intent: a broken upload must give a clear error, never a TypeError
test('DesignGraph: malformed top levels are errors, not crashes', () => {
  assert.ok(has(problemsOf(() => L.buildDesignGraph(null, capacity)), 'expected an object'))
  assert.ok(has(problemsOf(() => L.buildDesignGraph({ parts: [], arrows: [] }, capacity)), 'parts', 'non-empty'))
  assert.ok(has(problemsOf(() => L.buildDesignGraph({ parts: [{ id: 'a', kind: 'server' }] }, capacity)), 'arrows', 'expected a list'))
})

// Intent: things the judge ignores must be said (a size with no effect, a kind with no numbers), but must not stop a run
test('DesignGraph: warnings for what the judge ignores, never errors', () => {
  const d = design(
    [
      client('u', 'user'),
      { id: 'lb', kind: 'load-balancer', name: 'lb', sizes: { copies: 4 } },
      server('s', 2, ['GET /items/{id}', 'GET /gone']),
      { id: 'mon', kind: 'blockchain' },
    ],
    [{ from: 'u', to: 'lb' }, { from: 'u', to: 'lb' }, { from: 'lb', to: 's' }],
    { endpointKeys: ['GET /items/{id}'] },
  )
  assert.deepStrictEqual(d.warnings.map((w) => `${w.code}:${w.part ?? ''}`).sort(), ['arrow_repeated:', 'no_capacity:mon', 'size_unused:lb', 'unknown_endpoint:s'])
  // the repeated arrow counts once; a kind without capacity numbers loads as a part that carries no load
  assert.strictEqual(d.arrows.length, 2)
  assert.deepStrictEqual([d.parts[3].capKind, d.parts[3].role, d.parts[1].units], [null, null, 1])
})

// Intent: the canvas offers aws.rds; the judge must use the sql-database numbers it stands for, and refuse an id it cannot place
test('DesignGraph: a vendor component resolves through the blocks map, and is refused without one', () => {
  const doc = { parts: [client('u', 'user'), { id: 'db', kind: 'aws.rds', sizes: { replicas: 1 } }], arrows: [] }
  // Why: components.json says aws.rds is a sql-database block; the judge needs the block's numbers, not a vendor row
  const blocks = L.blocksFromComponents({ components: [{ id: 'aws.rds', block: 'sql-database' }, { id: 'client', block: null }] })
  const d = L.buildDesignGraph(doc, capacity, { blocks })
  assert.deepStrictEqual([d.parts[1].capKind, d.parts[1].units], ['sql_database', 2])
  assert.ok(has(problemsOf(() => L.buildDesignGraph(doc, capacity)), 'aws.rds', 'is not a component the judge knows'))
})

// Intent: the drawing hash and the same-result rule need equal drawings to be equal objects
test('DesignGraph: the same drawing twice gives deep-equal graphs, whatever order the size keys were written in', () => {
  const a = design([client('u', 'user'), { id: 'k', kind: 'key-value-store', name: 'k', sizes: { shards: 2, copies: 1 } }], [])
  const b = design([client('u', 'user'), { id: 'k', kind: 'key-value-store', name: 'k', sizes: { copies: 1, shards: 2 } }], [])
  assert.deepStrictEqual(a, b)
  assert.deepStrictEqual(Object.keys(a.parts[1].sizes), ['copies', 'shards'])
})

// ---- the rules of the module itself --------------------------------------------------------------------------------

// Intent: 22 section 8 and the H3 hard rules: the code runs in the browser, so no files, clock or randomness, and no other judge's code
test('no HLD judge module reads files, the clock or randomness, or imports another judge', () => {
  // Why: 22 section 8 and the hard rules of H3: the same code runs in the browser; only nodeStore.js may use fs; the HLD judge
  // never imports the old judge or the LLD judge (D14)
  const root = path.join(__dirname, '..', 'judge2', 'hld')
  const files = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(dir, e.name))
      else if (e.name.endsWith('.js')) files.push(path.join(dir, e.name))
    }
  }
  walk(root)
  assert.ok(files.length >= 8)
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8').replace(/\/\/[^\n]*/g, '')
    const rel = path.relative(root, f)
    assert.ok(!/Date\.now|new Date|Math\.random|performance\.now/.test(text), `${rel} reads the clock or randomness`)
    assert.ok(!/require\(['"][./]*\/?judge\//.test(text) && !/judge2\/lld|\.\.\/lld/.test(text), `${rel} imports another judge`)
    if (rel !== path.join('load', 'nodeStore.js')) assert.ok(!/require\(['"](fs|path|os)['"]\)/.test(text), `${rel} uses a Node module`)
  }
})

// Intent: a size or an alternative the engine cannot use must stop the load, not be skipped without a word (21 rows 73 and 74)
test('ProblemSpec: a bad `bytes` or `or` on a cost row is refused, and a good one is kept', () => {
  const lines = problemsOf(() =>
    tinySpec((p, h) => {
      h.costs['GET /items/{id}'][0].or = ['db']
      h.costs['GET /items/{id}'][1].or = ['object_store']
      h.costs['GET /items/{id}'][2].bytes = 0
      h.costs['GET /items/{id}'][2].or = ['db', 'cache', 'object_store', 'object_store', 'disk']
      h.costs['POST /items'][1].bytes = 1.5
      h.costs['POST /items'][1].or = []
    }),
  )
  assert.ok(has(lines, '[0].or', 'a server row takes no alternative'))
  assert.ok(has(lines, '[1].or', 'a cache row takes no alternative'))
  assert.ok(has(lines, '[2].bytes', 'whole number from 1'))
  for (const i of [0, 1, 3, 4]) assert.ok(has(lines, `[2].or[${i}]`, 'expected another role than db'), `or[${i}]`)
  assert.ok(!lines.some((l) => l.includes('[2].or[2]')), lines.join('\n'))
  assert.ok(has(lines, 'POST /items', '[1].bytes'))
  assert.ok(has(lines, '[1].or', 'non-empty list'))
  const rows = tinySpec((p, h) => Object.assign(h.costs['POST /items'][1], { bytes: 500, or: ['object_store'] })).hld.costs.find((c) => c.endpoint === 'POST /items').rows
  assert.deepStrictEqual(rows.map((r) => [r.bytes, r.or]), [[null, []], [500, ['object_store']]])
})
