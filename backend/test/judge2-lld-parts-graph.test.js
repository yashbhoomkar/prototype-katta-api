// tests: the graph database part and `graph(name)` (L16b): the openCypher subset, constraints, atomic statements,
// faults, wiring and the starting file.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, graphPart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { checkWiring } = require('../judge2/lld/wiring/wiring')
const { drawingNotes } = require('../judge2/lld/notes')

before(async () => { await getPythonRuntime() })

const RUN = { module: 'app', function: 'handle' }
const FILE = 'constraints:\n  - {label: U, property: id}\n'
const run = (body, calls = [RUN], text = FILE) => runWorld({ code: `from katta import graph, CypherSyntaxError, ConstraintError, Neo4jError\ng = graph("g")\nq = lambda text, **kw: g.session().run(text, **kw).data()\ndef handle():\n${body.map((l) => `    ${l}`).join('\n')}\n`, parts: [graphPart('g', text)], calls })
// Why: a small follow graph 1 -> 2 -> 3 -> 4, and 1 -> 3
const SEED = 'for a, b in ((1, 2), (2, 3), (3, 4), (1, 3)):\n        q("MERGE (a:U {id: $a}) MERGE (b:U {id: $b}) MERGE (a)-[:F {w: $a}]->(b)", a=a, b=b)'

// Why: the shapes a social or recommendation design asks for
test('match paths, filter, order, limit and count', async () => {
  const out = await run([SEED,
    'r = [[x["id"] for x in q("MATCH (:U {id: 1})-[:F]->(f) RETURN f.id AS id ORDER BY id")]]',
    'r.append([x["id"] for x in q("MATCH (me:U {id: $me})-[:F*2..2]->(f) WHERE NOT f.id IN $skip RETURN f.id AS id ORDER BY id DESC LIMIT 1", me=1, skip=[1])])',
    'r.append([x["id"] for x in q("MATCH (f)-[:F]->(:U {id: 3}) RETURN f.id AS id ORDER BY id")])',
    'r.append(q("MATCH (a:U)-[r:F]->() WHERE a.id >= 1 AND a.id < 3 RETURN a.id AS id, count(*) AS n ORDER BY n DESC, id"))',
    'r.append(q("MATCH (a:U {id: 1})-[r]-(b:U {id: 2}) RETURN type(r), r.w, labels(b)"))',
    'n = g.execute_query("MATCH (n:U) RETURN n ORDER BY n.id LIMIT 1").records[0]["n"]', 'r.append([n["id"], sorted(n.labels)])',
    'r.append(q("MATCH (x:Nothing) RETURN count(x) AS n"))', 'return r'])
  assert.equal(out.trace.error, null, out.trace.error?.message)
  assert.deepEqual(out.trace.response, [[2, 3], [4], [1, 2], [{ id: 1, n: 2 }, { id: 2, n: 1 }], [{ 'type(r)': 'F', 'r.w': 1, 'labels(b)': ['U'] }], [1, ['U']], [{ n: 0 }]])
})

// Why: one statement is one transaction, so a broken constraint or a refused delete leaves no half of it
test('constraints, SET, DELETE and what is not modelled', async () => {
  const out = await run([SEED, 'codes = []',
    'for bad in ("CREATE (:U {id: 9}), (:U {id: 1})", "MATCH (n:U {id: 1}) DELETE n", "MATCH (n:U {id: 2}) SET n.name = \'b\', n.id = 1", "CALL db.labels()", "MATCH (n) FOREACH (x IN [1] | SET n.a = x)", "MATCH (n) RETURN reduce(a = 0, x IN [1] | a + x)"):',
    '    try:', '        q(bad)', '    except (CypherSyntaxError, ConstraintError) as e:', '        codes.append(type(e).__name__)',
    'q("MATCH (n:U {id: 2}) SET n += {name: $name}, n.id = 5", name="bo")', 'q("MATCH (n:U {id: 4}) DETACH DELETE n")', 'q("CREATE (:U {id: 2})")',
    'return [codes, q("MATCH (n:U) RETURN n.id AS id, n.name AS name ORDER BY id"), q("MATCH ()-[r]->() RETURN count(r) AS n")]'])
  assert.equal(out.trace.error, null, out.trace.error?.message)
  assert.deepEqual(out.trace.response, [['ConstraintError', 'ConstraintError', 'ConstraintError', 'CypherSyntaxError', 'CypherSyntaxError', 'CypherSyntaxError'],
    [{ id: 1, name: null }, { id: 2, name: null }, { id: 3, name: null }, { id: 5, name: 'bo' }], [{ n: 3 }]])
})

// Why: down and slow raise the driver's error and write nothing
test('down and slow', async () => {
  for (const [action, args] of [['kill', {}], ['slow', { extra_ms: 70000 }]]) {
    const out = await run(['q("CREATE (:U {id: 1})")'], [{ actions: [{ part: 'g', action, args }] }, RUN, { actions: [{ part: 'g', action: 'snapshot' }] }])
    assert.equal(out.traces[0].error.kind, 'ServiceUnavailable')
    assert.deepEqual(out.result.action_results.at(-1).result.nodes, [])
  }
})

// Why: the arrow is checked as for every part, and the note's example must build
test('wiring, a broken setting and the starting file', async () => {
  const runtime = await getPythonRuntime()
  const PROBLEM = { endpoints: [{ method: 'POST', path: '/o', called_by: ['c'], response: { status: 200, body: { type: 'object', fields: {} } } }], callers: [{ id: 'c', name: 'C' }] }
  const server = 'from katta import APIRouter, graph\nrouter = APIRouter()\ng = graph("g")\n\n@router.post("/o")\ndef o():\n    return {}\n'
  const build = (arrows, text) => buildDesign({ canvas: { parts: [{ id: 'client_1', kind: 'client', caller: 'c' }, { id: 'a', kind: 'server', file: 'a.py' }, { id: 'g', kind: 'graph-database', file: 'g.yaml', sizes: { replicas: 1 } }], arrows }, files: { 'a.py': server, 'g.yaml': text }, problem: PROBLEM, runtime, latency: loadLatencyTable(), seed: 1 })
  assert.match(checkWiring(await build([{ from: 'client_1', to: 'a' }], FILE)).errors[0].message, /needs an arrow from a to g/)
  assert.deepEqual(checkWiring(await build([{ from: 'client_1', to: 'a' }, { from: 'a', to: 'g' }], FILE)).errors, [])
  assert.match((await build([{ from: 'client_1', to: 'a' }], 'constraints: [U]\n')).errors[0].message, /constraints/)
  const { lines } = drawingNotes({ parts: [{ stem: 'g', block: 'graph-database', name: 'g' }], arrows: [], endpoints: [] }).of('g')
  const out = await run(['return 1'], [RUN], lines.filter((l) => l.startsWith('  ')).map((l) => l.slice(2)).join('\n'))
  assert.equal(out.result.ok, true, JSON.stringify(out.result.violations))
})

// Why: after grouping, ORDER BY names a returned column by its expression as often as by its alias
test('ORDER BY a returned expression after grouping', async () => {
  const out = await run([SEED, 'return q("MATCH (a:U)-[:F]->() RETURN a.id AS id, count(*) AS n ORDER BY count(*) DESC, a.id DESC")'])
  assert.equal(out.trace.error, null, out.trace.error?.message)
  assert.deepEqual(out.trace.response, [{ id: 1, n: 2 }, { id: 3, n: 1 }, { id: 2, n: 1 }])
})
