// tests: the time-series part and `timeseries(name)` (L16b): batch writes, tag filters, windowed aggregates on the
// simulated clock, retention, limits, faults, wiring and the starting file.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, timeseriesPart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { checkWiring } = require('../judge2/lld/wiring/wiring')
const { drawingNotes } = require('../judge2/lld/notes')

before(async () => { await getPythonRuntime() })

const RUN = { module: 'app', function: 'handle' }
const FILE = 'buckets:\n  m: {}\n  short: {retention: 1h}\n'
const run = (body, calls = [RUN], text = FILE) => runWorld({ code: `from katta import timeseries, Point, ApiException\nfrom datetime import datetime, timedelta, timezone\nts = timeseries("t")\ndef handle():\n${body.map((l) => `    ${l}`).join('\n')}\n`, parts: [timeseriesPart('t', text)], calls })

// Why: one point every minute gives known windows; the same series and time is replaced
test('write a batch, filter by tag and aggregate by window', async () => {
  const out = await run(['base = datetime(2026, 1, 1, tzinfo=timezone.utc)',
    'ts.write("m", [Point("cpu").tag("host", "a").field("v", float(n)).time(base + timedelta(minutes=n)) for n in range(10)])',
    'ts.write("m", {"measurement": "cpu", "tags": {"host": "b"}, "fields": {"v": 100.0}, "time": base})',
    'ts.write("m", {"measurement": "cpu", "tags": {"host": "a"}, "fields": {"v": 9.0}, "time": base})',
    'q = lambda **kw: [r.get_value() for r in ts.query("m", "cpu", start=base, stop=base + timedelta(hours=1), tags={"host": "a"}, **kw)]',
    'r = [q(every="5m", fn=f) for f in ("mean", "sum", "min", "max", "count", "last")]', 'r.append(len(q()))',
    'r.append([x["host"] for x in ts.query("m", "cpu", start=base, stop=base + timedelta(hours=1), fn="count")])', 'return r'])
  assert.equal(out.trace.error, null, out.trace.error?.message)
  assert.deepEqual(out.trace.response, [[3.8, 7], [19, 35], [1, 5], [9, 9], [5, 5], [4, 9], 10, ['a', 'b']])
})

// Why: the clock is the judge's: points age out. A refused point is not stored; the other points of its batch are
// (InfluxDB's partial write, test/twins/influxdb)
test('retention follows the simulated clock; a refused point is not stored', async () => {
  const body = ['if not ts.query("short", "x", start="-30d"):', '    ts.write("short", {"measurement": "x", "fields": {"v": 1}})', '    codes = []',
    '    for bad in ([{"measurement": "x", "fields": {"v": 2}}, {"measurement": "x", "fields": {"v": "two"}}], {"measurement": "x", "fields": {"v": 2}, "time": datetime.now(timezone.utc) - timedelta(days=1)}, [{"measurement": "x", "fields": {"v": 1}}] * 5001):',
    '        try:', '            ts.write("short", bad)', '        except ApiException as e:', '            codes.append(e.status)',
    '    return [codes, len(ts.query("short", "x", start="-1h"))]', 'return "kept"']
  const out = await run(body, [RUN, { advance_ms: 3600001 }, { actions: [{ part: 't', action: 'sizes' }] }, RUN])
  assert.deepEqual(out.traces[0].response, [[422, 422, 400], 2])
  assert.deepEqual(out.traces[1].response, [[422, 422, 400], 2])
})

// Why: down and slow raise the library's error and store nothing
test('down and slow', async () => {
  for (const [action, args] of [['kill', {}], ['slow', { extra_ms: 70000 }]]) {
    const out = await run(['ts.write("m", {"measurement": "x", "fields": {"v": 1}})'], [{ actions: [{ part: 't', action, args }] }, RUN, { actions: [{ part: 't', action: 'snapshot' }] }])
    assert.equal(out.traces[0].error.kind, 'ApiException')
    assert.deepEqual(out.result.action_results.at(-1).result.buckets.m, [])
  }
})

// Why: the arrow is checked as for every part, and the note's example must build
test('wiring, a broken setting and the starting file', async () => {
  const runtime = await getPythonRuntime()
  const PROBLEM = { endpoints: [{ method: 'POST', path: '/o', called_by: ['c'], response: { status: 200, body: { type: 'object', fields: {} } } }], callers: [{ id: 'c', name: 'C' }] }
  const server = 'from katta import APIRouter, timeseries\nrouter = APIRouter()\nts = timeseries("t")\n\n@router.post("/o")\ndef o():\n    return {}\n'
  const build = (arrows, text) => buildDesign({ canvas: { parts: [{ id: 'client_1', kind: 'client', caller: 'c' }, { id: 'a', kind: 'server', file: 'a.py' }, { id: 't', kind: 'time-series-database', file: 't.yaml', sizes: { nodes: 2 } }], arrows }, files: { 'a.py': server, 't.yaml': text }, problem: PROBLEM, runtime, latency: loadLatencyTable(), seed: 1 })
  assert.match(checkWiring(await build([{ from: 'client_1', to: 'a' }], FILE)).errors[0].message, /needs an arrow from a to t/)
  assert.deepEqual(checkWiring(await build([{ from: 'client_1', to: 'a' }, { from: 'a', to: 't' }], FILE)).errors, [])
  assert.match((await build([{ from: 'client_1', to: 'a' }], 'buckets:\n  m: {retention: soon}\n')).errors[0].message, /retention/)
  const { lines } = drawingNotes({ parts: [{ stem: 't', block: 'time-series-database', name: 't' }], arrows: [], endpoints: [] }).of('t')
  const out = await run(['return 1'], [RUN], lines.filter((l) => l.startsWith('  ')).map((l) => l.slice(2)).join('\n'))
  assert.equal(out.result.ok, true, JSON.stringify(out.result.violations))
})
