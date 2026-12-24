// tests: the realtime gateway part and `realtime(name)` (L16b), its limits, faults, wiring, start file and the test
// steps a user's app takes (connect, disconnect, received).
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, realtimePart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { checkWiring } = require('../judge2/lld/wiring/wiring')
const { canvasFromDrawing } = require('../judge2/lld/submit/drawing')
const { normalizeRow, firstFailure } = require('../judge2/lld/tests/steps')
const { resolveFaults } = require('../judge2/lld/faults')
const { drawingNotes } = require('../judge2/lld/notes')

before(async () => { await getPythonRuntime() })

const gateway = (text, sizes) => ({ ...realtimePart('ws', text), ...(sizes && { sizes }) })
const connect = (id, extra = {}) => ({ actions: [{ part: 'ws', action: 'connect', args: { id, ...extra } }] })
const read = (id) => ({ actions: [{ part: 'ws', action: 'received', args: { id } }] })
const RUN = { module: 'app', function: 'handle' }
const run = (body, calls, part = gateway()) => runWorld({ code: `from katta import realtime, ClientError\nws = realtime("ws")\ndef handle():\n${body.map((l) => `    ${l}`).join('\n')}\n`, parts: [part], calls })

// Why: the promise a design is built on: each send reaches who it names, once, and a connection that left misses it
test('send to a connection, group, user and all; a gone connection gets nothing and raises nothing', async () => {
  const out = await run(['ws.add_connection_to_group("room", "c1")', 'ws.send_to_connection("c1", "a")', 'ws.send_to_group("room", {"n": 1})',
    'ws.send_to_user("asha", "u")', 'ws.send_to_all("all")', 'ws.send_to_connection("gone", "x")', 'return [ws.connection_exists("c1"), ws.connection_exists("gone")]'],
  [connect('c1'), connect('c2', { user: 'asha' }), RUN, read('c1'), read('c2'), read('c1')])
  assert.equal(out.trace.error, null, out.trace.error?.message)
  assert.deepEqual(out.trace.response, [true, false])
  assert.deepEqual(out.result.action_results.slice(2).map((a) => a.result), [['a', { n: 1 }, 'all'], ['u', 'all'], []])
})

// Why: one unit holds 1,000 connections and one message 128 KB; the canvas's nodes add units
test('one unit refuses the 1,001st connection and an oversized message', async () => {
  const fill = Array.from({ length: 1001 }, (_, i) => connect(`c${i}`))
  const one = await run(['return 1'], fill)
  assert.deepEqual(one.result.action_results.at(-1).result, { connected: false })
  const two = await run(['return 1'], fill, gateway('', { nodes: 2 }))
  assert.deepEqual(two.result.action_results.at(-1).result, { connected: true })
  const big = await run(['try:', '    ws.send_to_all("x" * 131073)', 'except ClientError as e:', '    return e.response["Error"]["Code"]'], [RUN])
  assert.equal(big.trace.response, 'PayloadTooLargeException')
})

// Why: a gateway that is down refuses the call and loses its sockets, as a restarted one does
test('down: the send fails and the connections are gone afterwards', async () => {
  const out = await run(['ws.send_to_all("x")'], [connect('c1'), { actions: [{ part: 'ws', action: 'kill' }] }, RUN, { actions: [{ part: 'ws', action: 'restart' }] }, read('c1')])
  assert.equal(out.traces[0].error.kind, 'EndpointConnectionError')
  assert.deepEqual(out.result.action_results.at(-1).result, [])
})

