// tests: the HLD judge's price estimate (judge2/hld/prices/aws.yaml, judge2/hld/price/, HldResult.baseCost, GET /v1/hld/prices).
// Why: the meter above the canvas and the judge must show the same "about $ / month", and every number in the table must be one a
// person read from a public page, with its source and date. Each expected figure is worked out by hand in the test.
const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')
const { judgeHld } = require('../judge2/hld')
const { runHld } = require('../judge2/hld/browser')
const { buildCapacity, parseYaml, loadProblemSpec, HldLoadError } = require('../judge2/hld/load')
const { computePaths } = require('../judge2/hld/route')
const { computeCosts } = require('../judge2/hld/costs')
const { buildPriceTable, priceDesign, requiredPriceKinds } = require('../judge2/hld/price')
const { bandResult } = require('../judge2/hld/submit/band')
const { createNodeStore } = require('../judge2/hld/load/nodeStore')
const { loadHldPrices } = require('../services/hldPriceStore')
const { store, tinySpec, client, server, part, arrows, design, capacity, realDesign, realProblem, memoryStore } = require('./judge2-hld-kit')
const { serveApp } = require('./helpers')

const PRICES = path.join(__dirname, '..', 'judge2', 'hld', 'prices', 'aws.yaml')
const rawText = fs.readFileSync(PRICES, 'utf8')
// Why a fresh parse per call: tests edit their copy of the table, so each needs its own object, not a shared one
const raw = () => YAML.parse(rawText)
const REQUIRED = requiredPriceKinds(capacity)
const real = buildPriceTable(raw(), REQUIRED)

const ROOT = path.join(__dirname, '..', '..', 'content', 'problems2', 'url-shortener')
const CORRECT = fs.readdirSync(path.join(ROOT, 'hld', 'designs', 'correct')).map((f) => f.replace(/\.yaml$/, ''))

// a one-problem failure message of the loader, so a test names the problem and not just "it threw"
const problemsOf = (fn) => {
  try {
    fn()
  } catch (e) {
    assert.ok(e instanceof HldLoadError, String(e))
    assert.equal(e.code, 'invalid_prices')
    return e.problems.map((p) => `${p.where}: ${p.message}`).join('\n')
  }
  assert.fail('expected the table to be refused')
}
// Why: most loader tests change one row of the real table, so this builds that table with one row patched
const withKind = (kind, patch) => {
  const d = raw()
  d.kinds[kind] = { ...d.kinds[kind], ...patch }
  return d
}

// ---- the table itself ----

