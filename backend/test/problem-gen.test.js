// Why this file exists: scripts/problem-gen writes 128 problems, so a mistake in how it reads the context repo would be repeated
// in all of them. The context repo is not here in CI, so a small problem in the same Markdown stands in for it.
const test = require('node:test')
const assert = require('node:assert')
const YAML = require('yaml')
const { readStatement, readFirst, readTests, readDesign, readWork } = require('../scripts/problem-gen/source')
const { toQuery } = require('../scripts/problem-gen/query')
const { object } = require('../scripts/problem-gen/shapes')
const { problemYaml, testsYaml, hldYaml, lldYaml } = require('../scripts/problem-gen/write')
const { capsFor } = require('../scripts/problem-gen')
const { draw, FLAWS, lbNodes } = require('../scripts/problem-gen/drawings')

const BANK = `### 90. Design a tally (\`tally\`)

**Level:** easy. **Seen on:** our own. **Teaches:** adding.

| Endpoint | Body | Success | Errors | Share |
|---|---|---|---|---|
| \`POST /tallies/{tally_id}/marks\` | count 1-20 | 201 total | 400 \`invalid_count\`<br>409 \`tally_full\` | 0.40 |
| \`GET /tallies/{tally_id}\` | none | 200 total | none | 0.60 |

- **Rules:** Marks add up. A tally holds at most 2.5 thousand marks.
- **Numbers:** 1,000 requests a second.

### 91. Design another one (\`other\`)
`
const block = (id) => `\`\`\`yaml
- id: ${id}
  title: 'A tally: adds'
  why: The rules.
  kind: example
  catches: [wrong/lost]
  steps:
    - {send: POST /tallies/t-1/marks, body: {count: 2}, expect: {status: 201, body: {total: $n}}}
\`\`\`
`
const TESTS = `## HLD, visible: x\n\n${block('H-S-ta-01')}\n## HLD, hidden: x\n\n${block('H-S-ta-02')}\n## LLD, visible: x\n\n${block('L-S-ta-01')}\n## LLD, hidden: x\n\n${block('L-S-ta-02')}
## Samples with a known flaw to make

| Sample | Its flaw | Test that must notice it |
|---|---|---|
| \`hld/designs/wrong/only-in-cache\` | Only a cache. | H-S-ta-01, H-S-ta-02 |
| \`lld/designs/wrong/lost\` | Writes nothing. | L-S-ta-01 |

## Designs that were run

- key-value store with 1,200 partitions, cache of 2 nodes, 8 servers in each of 3 zones: accepted

The work of one request, as it was given to the judge (our estimate; peak 1,000 requests a second, 30 % of the reads found in a cache if there is one):

- \`POST /tallies/{tally_id}/marks\`: db write x 2 of 100 bytes
- \`GET /tallies/{tally_id}\`: cache get + db read x misses of 1,000 bytes + cache set x misses
`
const SPEC = {
  story: 'Count things.', callers: { app: 'The app | Counts.' }, topics: ['databases'], peak_note: 'Noon.', records: [], skew: { fraction: 0.1, share: 0.5, note: 'n' },
  endpoints: {
    'POST /tallies/{tally_id}/marks': { title: 'Add', by: 'app', params: { tally_id: 'str = t-1 | The tally' }, body: { count: 'int 1..20 = 2 | How many' }, out: { total: 'int = 2 | The total' }, errors: { invalid_count: 'the count is not 1 to 20', tally_full: 'no room' }, work: ['Add.'] },
    'GET /tallies/{tally_id}': { title: 'Show', by: 'app', params: { tally_id: 'str = t-1 | The tally' }, out: { total: 'int = 2 | The total' }, work: ['Look up.'] },
  },
}
const source = () => ({ ...readStatement(BANK, 90), ...readTests(TESTS) })

