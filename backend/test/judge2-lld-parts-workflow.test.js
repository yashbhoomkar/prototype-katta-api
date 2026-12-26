// tests: the workflow part and `workflow(name)` (L16b): unique names, tasks on a function, retries with backoff, wait,
// Catch, history, restarts, the file checks, wiring and the starting file.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, workflowPart, queuePart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { checkWiring } = require('../judge2/lld/wiring/wiring')
const { drawingNotes } = require('../judge2/lld/notes')

before(async () => { await getPythonRuntime() })

const FILE = 'StartAt: Send\nStates:\n  Send: {Type: Task, Resource: jobs, ResultPath: $.sent, Next: Pause}\n  Pause: {Type: Wait, Seconds: 60, Next: Done}\n  Done: {Type: Succeed}\n'
const parts = () => [workflowPart('flow', FILE), queuePart('jobs', 'queues:\n  jobs: {}\n')]
const head = 'from katta import workflow, queue, ClientError\nwf = workflow("flow")\narn = "arn:aws:states:sim:000000000000:execution:flow:o1"\n'
const call = (fn) => ({ module: 'app', function: fn })
const status = 'def status():\n    d = wf.describe_execution(executionArn=arn)\n    return [d["status"], d.get("output")]\n'
const start = 'def start():\n    return wf.start_execution(name="o1", input=\'{"id": 1}\')["executionArn"]\n'

// Why: the promise of a workflow: one run per name, each step once, the wait kept on the clock, all of it recorded
test('start is idempotent by name; a task, a wait and the history', async () => {
  const code = `${head}${start}${status}def again():\n    try:\n        wf.start_execution(name="o1", input='{}')\n    except ClientError as e:\n        return e.response["Error"]["Code"]\ndef events():\n    return [e["type"] for e in wf.get_execution_history(executionArn=arn)["events"]]\ndef got():\n    return [m["Body"] for m in queue("jobs").receive_message(MaxNumberOfMessages=10).get("Messages", [])]\n`
  const out = await runWorld({ code, parts: parts(), calls: [call('start'), call('start'), call('again'), { advance_ms: 1000 }, call('status'), { actions: [{ part: 'flow', action: 'kill' }] }, { advance_ms: 120000 }, { actions: [{ part: 'flow', action: 'restart' }] }, { advance_ms: 1000 }, call('status'), call('events'), call('got')] })
  const [a, b, again, mid, end, events, got] = out.traces.map((t) => t.response)
  assert.equal(a, b)
  assert.equal(again, 'ExecutionAlreadyExists')
  assert.deepEqual(mid, ['RUNNING', null])
  assert.deepEqual(end, ['SUCCEEDED', '{"id":1,"sent":{"id":1}}'])
  assert.deepEqual(events, ['ExecutionStarted', 'TaskStateEntered', 'TaskScheduled', 'TaskSucceeded', 'TaskStateExited', 'WaitStateEntered', 'WaitStateExited', 'SucceedStateEntered', 'SucceedStateExited', 'ExecutionSucceeded'])
  assert.deepEqual(got, ['{"id":1}'])
})

// Why: a failing part is retried with growing waits, then Catch gets the error
test('a down task target: retries after 1 s and 2 s, then Catch', async () => {
  const file = 'StartAt: Send\nStates:\n  Send:\n    Type: Task\n    Resource: jobs\n    Retry: [{ErrorEquals: [States.ALL], IntervalSeconds: 1, MaxAttempts: 2, BackoffRate: 2}]\n    Catch: [{ErrorEquals: [States.ALL], Next: Gave}]\n    End: true\n  Gave: {Type: Pass, End: true}\n'
  const code = `${head}${start}${status}`
  const out = await runWorld({ code, parts: [workflowPart('flow', file), queuePart('jobs', 'queues:\n  jobs: {}\n')], calls: [{ actions: [{ part: 'jobs', action: 'kill' }] }, call('start'), { advance_ms: 2000 }, call('status'), { advance_ms: 3000 }, call('status')] })
  assert.equal(out.traces[1].response[0], 'RUNNING')
  assert.equal(out.traces[2].response[0], 'SUCCEEDED')
  assert.match(out.traces[2].response[1], /"Error":"ClientError"|"Error":"EndpointConnectionError"/)
})

// Why: what is not modelled must be refused at its line, never run wrongly
test('the file checks refuse other state types and unknown states', async () => {
  for (const [text, words] of [['StartAt: A\nStates:\n  A: {Type: Choice}\n', /Choice/], ['StartAt: B\nStates:\n  A: {Type: Succeed}\n', /StartAt/], ['StartAt: A\nStates:\n  A: {Type: Pass, Next: Z}\n', /not a state/]]) {
    const out = await runWorld({ code: 'def handle():\n    return 1\n', parts: [workflowPart('flow', text)] })
    assert.match(out.result.violations[0].message, words)
  }
})