// Intent: the plan's promise (22 section 10, H9b): a table-level date, a label, one region, and every row with its source URL and date
test('the real table has a date, the estimate label, one region and a source and date on every row', () => {
  assert.equal(real.cloud, 'aws')
  assert.equal(real.region, 'us-east-1')
  assert.equal(real.label, 'estimate')
  assert.match(real.readOn, /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(real.hoursPerMonth, 730)
  for (const row of Object.values(real.kinds)) {
    assert.match(row.source, /^https:\/\/aws\.amazon\.com\//, `${row.id} source`)
    assert.match(row.readOn, /^\d{4}-\d{2}-\d{2}$/, `${row.id} date`)
    assert.ok(row.note.length > 0, `${row.id} note`)
  }
})

// Intent: every kind the judge knows has a row, and a price may be null only with a note that says it was not read
test('every kind the judge knows has a row, and a null price comes with a note saying it was not read', () => {
  const kinds = [...Object.keys(capacity.kinds), 'client', 'external_service']
  assert.deepEqual(REQUIRED, kinds)
  for (const k of kinds) assert.ok(real.kinds[k], `a row for ${k}`)
  // the canvas kind of each capacity row is the one capacity.yaml has, so the two files cannot drift
  for (const [k, c] of Object.entries(capacity.kinds)) assert.equal(real.kinds[k].canvasKind, c.canvasKind, k)
  for (const row of Object.values(real.kinds)) {
    for (const l of row.lines) {
      if (l.bill !== 'not_counted' && l.usd === null) assert.match(row.note, /NOT READ/, `${row.id}.${l.id} is null, so its note must say NOT READ`)
      if (l.bill === 'not_counted') assert.ok(l.why, `${row.id}.${l.id} says why it is not counted`)
    }
  }
})

// Intent: a stale or mistyped table must stop the judge at load, naming each problem
test('the loader refuses a missing kind, a missing source or date, a bad bill, a typo and a price that is not a number', () => {
  const d = raw()
  delete d.kinds.cache
  assert.match(problemsOf(() => buildPriceTable(d, REQUIRED)), /kinds\.cache: is missing/)
  assert.match(problemsOf(() => buildPriceTable(withKind('queue', { source: undefined }), REQUIRED)), /kinds\.queue\.source/)
  assert.match(problemsOf(() => buildPriceTable(withKind('queue', { source: 'https://example.com/sqs' }), REQUIRED)), /kinds\.queue\.source/)
  assert.match(problemsOf(() => buildPriceTable(withKind('queue', { read_on: undefined }), REQUIRED)), /kinds\.queue\.read_on/)
  assert.match(problemsOf(() => buildPriceTable(withKind('queue', { read_on: '21 Dec 2026' }), REQUIRED)), /kinds\.queue\.read_on/)
  assert.match(problemsOf(() => buildPriceTable(withKind('queue', { note: undefined }), REQUIRED)), /kinds\.queue\.note/)
  assert.match(problemsOf(() => buildPriceTable(withKind('queue', { lines: [{ id: 'r', bill: 'per_moon', unit: 'x', usd: 1 }] }), REQUIRED)), /bill: expected one of/)
  assert.match(problemsOf(() => buildPriceTable(withKind('queue', { lines: [{ id: 'r', bill: 'ops', per_ops: 1000000, unit: 'x', usd: '0.40' }] }), REQUIRED)), /usd: expected a number/)
  assert.match(problemsOf(() => buildPriceTable(withKind('queue', { lines: [{ id: 'r', bill: 'ops', unit: 'x', usd: 1 }] }), REQUIRED)), /per_ops/)
  assert.match(problemsOf(() => buildPriceTable(withKind('queue', { lines: [{ id: 'r', bill: 'not_counted', unit: 'x', usd: 1 }] }), REQUIRED)), /why/)
  assert.match(problemsOf(() => buildPriceTable(withKind('queue', { prise: 1 }), REQUIRED)), /kinds\.queue\.prise: is not a known field/)
  assert.match(problemsOf(() => buildPriceTable({ ...raw(), read_on: undefined }, REQUIRED)), /read_on/)
  assert.match(problemsOf(() => buildPriceTable({ ...raw(), label: 'quote' }, REQUIRED)), /label/)
})

// Intent: the table is the HLD judge's own: it neither reads nor mentions the LLD judge's files or the web app's old price list
test('the price code and table share nothing with the LLD judge or the old frontend price list', () => {
  const files = ['price/table.js', 'price/cost.js', 'price/index.js'].map((f) => path.join(__dirname, '..', 'judge2', 'hld', f))
  for (const f of files) {
    const code = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    assert.ok(!/judge2\/lld|prices\.json|\.\.\/\.\.\/lld/.test(code), `${f} must not import the LLD judge or prices.json`)
  }
})

// ---- the function ----

// A small table whose every number is round, for the hand-worked totals below. Every kind is a real row id so the drawing's kinds match.
const handTable = () =>
  buildPriceTable({
    version: 1,
    cloud: 'aws',
    region: 'us-east-1',
    region_name: 'US East',
    basis: 'test',
    currency: 'USD',
    label: 'estimate',
    read_on: '2026-12-21',
    hours_per_month: 730,
    average_share_of_peak: 0.5,
    kinds: {
      client: { canvas_kind: 'client', service: null, source: 'https://aws.amazon.com/pricing/', read_on: '2026-12-21', note: 'free', free: true, lines: [] },
      load_balancer: { canvas_kind: 'load-balancer', service: 'lb', source: 'https://aws.amazon.com/a/', read_on: '2026-12-21', note: 'n', lines: [{ id: 'hours', bill: 'part_hour', unit: 'hour', usd: 0.02 }, { id: 'lcu', bill: 'not_counted', unit: 'lcu', usd: 0.01, why: 'unknown' }] },
      server: { canvas_kind: 'server', service: 'srv', source: 'https://aws.amazon.com/a/', read_on: '2026-12-21', note: 'n', lines: [{ id: 'hours', bill: 'unit_hour', unit: 'hour', usd: 0.1 }, { id: 'requests', bill: 'ops', per_ops: 1000000, unit: 'million', usd: 1 }] },
      cache: { canvas_kind: 'cache', service: 'c', source: 'https://aws.amazon.com/a/', read_on: '2026-12-21', note: 'n', lines: [{ id: 'hours', bill: 'unit_hour', unit: 'hour', usd: 0.2 }] },
      sql_database: {
        canvas_kind: 'sql-database', service: 'db', source: 'https://aws.amazon.com/a/', read_on: '2026-12-21', note: 'n',
        lines: [
          { id: 'hours', bill: 'unit_hour', unit: 'hour', usd: 1 },
          { id: 'reads', bill: 'ops', ops: ['read'], per_ops: 1000000, unit: 'million', usd: 2 },
          { id: 'writes', bill: 'ops', ops: ['write'], per_ops: 1000000, unit: 'million', usd: 4 },
          { id: 'disk', bill: 'gb_month', copies: 'units', unit: 'GB-month', usd: 0.1 },
        ],
      },
      key_value_store: { canvas_kind: 'key-value-store', service: 'kv', source: 'https://aws.amazon.com/a/', read_on: '2026-12-21', note: 'n', lines: [{ id: 'disk', bill: 'gb_month', copies: 'once', unit: 'GB-month', usd: 0.25 }] },
      queue: { canvas_kind: 'queue', service: 'q', source: 'https://aws.amazon.com/a/', read_on: '2026-12-21', note: 'NOT READ', lines: [{ id: 'requests', bill: 'ops', per_ops: 1000000, unit: 'million', usd: null }] },
      external_service: { canvas_kind: 'external-service', service: null, source: 'https://aws.amazon.com/pricing/', read_on: '2026-12-21', note: 'not ours', lines: [] },
    },
  })

// Why: the hand-checked example drawing (client, servers, cache, database) that the worked totals below are computed from
function walkthrough(extra = []) {
  return design(
    [
      client('u', 'user'),
      client('a', 'admin'),
      part('lb', 'load-balancer', { nodes: 2 }),
      server('srv', 3),
      part('cache', 'cache', { nodes: 1 }),
      part('db', 'sql-database', { replicas: 1 }),
      ...extra,
    ],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'srv'], ['srv', 'cache'], ['srv', 'db']),
  )
}
// Why: the meter's own path to a price (route, count, price) with a small hand table, so a test checks arithmetic, not AWS figures
const priceOf = (spec, d, table = handTable()) => {
  const paths = computePaths(spec, d)
  return priceDesign({ design: d, costs: computeCosts(spec, d, paths), spec }, table)
}
// Why: tests look up a part's price by its id; the result keeps parts as a list in drawing order
const byId = (r) => Object.fromEntries(r.parts.map((p) => [p.id, p]))
// Why: the result rounds each part to cents, so a worked figure is rounded the same way before comparing
const cents = (x) => Math.round(x * 100) / 100

