// Fixes from the 69 solver reports (second batch): HLD asked less than the LLD judge does (partitions, reads a request, bytes through
// a balancer, workers on a stream), showed a zone test as passed with no zones, and printed limits nobody could read.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const YAML = require('yaml')
const { prepareProblem, judgeDesign } = require('../judge2/hld')
const { createNodeStore } = require('../judge2/hld/load/nodeStore')
const { analyseLoad } = require('../judge2/hld/engine/steady')
const { runTimeline } = require('../judge2/hld/engine/timeline')
const { CHECKS } = require('../judge2/hld/checks')
const { tinySpec, client, server, part, arrows, design, inputOf } = require('./judge2-hld-kit')

const CONTENT = path.join(__dirname, '..', '..', 'content', 'problems2')
const read = (rel) => YAML.parse(fs.readFileSync(path.join(CONTENT, rel), 'utf8'))

// Why a helper: one calibration drawing of a real problem, changed, judged as Submit would
async function judged(slug, file, change = () => {}) {
  const prepared = await prepareProblem({ problem: slug, store: createNodeStore(), mode: 'submit' })
  const doc = read(`${slug}/hld/designs/correct/${file}.yaml`)
  delete doc.expect
  delete doc.why
  change(doc)
  return judgeDesign(prepared, doc)
}
const sizeOf = (doc, id, sizes) => Object.assign(doc.parts.find((p) => p.id === id).sizes, sizes)
const failed = (r) => r.tests.filter((t) => t.status === 'fail').map((t) => t.id)

// Why 250: the solver's drawing passed HLD with it at "3.6 x the peak" and the LLD judge refused it at 1.9 x (10 reads a request)
test('teams-online-dot: a list of 10 people costs 10 reads, so 250 partitions have too little headroom', async () => {
  const r = await judged('teams-online-dot', 'kv-cache-three-zones', (d) => {
    d.parts = d.parts.filter((p) => p.kind !== 'cache')
    d.arrows = d.arrows.filter((a) => a.to !== 'cache')
    sizeOf(d, 'store', { shards: 250 })
  })
  assert.ok(failed(r).includes('H-G09'), failed(r).join())
})

// Why 20: the solver's partition count, accepted by HLD and refused by the LLD judge (3 writes a comment)
test('facebook-live-comments: a comment costs 3 writes, so 20 partitions are too few', async () => {
  const r = await judged('facebook-live-comments', 'kv-cache-three-zones', (d) => sizeOf(d, 'store', { shards: 20 }))
  assert.ok(failed(r).includes('H-G09'), failed(r).join())
})

// Why 10 and 11: the LLD judge refuses its own drawing below 11 balancer nodes (bytes, with a zone lost)
test('image-serving: the balancer is judged by the bytes of the photos, to the same 11 nodes as the LLD judge', async () => {
  assert.deepEqual(failed(await judged('image-serving', 'cdn-object-store', (d) => sizeOf(d, 'lb', { nodes: 11 }))), [])
  const r = await judged('image-serving', 'cdn-object-store', (d) => sizeOf(d, 'lb', { nodes: 10 }))
  assert.ok(failed(r).includes('H-G08'), failed(r).join())
  const low = await judged('image-serving', 'cdn-object-store', (d) => sizeOf(d, 'lb', { nodes: 3 }))
  assert.match(low.tests.find((t) => t.id === 'H-G09').details.text, /bytes a second/)
})

