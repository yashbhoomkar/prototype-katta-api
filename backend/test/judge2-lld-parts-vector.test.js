// tests: the vector database part and `vector(name)` (L16b): upsert, fetch, delete, filtered nearest neighbours, one
// node's limits, faults, wiring and the starting file.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, vectorPart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { checkWiring } = require('../judge2/lld/wiring/wiring')
const { drawingNotes } = require('../judge2/lld/notes')

before(async () => { await getPythonRuntime() })

const RUN = { module: 'app', function: 'handle' }
const FILE = 'collections:\n  docs: {dimension: 2, metric: cosine}\n  far: {dimension: 2, metric: euclidean}\n  dots: {dimension: 2, metric: dot}\n'
const run = (body, calls = [RUN], text = FILE) => runWorld({ code: `from katta import vector, PineconeApiException, PineconeNotFoundException\nv = vector("vec")\ni = v.Index("docs")\ndef handle():\n${body.map((l) => `    ${l}`).join('\n')}\n`, parts: [vectorPart('vec', text)], calls })
const SEED = 'for n in ("docs", "far", "dots"):\n        v.Index(n).upsert(vectors=[("a", [1, 0], {"lang": "en", "n": 1}), ("b", [0, 2], {"lang": "hi", "n": 2}), {"id": "c", "values": [3, 3], "metadata": {"lang": "en", "n": 3}}])'

// Why: each metric orders differently, and the filter is applied before the top k
test('nearest neighbours by each metric, filtered, then fetch and delete', async () => {
  const out = await run([SEED, 'ids = lambda n, **kw: [m.id for m in v.Index(n).query(vector=[1, 0], **kw).matches]',
    'r = [ids("docs", top_k=3), ids("far", top_k=3), ids("dots", top_k=1), ids("docs", top_k=1, filter={"lang": "hi"}), ids("docs", filter={"$and": [{"lang": {"$in": ["en"]}}, {"n": {"$gt": 1}}]})]',
    'i.delete(filter={"lang": "en"})', 'r.append(sorted(i.fetch(ids=["a", "b"])["vectors"]))', 'r.append(i.describe_index_stats()["total_vector_count"])', 'return r'])
  assert.equal(out.trace.error, null, out.trace.error?.message)
  assert.deepEqual(out.trace.response, [['a', 'c', 'b'], ['a', 'b', 'c'], ['c'], ['b'], ['c'], ['b'], 1])
})

// Why: one node's limits, and a refused batch changes nothing
test('a wrong dimension, too big a batch and an unknown index are refused', async () => {
  const out = await run(['codes = []',
    'for bad in (lambda: i.upsert(vectors=[("a", [1, 0]), ("b", [1])]), lambda: i.upsert(vectors=[("x", [1, 0])] * 501), lambda: i.query(vector=[1, 0], top_k=10001), lambda: i.query(vector=[1, 0], filter={"n": {"$near": 1}}), lambda: v.Index("nope").fetch(ids=["a"])):',
    '    try:', '        i.upsert(vectors=[("k", [1, 1], {"n": 1})])', '        bad()', '    except PineconeApiException as e:', '        codes.append(e.status)', 'return [codes, i.describe_index_stats()["total_vector_count"]]'])
  assert.deepEqual(out.trace.response, [[400, 400, 400, 400, 404], 1])
})

// Why: exact search costs what it compares; down and slow raise the library's error and store nothing
test('time grows with the collection; down and slow', async () => {
  const q = ['i.query(vector=[1, 0])', 'return 1']
  const lat = loadLatencyTable()['vector-database']
  const one = await run(q)
  assert.equal(one.trace.hops[0].end_ms - one.trace.hops[0].start_ms, lat.query_ms)
  for (const [action, args] of [['kill', {}], ['slow', { extra_ms: 70000 }]]) {
    const out = await run(['i.upsert(vectors=[("a", [1, 0])])'], [{ actions: [{ part: 'vec', action, args }] }, RUN, { actions: [{ part: 'vec', action: 'snapshot' }] }])
    assert.equal(out.traces[0].error.kind, 'ServiceException')
    assert.deepEqual(out.result.action_results.at(-1).result.collections.docs, {})
  }
})

// Why: the arrow is checked as for every part, and the note's example must build
test('wiring, a broken setting and the starting file', async () => {
  const runtime = await getPythonRuntime()
  const PROBLEM = { endpoints: [{ method: 'POST', path: '/o', called_by: ['c'], response: { status: 200, body: { type: 'object', fields: {} } } }], callers: [{ id: 'c', name: 'C' }] }
  const server = 'from katta import APIRouter, vector\nrouter = APIRouter()\nv = vector("vec")\n\n@router.post("/o")\ndef o():\n    return {}\n'
  const build = (arrows, text) => buildDesign({ canvas: { parts: [{ id: 'client_1', kind: 'client', caller: 'c' }, { id: 'a', kind: 'server', file: 'a.py' }, { id: 'vec', kind: 'vector-database', file: 'vec.yaml', sizes: { nodes: 2 } }], arrows }, files: { 'a.py': server, 'vec.yaml': text }, problem: PROBLEM, runtime, latency: loadLatencyTable(), seed: 1 })
  assert.match(checkWiring(await build([{ from: 'client_1', to: 'a' }], FILE)).errors[0].message, /needs an arrow from a to vec/)
  assert.deepEqual(checkWiring(await build([{ from: 'client_1', to: 'a' }, { from: 'a', to: 'vec' }], FILE)).errors, [])
  assert.match((await build([{ from: 'client_1', to: 'a' }], 'collections:\n  docs: {dimension: 0}\n')).errors[0].message, /dimension/)
  const { lines } = drawingNotes({ parts: [{ stem: 'vec', block: 'vector-database', name: 'vec' }], arrows: [], endpoints: [] }).of('vec')
  const out = await run(['return 1'], [RUN], lines.filter((l) => l.startsWith('  ')).map((l) => l.slice(2)).join('\n'))
  assert.equal(out.result.ok, true, JSON.stringify(out.result.violations))
})