// Intent: units from the drawing x 730 hours, operations from the problem's traffic, data from the problem; each worked out by hand.
// Tiny problem: 1,000 requests a second (900 reads, 100 writes), cache hit ratio 0.8, 10 records of 2^30 bytes (10 GB), a month's
// traffic at 0.5 of the peak, so a rate of r a second is r x 0.5 x 730 x 3600 = r x 1,314,000 operations.
test('a drawing is priced by units x 730 hours, traffic x share of peak, and the data size, as worked out by hand', () => {
  const spec = tinySpec((p) => {
    p.data.entities = [{ name: 'item', record_bytes: 2 ** 30, initial_records: 10, growth_per_day: 5 }]
  })
  const r = priceOf(spec, walkthrough())
  const p = byId(r)
  // load balancer: one balancer for 730 hours at $0.02 whatever its 2 nodes; its LCU charge is listed, not counted
  assert.equal(p.lb.usd, cents(0.02 * 730))
  assert.equal(p.lb.status, 'partial')
  assert.equal(p.lb.lines.find((l) => l.id === 'lcu').status, 'not_counted')
  // server: 3 copies x 730 h x $0.10 = 219; handles 1,000 a second = 1,314,000,000 a month = 1,314 million x $1
  assert.equal(p.srv.usd, cents(3 * 730 * 0.1 + 1314))
  assert.equal(p.srv.status, 'priced')
  // cache: 1 node x 730 x $0.20
  assert.equal(p.cache.usd, cents(730 * 0.2))
  // database: primary + 1 replica = 2 units x 730 x $1 = 1,460; reads 900 x 0.2 miss = 180 a second = 236.52 million x $2 = 473.04;
  // writes 100 a second = 131.4 million x $4 = 525.60; 10 GB on each of 2 instances x $0.10 = 2.00
  assert.equal(p.db.units, 2)
  assert.equal(p.db.usd, cents(1460 + 473.04 + 525.6 + 2))
  // callers are not the reader's bill
  assert.deepEqual([p.u.usd, p.u.status], [0, 'free'])
  assert.equal(r.total, cents(p.lb.usd + p.srv.usd + p.cache.usd + p.db.usd))
  assert.equal(r.complete, false, 'the load balancer has an uncounted charge')
  assert.deepEqual([r.cloud, r.region, r.readOn, r.label, r.currency], ['aws', 'us-east-1', '2026-12-21', 'estimate', 'USD'])
})

