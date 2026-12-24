// tests: the notification part and `notify(name)` (L16b): sends, batch, per-recipient failures, rate limit, faults,
// wiring, the starting file and the test steps delivered and unreachable.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, notificationPart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { checkWiring } = require('../judge2/lld/wiring/wiring')
const { normalizeRow, firstFailure } = require('../judge2/lld/tests/steps')
const { resolveFaults } = require('../judge2/lld/faults')
const { drawingNotes } = require('../judge2/lld/notes')

before(async () => { await getPythonRuntime() })

const RUN = { module: 'app', function: 'handle' }
const read = (to) => ({ actions: [{ part: 'mail', action: 'delivered', args: { to } }] })
const run = (body, calls = [RUN], text = '') => runWorld({ code: `from katta import notify, ClientError\nn = notify("mail")\ndef handle():\n${body.map((l) => `    ${l}`).join('\n')}\n`, parts: [notificationPart('mail', text)], calls })

// Why: the address gets exactly what was sent, and the sender gets an id for it
test('send and batch: ids come back, the recipients get the messages, a bad one fails alone', async () => {
  const out = await run(['a = n.send_email("a@x.io", "Hi", "text")["MessageId"]',
    'got = n.send_batch([{"channel": "sms", "to": "+919900000000", "body": "s"}, {"channel": "email", "to": "nope", "subject": "x", "body": "y"}, {"channel": "push", "to": "tok", "body": "p"}])',
    'return [len(a), [e["Id"] for e in got["Successful"]], [(e["Id"], e["Code"]) for e in got["Failed"]]]'], [RUN, read('a@x.io'), read('tok'), read('a@x.io')])
  assert.equal(out.trace.error, null, out.trace.error?.message)
  assert.deepEqual(out.trace.response, [16, ['0', '2'], [['1', 'InvalidParameter']]])
  assert.deepEqual(out.result.action_results.map((a) => a.result), [[{ channel: 'email', body: 'text', subject: 'Hi' }], [{ channel: 'push', body: 'p' }], []])
})

// Why: the provider's quota is what a design that sends in a loop runs into; it resets the next second
test('over the channel rate is Throttling, an unreachable address is EndpointDisabled, a batch holds 50', async () => {
  const code = ['codes = []', 'for i in range(21):', '    try:', '        n.send_sms("+919900000000", "x")', '    except ClientError as e:', '        codes.append(e.response["Error"]["Code"])',
    'for bad in (lambda: n.send_email("gone@x.io", "s", "b"), lambda: n.send_batch([{"channel": "sms", "to": "+919900000001", "body": "x"}] * 51)):', '    try:', '        bad()', '    except ClientError as e:', '        codes.append(e.response["Error"]["Code"])', 'return codes']
  const out = await run(code, [{ actions: [{ part: 'mail', action: 'unreachable', args: { to: 'gone@x.io' } }] }, RUN])
  assert.deepEqual(out.trace.response, ['Throttling', 'EndpointDisabled', 'TooManyEntriesInBatchRequest'])
  const low = await run(code.slice(0, 6).concat('return len(codes)'), [RUN], 'rate_limit_per_s: {sms: 2}\n')
  assert.equal(low.trace.response, 19)
})

// Why: down and slow raise what boto3 raises, and nothing is delivered
test('down and slow', async () => {
  for (const [action, args, kind] of [['kill', {}, 'EndpointConnectionError'], ['slow', { extra_ms: 70000 }, 'ReadTimeoutError']]) {
    const out = await run(['n.send_sms("+919900000000", "x")'], [{ actions: [{ part: 'mail', action, args }] }, RUN, read('+919900000000')])
    assert.equal(out.traces[0].error.kind, kind)
    assert.deepEqual(out.result.action_results.at(-1).result, [])
  }
})

const ENDPOINTS = [{ method: 'POST', path: '/orders', segments: ['orders'] }]
const PROBLEM = { endpoints: [{ method: 'POST', path: '/orders', called_by: ['c'], response: { status: 200, body: { type: 'object', fields: {} } } }], callers: [{ id: 'c', name: 'C' }] }
const SERVER = 'from katta import APIRouter, notify\nrouter = APIRouter()\nmail = notify("mail")\n\n@router.post("/orders")\ndef order():\n    mail.send_email("a@x.io", "Order", "placed")\n    return {}\n'

// Why: the arrow is checked as for every part, and the steps judge the real executor's answers
test('wiring and the steps delivered and unreachable', async () => {
  const design = (arrows) => ({ canvas: { parts: [{ id: 'client_1', kind: 'client', caller: 'c' }, { id: 'a', kind: 'server', file: 'a.py' }, { id: 'mail', kind: 'notification', file: 'mail.yaml' }], arrows }, files: { 'a.py': SERVER, 'mail.yaml': '' }, problem: PROBLEM })
  const runtime = await getPythonRuntime()
  const build = (d) => buildDesign({ ...d, runtime, latency: loadLatencyTable(), seed: 1 })
  const no = await build(design([{ from: 'client_1', to: 'a' }]))
  assert.match(checkWiring(no).errors[0].message, /needs an arrow from a to mail/)
  const built = await build(design([{ from: 'client_1', to: 'a' }, { from: 'a', to: 'mail' }]))
  assert.deepEqual(checkWiring(built).errors, [])
  const python = Object.fromEntries(Object.entries(built.workspace.python).map(([p, m]) => [p, m.source]))
  const judge = (steps) => {
    const row = normalizeRow({ id: 'L-S-mail-01', title: 't', why: 'w', kind: 'example', catches: [], steps }, { endpoints: ENDPOINTS, visibility: 'visible' })
    const out = runtime.runTest({ seed: 1, files: python, parts: built.parts, latency: loadLatencyTable(), frontdoor: built.frontdoor, steps: resolveFaults(row.python, built.parts) })
    return firstFailure(row, out.steps, out.bindings, out.stopped)
  }
  const order = { send: 'POST /orders', expect: { status: 200 } }
  assert.equal(judge([order, { delivered: { to: 'a@x.io', messages: [{ subject: 'Order' }] } }]), null)
  assert.match(judge([order, order, { delivered: { to: 'a@x.io', messages: [{}] } }]).reason, /got 2 messages/)
  assert.match(judge([{ unreachable: { to: 'a@x.io' } }, order]).reason, /status 500/)
})

test('the starting file builds', async () => {
  const { lines } = drawingNotes({ parts: [{ stem: 'mail', block: 'notification', name: 'mail' }], arrows: [], endpoints: [] }).of('mail')
  const out = await run(['return 1'], [RUN], lines.filter((l) => l.startsWith('  ')).map((l) => l.slice(2)).join('\n'))
  assert.equal(out.result.ok, true, JSON.stringify(out.result.violations))
})