test('a statement is read up to the next problem, with its endpoints, errors and rules', () => {
  const s = readStatement(BANK, 90)
  assert.deepStrictEqual([s.slug, s.title, s.difficulty, s.endpoints.length], ['tally', 'Design a tally', 'easy', 2])
  assert.deepStrictEqual(s.endpoints[0].errors, [{ status: 400, code: 'invalid_count' }, { status: 409, code: 'tally_full' }])
  assert.deepStrictEqual([s.endpoints[0].status, s.endpoints[1].share], [201, 0.6])
  assert.strictEqual(readStatement(BANK, 92), null)
})

test('tests, flaws, designs and work are read from a test file', () => {
  const t = readTests(TESTS)
  assert.deepStrictEqual([t.hld.visible[0].id, t.hld.hidden[0].id, t.lld.visible[0].id, t.lld.hidden[0].id], ['H-S-ta-01', 'H-S-ta-02', 'L-S-ta-01', 'L-S-ta-02'])
  assert.deepStrictEqual(t.flaws[0], { judge: 'hld', name: 'only-in-cache', flaw: 'Only a cache.', tests: ['H-S-ta-01', 'H-S-ta-02'] })
  assert.deepStrictEqual([t.peak, t.hitRatio, t.designs[0].shards, t.designs[0].cache], [1000, 0.3, 1200, 2])
  assert.deepStrictEqual(t.work['POST /tallies/{tally_id}/marks'], [{ role: 'db', op: 'write', count: 2, bytes: 100 }])
  assert.throws(() => readWork('db juggle!'), /unknown work/)
  assert.strictEqual(readDesign('- a pile of paper: accepted'), null)
})

test('a field line gives the shape, the description and the example', () => {
  const o = object({ n: 'int 1..20 = 2 | How many', 'note?': 'str ..80 = hi = there | A note', state: 'enum open,closed = open | The state', rows: { list: { id: 'str = a | Id' }, max: 3, about: 'Rows' } })
  assert.deepStrictEqual(o.example, { n: 2, note: 'hi = there', state: 'open', rows: [{ id: 'a' }] })
  assert.deepStrictEqual(o.shape.fields.n, { type: 'integer', min: 1, max: 20, description: 'How many' })
  assert.deepStrictEqual(o.shape.fields.note, { type: 'string', max_length: 80, description: 'A note', optional: true })
  assert.throws(() => object({ n: 'int 1..20 | How many' }), /needs an example/)
})

test('the written files hold what was read', () => {
  const s = source()
  const p = YAML.parse(problemYaml(s, SPEC, { copies: 1 }))
  assert.deepStrictEqual(p.rules, ['Marks add up.', 'A tally holds at most 2.5 thousand marks.'])
  assert.deepStrictEqual(p.endpoints[0].examples[0], { name: 'a request that succeeds', request: { path: { tally_id: 't-1' }, body: { count: 2 } }, response: { status: 201, body: { total: 2 } } })
  assert.strictEqual(p.endpoints[0].errors[1].when, 'no room')
  assert.deepStrictEqual(YAML.parse(testsYaml(s.lld.visible, '# head')), s.lld.visible)
  assert.strictEqual(YAML.parse(hldYaml(s, SPEC)).hidden.cache_hit_ratio.value, 0.3)
  // an author who forgets when an error happens is told so, since the page builds the function's text from it
  const bad = structuredClone(SPEC)
  delete bad.endpoints['POST /tallies/{tally_id}/marks'].errors.tally_full
  assert.throws(() => problemYaml(source(), bad, {}), /needs a "when" for tally_full/)
})

test('a drawing has each part once, and a flaw changes only its own part', () => {
  const s = source()
  const [d] = s.designs
  const ids = draw(s, SPEC, d).parts.map((p) => p.id)
  assert.deepStrictEqual(ids, ['app', 'lb', 'api_a', 'api_b', 'api_c', 'cache', 'store'])
  assert.ok(!draw(s, SPEC, FLAWS['only-in-cache'].change(d, 1)).parts.some((p) => p.id === 'store'))
  assert.strictEqual(FLAWS['half-the-servers'].change(d, 1).servers, 4)
})