const PROBLEM = { endpoints: [{ method: 'POST', path: '/rooms', called_by: ['c'], response: { status: 200, body: { type: 'object', fields: {} } } }], callers: [{ id: 'c', name: 'C' }] }
const SERVER = 'from katta import APIRouter, realtime\nrouter = APIRouter()\nws = realtime("ws")\n\n@router.post("/rooms")\ndef join():\n    ws.add_connection_to_group("room", "c1")\n    ws.send_to_group("room", {"joined": "c1"})\n    return {}\n'
const design = (arrows) => ({ canvas: { parts: [{ id: 'client_1', kind: 'client', caller: 'c' }, { id: 'a', kind: 'server', file: 'a.py' }, { id: 'ws', kind: 'realtime-gateway', file: 'ws.yaml' }], arrows }, files: { 'a.py': SERVER, 'ws.yaml': '' }, problem: PROBLEM })
const build = async (d) => buildDesign({ ...d, runtime: await getPythonRuntime(), latency: loadLatencyTable(), seed: 1 })

// Why: a client has a socket to the gateway beside its requests to a server, which must not read as two entries
test('a client arrow to the gateway is not a second entry, and a send needs its arrow', async () => {
  const arrows = [{ from: 'client_1', to: 'a' }, { from: 'client_1', to: 'ws' }, { from: 'a', to: 'ws' }]
  const ok = await build(design(arrows))
  assert.deepEqual(checkWiring(ok).errors, [])
  const no = await build(design(arrows.slice(0, 2)))
  assert.match(checkWiring(no).errors[0].message, /needs an arrow from a to ws/)
  const drawn = canvasFromDrawing({ drawing: { parts: [{ id: 'u', kind: 'client', caller: 'c' }, { id: 's', kind: 'server' }, { id: 'g', kind: 'realtime-gateway', sizes: { nodes: 2 } }], arrows: [{ from: 'u', to: 's' }, { from: 'u', to: 'g' }] }, names: { s: 'a', g: 'ws' }, blockOf: () => null })
  assert.equal(drawn.error, undefined)
  assert.equal(drawn.canvas.parts.find((p) => p.id === 'ws').file, 'ws.yaml')
})

// Why: the test language's three steps, run through the real executor and judged by the real judge
test('the steps connect, received and disconnect judge a design', async () => {
  const d = design([{ from: 'client_1', to: 'a' }, { from: 'a', to: 'ws' }])
  const built = await build(d)
  const runtime = await getPythonRuntime()
  const python = Object.fromEntries(Object.entries(built.workspace.python).map(([p, m]) => [p, m.source]))
  const judge = (steps) => {
    const row = normalizeRow({ id: 'L-S-ws-01', title: 't', why: 'w', kind: 'example', catches: [], steps }, { endpoints: [{ method: 'POST', path: '/rooms', segments: ['rooms'] }], visibility: 'visible' })
    const out = runtime.runTest({ seed: 1, files: python, parts: built.parts, latency: loadLatencyTable(), frontdoor: built.frontdoor, steps: resolveFaults(row.python, built.parts) })
    return firstFailure(row, out.steps, out.bindings, out.stopped)
  }
  const join = { send: 'POST /rooms', expect: { status: 200 } }
  assert.equal(judge([{ connect: { id: 'c1' } }, join, { received: { id: 'c1', messages: [{ joined: 'c1' }] } }]), null)
  assert.match(judge([{ connect: { id: 'c1' } }, join, { received: { id: 'c1', messages: [] } }]).reason, /got 1 messages/)
  assert.equal(judge([{ connect: { id: 'c1' } }, { disconnect: { id: 'c1' } }, { received: { id: 'c1', messages: [] } }]), null)
})

// Why: the file a part starts with must build, and its note's calls are run by the notes test
test('the starting file builds', async () => {
  const { lines } = drawingNotes({ parts: [{ stem: 'ws', block: 'realtime-gateway', name: 'ws' }], arrows: [], endpoints: [] }).of('ws')
  const text = lines.filter((l) => l.startsWith('  ')).map((l) => l.slice(2)).join('\n')
  const out = await runWorld({ code: 'def handle():\n    return 1\n', parts: [gateway(text)] })
  assert.equal(out.result.ok, true, JSON.stringify(out.result.violations))
})