// Why the endpoint time is compared: the byte limit must not count the balancer's time a second time
test('balancer_bytes adds load in bytes and no time', () => {
  const d = () => design([client('c', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 2 }), server('s', 4), part('db', 'sql-database', {})],
    arrows(['c', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', 'db']))
  const big = tinySpec((p, h) => { h.balancer_bytes = { 'GET /items/{id}': 1000000 } })
  const load = analyseLoad(inputOf(big, d()), {})
  const groups = load.parts.find((p) => p.part.id === 'lb').groups
  // 900 reads and 100 writes a second, each with 1 KB of headers, the reads 1 MB besides: 901 MB/s on two nodes of 62.5
  assert.ok(Math.abs(groups.get('throughput_mb_s').busy - 7.208) < 1e-9)
  const slow = runTimeline(inputOf(big, d()), {}, { durationS: 2 })
  const plain = runTimeline(inputOf(tinySpec(), d()), {}, { durationS: 2 })
  assert.equal(slow.endpoints[1].p99Ms[0], plain.endpoints[1].p99Ms[0])
})

// Why: a queue reader of a partition is one worker, so the 33rd of 32 adds nothing (notification-sender, 80 on 32)
test('workers beyond the partitions of their stream do nothing, also after some die', async () => {
  const r = await judged('notification-sender', 'stream-kv-three-zones', (d) => sizeOf(d, 'stream', { shards: 16 }))
  const spike = r.tests.find((t) => t.id === 'H-S-ns-02')
  assert.equal(spike.status, 'fail')
  const tight = await judged('notification-sender', 'stream-kv-three-zones', (d) => {
    sizeOf(d, 'stream', { shards: 8 })
  })
  assert.match(tight.tests.find((t) => t.id === 'H-G06').details.text, /a partition is read by one worker and only \d+ of its 18 can work/)
})

// Why: "0 % busy" next to a drawn search engine, and no way to see why 16 search nodes were 98 % busy
test('a search engine takes the word lookup of gmail-search, and says that shards add no searches', async () => {
  const prepared = await prepareProblem({ problem: 'gmail-search', store: createNodeStore(), mode: 'submit' })
  const doc = read('gmail-search/hld/designs/correct/kv-no-cache-three-zones.yaml')
  delete doc.expect
  delete doc.why
  doc.parts.push({ id: 'find', kind: 'search-engine', name: 'Search', zone: null, sizes: { shards: 16 } })
  for (const from of ['api_a', 'api_b', 'api_c']) doc.arrows.push({ from, to: 'find' })
  const r = judgeDesign(prepared, doc)
  assert.ok(r.parts.find((p) => p.id === 'find').busy > 1)
  assert.match(r.tests.find((t) => t.id === 'H-G06').details.text, /only more replicas add searches/)
})

// Why: "No zones drawn" stood beside a green pass (order-status-updates, strava-run)
test('with no zones drawn, the tests about a lost zone say they did not check it', async () => {
  const r = await judged('strava-run', fs.readdirSync(path.join(CONTENT, 'strava-run/hld/designs/correct'))[0].replace('.yaml', ''), (d) => {
    for (const p of d.parts) if (p.zone !== undefined) p.zone = null
  })
  for (const id of ['H-G13', 'H-S-str-02']) {
    const t = r.tests.find((x) => x.id === id)
    assert.equal(t.status, 'skip', id)
    assert.match(t.summary, /no zones/)
  }
})

// Why: "took 14 s to get back under 1 %; the limit is 0 s" beside "back to normal in 30 s" (shopify-import)
test('a test that allows no refusal does not speak of a limit of 0 s', () => {
  const report = runTimeline(inputOf(tinySpec(), design([client('c', 'user'), client('a', 'admin'), server('s', 1), part('db', 'sql-database', {})],
    arrows(['c', 's'], ['a', 's'], ['s', 'db']))), {}, { durationS: 2 })
  const r = CHECKS.recovers_within.check(report, { max_error_rate: 0.01, within_s: 0, from_s: 0 })
  assert.equal(r.pass, false)
  assert.doesNotMatch(r.reason, /limit is 0 s/)
  assert.match(r.reason, /at most 1 % at any moment/)
})

// Why: the text says an attack sends ten times as much, and the hidden test sent twenty times
test('microsoft-sign-in-lock: the attack of the hidden test is the one the text names', () => {
  assert.equal(read('microsoft-sign-in-lock/hld/tests.hidden.yaml').find((t) => t.id === 'H-S-msl-02').load.multiplier, 10)
})

// Why: a session unused for almost 30 days may end up to an hour early, so a count without it is right too
test('google-sessions model: sign_out_all may leave out a session that was about to end unused', () => {
  const script = `
import importlib.util
spec = importlib.util.spec_from_file_location("m", ${JSON.stringify(path.join(CONTENT, 'google-sessions/lld/model.py'))})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
def ask(count):
    model = m.Model()
    model.observe("POST", "/people/ana/sessions", {"device": "phone"}, 0, 1, (201, {"token": "a"}))
    late = 30 * 86400000 - 1800000
    return model.observe("DELETE", "/people/ana/sessions", None, late, late + 1, (200, {"signed_out_count": count})) is None
print(ask(0), ask(1), ask(2))
`
  assert.equal(require('node:child_process').execFileSync('python3', ['-I', '-c', script], { encoding: 'utf8' }).trim(), 'True True False')
})

// Why: the starter code is made from these examples, and they showed other links, dates and sums than the page
test('the examples of url-shortener and uber-driver-earnings are the ones the page shows', () => {
  const links = read('url-shortener/problem.yaml').endpoints.flatMap((e) => e.examples)
  assert.doesNotMatch(JSON.stringify(links), /ubereats|2027-01-19/)
  assert.match(JSON.stringify(links), /2027-01-24T10:00:00Z/)
  for (const e of read('uber-driver-earnings/problem.yaml').endpoints.filter((x) => x.method === 'GET')) {
    assert.deepEqual(e.examples[0].response.body, { cents: 1200, trips: 1 })
  }
})