// Intent: AWS bills a key-value table in request units, so a big item costs several; Firestore (Google Cloud) bills each document
// once whatever its size, so the same drawing there counts calls (21 section 13, row 73)
test('a sized item is priced per request unit where the cloud bills that way, and per call where it does not', async () => {
  const spec = tinySpec((p, h) => {
    h.costs['GET /items/{id}'][2].bytes = 10240
    h.costs['POST /items'][1].bytes = 10240
  })
  const d = design(
    [client('u', 'user'), client('a', 'admin'), server('srv', 3), part('cache', 'cache', { nodes: 1 }), part('db', 'key-value-store', {})],
    arrows(['u', 'srv'], ['a', 'srv'], ['srv', 'cache'], ['srv', 'db']),
  )
  // the real table of one cloud, read the way the judge's store reads it; the quantity is in the line's priced unit
  const quantities = async (cloud) => {
    const t = buildPriceTable(parseYaml(await store.readJudgeText(`prices/${cloud}.yaml`), cloud), REQUIRED)
    const costs = computeCosts(spec, d, computePaths(spec, d))
    const db = priceDesign({ design: d, costs, spec }, t).parts.find((x) => x.id === 'db')
    const perMonth = t.averageShareOfPeak * t.hoursPerMonth * 3600
    return ['reads', 'writes'].map((id) => {
      const line = t.kinds.key_value_store.lines.find((l) => l.id === id)
      return Math.round((db.lines.find((l) => l.id === id).quantity * line.perOps) / perMonth)
    })
  }
  // 180 read calls of 3 units and 100 write calls of 10 units a second at the peak
  assert.deepEqual(await quantities('aws'), [540, 1000])
  assert.deepEqual(await quantities('azure'), [540, 1000])
  assert.deepEqual(await quantities('gcp'), [180, 100])
  const bad = (line) => problemsOf(() => buildPriceTable(withKind('queue', { lines: [{ id: 'r', unit: 'x', usd: 1, ...line }] }), REQUIRED))
  assert.match(bad({ bill: 'ops', per_ops: 1, request_units: 'yes' }), /request_units: expected true/)
  assert.match(bad({ bill: 'part_month', request_units: true }), /only an ops line has request_units/)
})

// Intent: a gb_month line with copies "once" is billed once however many units, and is the one thing a bigger drawing does not multiply
test('data on a table that is billed once does not grow with the number of units', () => {
  const spec = tinySpec((p) => {
    p.data.entities = [{ name: 'item', record_bytes: 2 ** 30, initial_records: 10, growth_per_day: 5 }]
  })
  const d = (shards) => design([client('u', 'user'), client('a', 'admin'), server('srv', 1), part('kv', 'key-value-store', { shards })], arrows(['u', 'srv'], ['a', 'srv'], ['srv', 'kv']))
  const one = byId(priceOf(spec, d(1))).kv
  const four = byId(priceOf(spec, d(4))).kv
  assert.equal(one.usd, 2.5)
  assert.equal(four.usd, 2.5)
})

