// Why: the HLD judge accepts store -> stream -> worker, and in the LLD judge no record ever reached the worker (item C
// of the solver reports, x-polls). A table with `stream:` and an arrow to an event stream now sends its changes there.
const test = require('node:test')
const assert = require('node:assert')
const { getPythonRuntime } = require('../judge2/lld/env/pyodideNode')
const { loadLatencyTable } = require('../judge2/lld/load/latencyTable')

const latency = loadLatencyTable()
const parts = (kvArrows) => [
  { name: 'api', kind: 'server', copies: 2, file: 'api.py', arrows: ['t', 'seen'] },
  { name: 't', kind: 'key-value-store', file: 't.yaml', arrows: kvArrows, config: { tables: { votes: { partition_key: { name: 'id', type: 'S' }, stream: 'NEW_AND_OLD_IMAGES' } } } },
  { name: 'seen', kind: 'cache', arrows: [] },
  { name: 'ev', kind: 'event-stream', partitions: 4, arrows: ['w'] },
  { name: 'w', kind: 'worker', copies: 2, file: 'w.py', source: { part: 'ev' }, arrows: ['seen'] },
]
// Why the topic declared: the one topic of the stream is where the changes go
parts.config = { topics: { changes: {} } }
const files = {
  'api.py': 'from katta import APIRouter, kv, redis\nrouter = APIRouter()\nseen = redis("seen")\n\n@router.post("/v")\ndef v():\n    kv("votes").put_item(Item={"id": "a", "n": 3})\n    return {}\n\n@router.get("/v")\ndef g():\n    return {"got": seen.get("got")}\n',
  'w.py': 'import json\nfrom katta import redis\nseen = redis("seen")\n\ndef on_message(msg):\n    r = json.loads(msg.value)\n    seen.set("got", " ".join([r["eventName"], r["Keys"]["id"], str(r["NewImage"]["n"])]))\n',
}
const frontdoor = { endpoints: [{ method: 'POST', path: '/v', called_by: ['u'] }, { method: 'GET', path: '/v', called_by: ['u'] }], callers: { u: 'api' }, caller_names: { u: 'User' } }

test('a table\'s changes reach the worker through the stream the store has an arrow to', async () => {
  const runtime = await getPythonRuntime()
  const list = parts(['ev'])
  list[3].config = parts.config
  const out = runtime.runInWorld({ seed: 1, files, parts: list, latency, frontdoor, calls: [{ send: { method: 'POST', path: '/v' } }, { advance_ms: 1000 }, { send: { method: 'GET', path: '/v' } }] })
  assert.ok(out.ok, JSON.stringify(out.violations))
  assert.strictEqual(out.traces.at(-1).response.body.got, 'INSERT a 3', JSON.stringify(out.traces))
})

test('a stream that only a store without a change feed points to is a wiring error', async () => {
  const runtime = await getPythonRuntime()
  const list = [
    { name: 'db', kind: 'sql-database', file: 'db.sql', arrows: ['ev'], statements: [{ text: 'CREATE TABLE v (id TEXT PRIMARY KEY)', line: 1 }] },
    { name: 'ev', kind: 'event-stream', partitions: 1, arrows: ['w'] },
    { name: 'w', kind: 'worker', file: 'w.py', source: { part: 'ev', topic: 'changes' }, arrows: [] },
  ]
  list[1].config = parts.config
  const out = runtime.checkDesign({ seed: 1, files: { 'w.py': 'def on_message(msg):\n    pass\n' }, parts: list, latency, arrows: [{ from: 'db', to: 'ev' }, { from: 'ev', to: 'w' }] })
  assert.deepStrictEqual(out.build, [])
  assert.ok(out.wiring.some((v) => /db does not send its changes/.test(v.message)), JSON.stringify(out.wiring))
})

// Why: such a send fails for ever and was retried in silence, so the worker's test only counted 0
test('several topics and none named like the table is a wiring error', async () => {
  const runtime = await getPythonRuntime()
  const list = parts(['ev'])
  list[3].config = { topics: { changes: {}, other: {} } }
  const arrows = list.flatMap((p) => p.arrows.map((to) => ({ from: p.name, to })))
  const out = runtime.checkDesign({ seed: 1, files, parts: list, latency, arrows })
  assert.ok(out.wiring.some((v) => /table 'votes' have no topic.*changes, other/.test(v.message)), JSON.stringify(out.wiring))
})

// Why: only an unreachable stream is worth waiting for; a record over Kafka's 1 MB was retried for ever in silence
test('an error that is not the stream being unavailable is not swallowed', async () => {
  const runtime = await getPythonRuntime()
  const list = parts(['ev'])
  list[3].config = parts.config
  // Why this letter: 380 KB as an item, over 1 MB once the record's JSON escapes it
  const big = { ...files, 'api.py': files['api.py'].replace('"n": 3', '"n": 3, "text": "\\u00e9" * 190000') }
  const out = runtime.runInWorld({ seed: 1, files: big, parts: list, latency, frontdoor, calls: [{ send: { method: 'POST', path: '/v' } }, { advance_ms: 5000 }] })
  assert.strictEqual(out.ok, false)
})