// a test file may have no tests of one sort
test('a section that says None is no tests, and a missing section is an error', () => {
  assert.deepStrictEqual(readTests(TESTS.replace(/## HLD, visible: x\n\n```[\s\S]*?```/, '## HLD, visible: x\n\nNone.')).hld.visible, [])
  assert.throws(() => readTests(TESTS.replace('## HLD, visible', '## Something')), /no section "HLD, visible"/)
})

test('the caps leave room for our own largest drawing, with all zones in one part', () => {
  const s = source()
  s.peak = 1_000_000
  s.designs[0].servers = 5000
  const caps = capsFor(s)
  assert.ok(caps.nodes >= lbNodes(s) && caps.copies >= 1.5 * 15_000 && caps.shards >= 1.5 * 1200)
})

// Why a second layout: the first 12 new problems (13 to 24) stand in a file that was written before the others
const FIRST = `## 1. Design a tally (\`tally\`, tests \`ta\`)

**Seen on:** our own. **Level:** easy. **Teaches:** adding.

| Endpoint | Body | Success | Errors | Share | p99 | Safe to retry |
|---|---|---|---|---|---|---|
| **Add marks**<br>\`POST /tallies/{tally_id}/marks\`<br>called by \`app\` | \`count\`: number | 201<br>\`total\`: number | 400 \`invalid_count\`: not 1 to 20 | 1.0 | 300 ms | no |

- Add marks: They add up.
- Whole service: No mark is lost.

**Numbers:** peak 2,000 requests a second (Noon).

### HLD

\`hld/hld.yaml\`:

\`\`\`yaml
costs:
  "POST /tallies/{tally_id}/marks":
    - {role: server, op: handle, count: 1}
    - {role: stream, op: write, count: 1}
    - {role: worker, op: handle, count: 1, later: true}
hidden: {writes: {value: 0.1, unit: writes, why: w}}
\`\`\`

\`hld/tests.visible.yaml\`:

${block('H-S-ta-01')}
| Sample with a known flaw | The flaw | Test that must notice it |
|---|---|---|
| \`too-few-workers\` | Four workers. | H-S-ta-01 |

### LLD

\`lld/tests.visible.yaml\`:

${block('L-S-ta-01')}
\`lld/tests.hidden.yaml\`:

${block('L-S-ta-02')}
| \`lost\` | Writes nothing. | L-S-ta-01, L-S-ta-02 |

## 2. Design another one (\`other\`, tests \`ot\`)
`
test('a problem in the older layout is read into the same shape', () => {
  const s = readFirst(FIRST, 13)
  assert.deepStrictEqual([s.slug, s.title, s.difficulty, s.peak, s.rules], ['tally', 'Design a tally', 'easy', 2000, 'No mark is lost.'])
  assert.deepStrictEqual([s.endpoints.length, s.endpoints[0].status, s.endpoints[0].errors[0].code, s.endpoints[0].share], [1, 201, 'invalid_count', 1])
  assert.deepStrictEqual([s.hld.visible[0].id, s.hld.hidden, s.lld.hidden[0].id, s.hidden.writes.value], ['H-S-ta-01', [], 'L-S-ta-02', 0.1])
  assert.deepStrictEqual(s.flaws, [{ judge: 'hld', name: 'too-few-workers', flaw: 'Four workers.', tests: ['H-S-ta-01'] }, { judge: 'lld', name: 'lost', flaw: 'Writes nothing.', tests: ['L-S-ta-01', 'L-S-ta-02'] }])
  // Why two rows: the server's own row is added when the file is written, and must not be there twice
  assert.deepStrictEqual(s.work[s.endpoints[0].key].map((r) => r.role), ['stream', 'worker'])
  // Why three: the work is done later, so every start needs workers, and the checker wants three good designs
  assert.deepStrictEqual(s.designs.map((d) => [d.store, d.workers > 0]), [['kv', true], ['sql', true], ['wide', true]])
})

// Why: a page of the first 12 must carry the limits its own file states, not the defaults
test('the older layout gives p99, horizon, targets and caps', () => {
  const s = readFirst(FIRST.replace('(Noon).', '(Noon). Horizon 365 days. Targets: at most 0.02 errors, recover in 20 s, queue empty in 60 s. Caps: copies 64, replicas 5, nodes 16, shards 32, parts 40.'), 13)
  assert.deepStrictEqual([s.endpoints[0].p99, s.horizon], [300, 365])
  assert.deepStrictEqual(s.targets, { max_error_rate: 0.02, recover_within_s: 20, queue_drain_within_s: 60 })
  assert.deepStrictEqual(s.caps, { copies: 64, replicas: 5, nodes: 16, shards: 32, parts: 40 })
  assert.deepStrictEqual([capsFor(s).shards, capsFor(s).parts], [32, 40])
  // Why more than 64: our LLD samples draw the servers of all zones as one part
  assert.ok(capsFor(s).copies > 64)
})

test('the load balancer is sized for a hot-key test, which raises all traffic', () => {
  // Why 4 x 60,000 with a node for 10,000: one node more than the 24 that carry it
  const s = { peak: 60000, endpoints: [{ key: 'GET /a', share: 0.1 }], hld: { visible: [], hidden: [{ kind: 'hot_key', load: { endpoint: 'GET /a', multiplier: 4 } }] } }
  assert.strictEqual(lbNodes(s), 25)
})

test('a value that is not an id moves from the path to the query, in the endpoint, the work and every test', () => {
  const old = 'GET /homes/{home_id}/reviews/after/{after}', key = 'GET /homes/{home_id}/reviews'
  const s = {
    endpoints: [{ key: old, method: 'GET', path: '/homes/{home_id}/reviews/after/{after}' }], work: { [old]: ['w'] },
    hld: { visible: [{ load: { endpoint: old } }], hidden: [] },
    lld: { visible: [{ steps: [{ send: 'GET /homes/h-1/reviews/after/$next', expect: { status: 200 } }] }], hidden: [{ steps: [{ at_once: [{ send: 'GET /homes/h-1/reviews/after/0' }, { send: 'GET /homes/h-1' }] }] }] },
  }
  toQuery(s, { [old]: ['after'] })
  assert.deepStrictEqual([s.endpoints[0].key, s.endpoints[0].query, s.work, s.hld.visible[0].load.endpoint], [key, ['after'], { [key]: ['w'] }, key])
  assert.deepStrictEqual(s.lld.visible[0].steps[0], { send: 'GET /homes/h-1/reviews', query: { after: '$next' }, expect: { status: 200 } })
  assert.deepStrictEqual(s.lld.hidden[0].steps[0].at_once, [{ send: 'GET /homes/h-1/reviews', query: { after: '0' } }, { send: 'GET /homes/h-1' }])
  // Why refused: two endpoints with one path cannot both be served
  const two = { endpoints: [{ key: 'GET /v/{day}' }, { key: 'GET /v/{from}/{to}' }], work: {} }
  assert.throws(() => toQuery(two, { 'GET /v/{day}': ['day'], 'GET /v/{from}/{to}': ['from', 'to'] }), /same path/)
})

// Why: a problem whose code calls another company sets its rate and file in lld.yaml, and nothing else may gain the key
test('lld_outside goes to lld.yaml as it is, and only when given', () => {
  const s = source()
  const outside = { requests_per_second: 5000, file: '# a company\noutside_service:\n  name: company\n' }
  const sample = { record: {}, endpoints: {} }
  assert.deepStrictEqual(YAML.parse(lldYaml(s, { ...SPEC, sample, lld_outside: outside })).outside_service, outside)
  assert.strictEqual(YAML.parse(lldYaml(s, { ...SPEC, sample })).outside_service, undefined)
})