// Intent: a part that cannot be priced is listed as unpriced and not counted as free; the total then says it is not complete
test('a part with no price, an external service and a kind with no row are unpriced, never free', () => {
  const spec = tinySpec()
  const d = walkthrough([part('q', 'queue', {}), { id: 'pay', kind: 'external-service', name: 'pay', zone: null, sizes: {} }, part('g', 'graph-database', {})])
  const r = priceOf(spec, d)
  const p = byId(r)
  assert.deepEqual([p.q.usd, p.q.status, p.q.lines[0].status], [null, 'unpriced', 'not_read'])
  assert.deepEqual([p.pay.usd, p.pay.status, p.pay.priceKind], [null, 'unpriced', 'external_service'])
  assert.deepEqual([p.g.usd, p.g.status, p.g.priceKind], [null, 'unpriced', null])
  assert.equal(r.complete, false)
  // the unpriced parts add nothing, so the total is the walk-through's
  assert.equal(r.total, priceOf(spec, walkthrough()).total)
})

// Intent: same input, same answer, and nothing in the result can be changed by a caller to change the next one
test('pricing is pure: the same drawing twice gives equal results and the table is frozen', () => {
  const spec = tinySpec()
  const t = handTable()
  assert.deepEqual(priceOf(spec, walkthrough(), t), priceOf(spec, walkthrough(), t))
  assert.ok(Object.isFrozen(t) && Object.isFrozen(t.kinds.server.lines[0]))
})

// ---- the judge's result ----

// the meter's own route to the number: load the problem and the drawing, route, count, price (no verdict, no tests)
async function meterTotal(name) {
  const spec = await realProblem()
  const d = await realDesign(`correct/${name}`)
  return priceDesign({ design: d, costs: computeCosts(spec, d, computePaths(spec, d)), spec }, real)
}
// Why: the server's own path (judgeHld on a calibration drawing) to compare with the meter's path above
const judge = (name, s = createNodeStore()) => {
  const text = fs.readFileSync(path.join(ROOT, 'hld', 'designs', 'correct', `${name}.yaml`), 'utf8')
  return judgeHld({ problem: 'url-shortener', design: parseYaml(text, name), store: s, mode: 'run' })
}

// Intent: the plan's check for H9b: the meter's total equals the judge's base cost for the same drawing
for (const name of CORRECT) {
  test(`the meter's total equals the judge's base cost for the URL shortener drawing ${name}`, async () => {
    const result = await judge(name)
    assert.equal(result.verdict, 'design_accepted')
    const meter = await meterTotal(name)
    assert.equal(typeof result.baseCost.total, 'number')
    assert.ok(result.baseCost.total > 0)
    assert.equal(result.baseCost.total, meter.total)
    assert.deepEqual(result.baseCost, meter)
    // the web meter prices with GET /v1/hld/prices, which serves the table as JSON: the JSON copy must give the same number,
    // so nothing in the table (a Map, a frozen object, a number format) is lost on the way to the browser
    const served = JSON.parse(JSON.stringify(real))
    const spec = await realProblem()
    const d = await realDesign(`correct/${name}`)
    assert.deepEqual(priceDesign({ design: d, costs: computeCosts(spec, d, computePaths(spec, d)), spec }, served), result.baseCost)
    // the browser's Run gives the same number as the server's
    const inputs = {
      problemYaml: fs.readFileSync(path.join(ROOT, 'problem.yaml'), 'utf8'),
      hldYaml: fs.readFileSync(path.join(ROOT, 'hld', 'hld.yaml'), 'utf8'),
      visibleTestsYaml: fs.readFileSync(path.join(ROOT, 'hld', 'tests.visible.yaml'), 'utf8'),
      design: fs.readFileSync(path.join(ROOT, 'hld', 'designs', 'correct', `${name}.yaml`), 'utf8'),
    }
    assert.equal((await runHld(inputs)).baseCost.total, meter.total)
  })
}