const PROBLEM = { endpoints: [{ method: 'POST', path: '/orders', called_by: ['c'], response: { status: 200, body: { type: 'object', fields: {} } } }], callers: [{ id: 'c', name: 'C' }] }
const SERVER = 'from katta import APIRouter, workflow\nrouter = APIRouter()\nflow = workflow("flow")\n\n@router.post("/orders")\ndef order():\n    flow.start_execution(name="o1")\n    return {}\n'

// Why: a function is the usual task, and each arrow (to start, and to each task) is checked
test('a design: the function task runs with the input, and the arrows are needed', async () => {
  const flow = 'StartAt: Charge\nStates:\n  Charge: {Type: Task, Resource: charge, End: true}\n'
  const design = (arrows) => ({ canvas: { parts: [{ id: 'client_1', kind: 'client', caller: 'c' }, { id: 'a', kind: 'server', file: 'a.py' }, { id: 'flow', kind: 'workflow', file: 'flow.yaml' }, { id: 'charge', kind: 'function', file: 'charge.py' }], arrows }, files: { 'a.py': SERVER, 'flow.yaml': flow, 'charge.py': 'def handler(event, context=None):\n    return {"ok": True}\n' }, problem: PROBLEM })
  const runtime = await getPythonRuntime()
  const build = (d) => buildDesign({ ...d, runtime, latency: loadLatencyTable(), seed: 1 })
  const no = await build(design([{ from: 'client_1', to: 'a' }, { from: 'a', to: 'flow' }]))
  assert.match(checkWiring(no).errors[0].message, /needs an arrow from flow to charge/)
  const built = await build(design([{ from: 'client_1', to: 'a' }, { from: 'a', to: 'flow' }, { from: 'flow', to: 'charge' }]))
  assert.deepEqual(checkWiring(built).errors, [])
  const python = Object.fromEntries(Object.entries(built.workspace.python).map(([p, m]) => [p, m.source]))
  const out = runtime.runTest({ seed: 1, files: python, parts: built.parts, latency: loadLatencyTable(), frontdoor: built.frontdoor, steps: [{ send: { method: 'POST', path: '/orders', caller: 'c' } }, { advance_ms: 1000 }, { actions: [{ part: 'flow', action: 'snapshot' }], keep: true }] })
  assert.deepEqual(out.steps.at(-1).results[0].executions.o1, { status: 'SUCCEEDED', state: 'Charge', data: { ok: true } })
})

test('the starting file builds, with and without something to call', async () => {
  for (const target of [null, 'queue']) {
    const nodes = [{ stem: 'flow', block: 'workflow', name: 'flow' }, ...(target ? [{ stem: 'jobs', block: target, name: 'jobs' }] : [])]
    const { lines } = drawingNotes({ parts: nodes, arrows: target ? [{ from: 'flow', to: 'jobs' }] : [], endpoints: [] }).of('flow')
    const text = lines.filter((l) => l.startsWith('  ')).map((l) => l.slice(2)).join('\n')
    const out = await runWorld({ code: 'def handle():\n    return 1\n', parts: [workflowPart('flow', text), ...(target ? [queuePart('jobs', 'queues:\n  jobs: {}\n')] : [])] })
    assert.equal(out.result.ok, true, JSON.stringify(out.result.violations))
  }
})

// Why: a Catch with a ResultPath keeps the input beside the error, and States.TaskFailed covers every error but a timeout
test('Catch places the error at its ResultPath, and States.TaskFailed matches any task error but a timeout', async () => {
  const file = 'StartAt: Send\nStates:\n  Send:\n    Type: Task\n    Resource: jobs\n    Catch: [{ErrorEquals: [States.TaskFailed], ResultPath: $.error, Next: Gave}]\n    End: true\n  Gave: {Type: Pass, End: true}\n'
  const out = await runWorld({ code: `${head}${start}${status}`, parts: [workflowPart('flow', file), queuePart('jobs', 'queues:\n  jobs: {}\n')], calls: [{ actions: [{ part: 'jobs', action: 'kill' }] }, call('start'), { advance_ms: 2000 }, call('status')] })
  const [state, output] = out.traces[1].response
  assert.equal(state, 'SUCCEEDED')
  assert.equal(JSON.parse(output).id, 1)
  assert.ok(JSON.parse(output).error.Error)
  const runtime = await getPythonRuntime()
  const matched = runtime.evalTrusted('from katta.parts.workflow import _matches\n[_matches({"ErrorEquals": ["States.TaskFailed"]}, e) for e in ("States.Http.StatusCode", "ValueError", "States.Timeout")]')
  assert.deepEqual(matched, [true, true, false])
  const bad = await runWorld({ code: 'def handle():\n    pass\n', parts: [workflowPart('flow', file.replace('ResultPath: $.error', 'OutputPath: $'))] })
  assert.match(JSON.stringify(bad.result.violations), /OutputPath is not available in a Catch entry/)
})