// Intent: the cost is information only: a different table changes baseCost and nothing else, so no test, stage or verdict reads it
test('changing the prices changes baseCost only, never a test, a stage or the verdict', async () => {
  const a = await judge('cdn-sql-cache')
  const d = raw()
  d.kinds.cdn.lines[0].usd = 1000
  const files = { 'url-shortener/problem.yaml': fs.readFileSync(path.join(ROOT, 'problem.yaml'), 'utf8'), 'url-shortener/hld/hld.yaml': fs.readFileSync(path.join(ROOT, 'hld', 'hld.yaml'), 'utf8'), 'url-shortener/hld/tests.visible.yaml': fs.readFileSync(path.join(ROOT, 'hld', 'tests.visible.yaml'), 'utf8') }
  const other = { ...memoryStore(files), readJudgeText: (n) => (n === 'prices/aws.yaml' ? Promise.resolve(YAML.stringify(d)) : store.readJudgeText(n)) }
  const b = await judge('cdn-sql-cache', other)
  assert.notEqual(a.baseCost.total, b.baseCost.total)
  assert.deepEqual({ ...a, baseCost: null }, { ...b, baseCost: null })
})

// Intent: the exact figure stays out of the Submit view until someone puts it there on purpose (its request counts follow hidden numbers)
test('the Submit view of a result has no baseCost', async () => {
  const result = await judge('cdn-sql-cache')
  assert.ok(result.baseCost)
  assert.ok(!('baseCost' in bandResult(result)))
})

// Intent: a drawing that cannot be read has no price
test('a drawing that cannot be read has a null baseCost', async () => {
  const r = await judgeHld({ problem: 'url-shortener', design: { parts: 'no', arrows: [] }, store: createNodeStore(), mode: 'run' })
  assert.equal(r.baseCost, null)
})

// Intent: the judge refuses to run on a table that is missing a kind it knows
test('a judge whose price table lacks a kind fails to load, naming it', async () => {
  const d = raw()
  delete d.kinds.search
  const s = { ...createNodeStore(), readJudgeText: (n) => (n === 'prices/aws.yaml' ? Promise.resolve(YAML.stringify(d)) : store.readJudgeText(n)) }
  await assert.rejects(judge('cdn-sql-cache', s), /kinds\.search: is missing/)
})

// ---- the read route ----

const servers = []
after(() => servers.forEach((s) => s.close()))

// Intent: the meter loads this before sign-in, and it is cached like the other public content
test('GET /v1/hld/prices serves the table, public, with an ETag, 304 and a public cache header', async () => {
  const hldPrices = await loadHldPrices()
  const url = await serveApp(servers, { hldPrices })
  const res = await fetch(`${url}/v1/hld/prices`)
  assert.equal(res.status, 200)
  assert.match(res.headers.get('cache-control'), /^public, max-age=300/)
  const etag = res.headers.get('etag')
  assert.ok(etag)
  const body = await res.json()
  assert.deepEqual(body, JSON.parse(JSON.stringify(real)))
  assert.equal(body.label, 'estimate')
  assert.equal(body.readOn, real.readOn)
  const again = await fetch(`${url}/v1/hld/prices`, { headers: { 'If-None-Match': etag } })
  assert.equal(again.status, 304)
  const other = await fetch(`${url}/v1/hld/prices`, { headers: { 'If-None-Match': '"nope"' } })
  assert.equal(other.status, 200)
})

// Intent: an app built without the table has no such route, and answers the JSON 404 like any other unknown path
test('an app without the price table answers 404 for the route', async () => {
  const url = await serveApp(servers)
  const res = await fetch(`${url}/v1/hld/prices`)
  assert.equal(res.status, 404)
})

// Intent: a bad table stops the start naming every problem, like the content files
test('the price store fails fast on a bad table', async () => {
  const d = raw()
  delete d.kinds.cache
  d.kinds.queue.source = 'http://example.com'
  const s = { readJudgeText: (n) => (n === 'prices/aws.yaml' ? Promise.resolve(YAML.stringify(d)) : store.readJudgeText(n)) }
  await assert.rejects(loadHldPrices(s), (e) => /HLD price load failed/.test(e.message) && /kinds\.cache: is missing/.test(e.message) && /kinds\.queue\.source/.test(e.message))
})

// Intent: the Azure table (H9b, second cloud) keeps the same promises as AWS: East US, the estimate label, every kind the judge knows,
// and a source on Azure's own pricing pages with a date on every row
test('the Azure table loads with every kind, East US, and an azure.microsoft.com source and date on every row', async () => {
  const { clouds } = await loadHldPrices()
  const az = clouds.azure.table
  assert.equal(az.cloud, 'azure')
  assert.equal(az.region, 'eastus')
  assert.equal(az.label, 'estimate')
  assert.equal(az.hoursPerMonth, 730)
  assert.deepEqual(Object.keys(az.kinds).sort(), Object.keys(real.kinds).sort())
  for (const row of Object.values(az.kinds)) {
    assert.match(row.source, /^https:\/\/azure\.microsoft\.com\//, `${row.id} source`)
    assert.match(row.readOn, /^\d{4}-\d{2}-\d{2}$/, `${row.id} date`)
    assert.ok(row.note.length > 0, `${row.id} note`)
  }
})

// Intent: a row may cite only its own cloud's pages, and a cloud outside the list is refused
test('the loader refuses a source from another cloud and an unknown cloud', () => {
  const d = raw()
  d.kinds.queue.source = 'https://azure.microsoft.com/en-us/pricing/details/storage/queues/'
  assert.throws(() => buildPriceTable(d), (e) => e.problems.some((p) => p.where === 'kinds.queue.source'))
  const az = YAML.parse(fs.readFileSync(path.join(__dirname, '../judge2/hld/prices/azure.yaml'), 'utf8'))
  az.kinds.dns.source = 'https://aws.amazon.com/route53/pricing/'
  assert.throws(() => buildPriceTable(az), (e) => e.problems.some((p) => p.where === 'kinds.dns.source'))
  const odd = raw()
  odd.cloud = 'constructor'
  assert.throws(() => buildPriceTable(odd), (e) => e.problems.some((p) => p.where === 'cloud'))
})

// Intent: the meter can read another cloud's table by name; the plain route stays AWS (the table the judge's base cost reads)
test('GET /v1/hld/prices?cloud=azure serves the Azure table, the plain route stays AWS, an unknown cloud is a 404', async () => {
  const hldPrices = await loadHldPrices()
  const url = await serveApp(servers, { hldPrices })
  const az = await fetch(`${url}/v1/hld/prices?cloud=azure`)
  assert.equal(az.status, 200)
  assert.equal((await az.json()).cloud, 'azure')
  assert.notEqual(az.headers.get('etag'), (await fetch(`${url}/v1/hld/prices`)).headers.get('etag'))
  assert.equal((await (await fetch(`${url}/v1/hld/prices?cloud=aws`)).json()).cloud, 'aws')
  assert.equal((await fetch(`${url}/v1/hld/prices?cloud=toString`)).status, 404)
})

// Intent: the Google Cloud table (H9b, third cloud) keeps the same promises: us-central1, every kind the judge knows, a cloud.google.com
// source and a date on every row; a kind Google Cloud has no managed service for is "not priced" (no lines), never free
test('the Google Cloud table loads with every kind, us-central1, and a cloud.google.com source and date on every row', async () => {
  const hldPrices = await loadHldPrices()
  const g = hldPrices.clouds.gcp.table
  assert.equal(g.cloud, 'gcp')
  assert.equal(g.region, 'us-central1')
  assert.equal(g.label, 'estimate')
  assert.deepEqual(Object.keys(g.kinds).sort(), Object.keys(real.kinds).sort())
  for (const row of Object.values(g.kinds)) {
    assert.match(row.source, /^https:\/\/cloud\.google\.com\//, `${row.id} source`)
    assert.match(row.readOn, /^\d{4}-\d{2}-\d{2}$/, `${row.id} date`)
    if (row.service === null) assert.equal(row.free || row.lines.length === 0, true, `${row.id} has no lines`)
  }
  assert.equal(g.kinds.realtime_gateway.free, false)
  const url = await serveApp(servers, { hldPrices })
  assert.equal((await (await fetch(`${url}/v1/hld/prices?cloud=gcp`)).json()).cloud, 'gcp')
})
