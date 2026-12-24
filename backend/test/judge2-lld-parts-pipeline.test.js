// tests: the data pipeline part (L16b): a stream or a bucket is transformed, windowed and written; at least once across
// a failed write and a killed copy; wiring. Why one test per promise: these are what a design draws a pipeline for.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, pipelinePart, streamPart, blobPart, cachePart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { checkWiring } = require('../judge2/lld/wiring/wiring')

before(async () => { await getPythonRuntime() })

const RUN = { module: 'app', function: 'handle' }
const READ = { module: 'app', function: 'read' }
const later = (ms) => ({ advance_ms: ms })
const APP = 'from katta import stream, redis\nevents = stream("events")\ncache = redis("out")\ndef handle():\n    for i in range(5):\n        events.send(key="a", value=str(i)).get()\ndef read():\n    return [cache.get("sum"), cache.get("windows")]\n'
const JOB = 'from katta import redis\ncache = redis("out")\nWINDOW_SECONDS = 10\ndef transform(record):\n    n = int(record.value)\n    return None if n == 0 else n\ndef write(window_start, rows):\n    cache.incr("windows")\n    cache.set("sum", str(sum(rows)))\n'
const run = (calls, job = JOB) => runWorld({ code: APP, extraFiles: { 'job.py': job }, calls, parts: [streamPart('events', 'topics:\n  events: {}\n'), pipelinePart('job', 'events'), cachePart('out')] })
const results = (out) => out.traces.filter(Boolean)

test('records are transformed and written once a window', async () => {
  const out = await run([RUN, later(5_000), READ, later(15_000), READ])
  assert.equal(out.result.ok, true, JSON.stringify(out.result.violations))
  const reads = results(out).map((t) => t.response).filter(Array.isArray)
  assert.deepEqual(reads, [[null, null], ['10', '1']])
})

// Why: a write that fails once must not lose the window
test('a failed write is made again from the stream', async () => {
  const job = JOB.replace('    cache.incr("windows")', '    if cache.incr("tries") == 1:\n        raise ValueError("no")\n    cache.incr("windows")')
  const out = await run([RUN, later(40_000), READ], job)
  assert.deepEqual(results(out).map((t) => t.response).filter(Array.isArray), [['10', '1']])
})

// Why: a killed copy had committed nothing, so the new one reads the window's records again
test('a restart loses nothing', async () => {
  const out = await run([RUN, later(2_000), { actions: [{ part: 'job', action: 'kill' }, { part: 'job', action: 'restart' }] }, later(30_000), READ])
  assert.deepEqual(results(out).map((t) => t.response).filter(Array.isArray), [['10', '1']])
})

test('new objects of a bucket are read once', async () => {
  const app = 'from katta import blob, redis\nfiles = blob("in-files")\ncache = redis("out")\ndef handle():\n    files.put_object(Bucket="in-files", Key="a", Body=b"3")\ndef read():\n    return [cache.get("total")]\n'
  const job = 'from katta import redis\ncache = redis("out")\nWINDOW_SECONDS = 5\ndef transform(record):\n    return int(record["Body"])\ndef write(window_start, rows):\n    cache.incrby("total", sum(rows))\n'
  const out = await runWorld({ code: app, extraFiles: { 'job.py': job }, calls: [RUN, later(20_000), later(20_000), READ], parts: [blobPart('store', 'buckets:\n  in-files: {}\n'), pipelinePart('job', 'store'), cachePart('out')] })
  assert.equal(out.result.ok, true, JSON.stringify(out.result.violations))
  assert.deepEqual(results(out).map((t) => t.response).filter(Array.isArray), [['3']])
})

// Why: the source is drawn as an arrow, and a queue is not a source of a pipeline
test('wiring: the source needs its arrow, a queue is refused, and both functions are needed', async () => {
  const runtime = await getPythonRuntime()
  const build = (arrows, job, source = 'events') => buildDesign({ canvas: { parts: [{ id: source, kind: source === 'events' ? 'event-stream' : 'queue', file: `${source}.yaml` }, { id: 'job', kind: 'data-pipeline', file: 'job.py', settings: { source } }], arrows }, files: { 'job.py': job, [`${source}.yaml`]: source === 'events' ? 'topics:\n  events: {}\n' : 'queues:\n  q: {}\n' }, problem: null, runtime, latency: loadLatencyTable(), seed: 1 })
  const job = 'def transform(record):\n    return record\ndef write(window_start, rows):\n    pass\n'
  assert.match(checkWiring(await build([], job)).errors[0].message, /needs an arrow from events to job/)
  assert.deepEqual(checkWiring(await build([{ from: 'events', to: 'job' }], job)).errors, [])
  assert.match((await build([{ from: 'events', to: 'job' }], 'def transform(record):\n    return 1\n')).errors[0].message, /write/)
  const queue = await build([{ from: 'q', to: 'job' }], job, 'q')
  assert.match(JSON.stringify([queue.errors, checkWiring(queue).errors]), /reads a queue or an event stream|event stream or a bucket|not a queue/)
})


// Why: a slowed copy must write later for a bucket too, as it does for a stream
test('a slow copy writes a bucket\'s window later', async () => {
  const app = 'from katta import blob, redis\nfiles = blob("in-files")\ncache = redis("out")\ndef handle():\n    files.put_object(Bucket="in-files", Key="a", Body=b"3")\ndef read():\n    return [cache.get("total")]\n'
  const job = 'from katta import redis\ncache = redis("out")\nWINDOW_SECONDS = 5\ndef transform(record):\n    return int(record["Body"])\ndef write(window_start, rows):\n    cache.incrby("total", sum(rows))\n'
  const slow = { actions: [{ part: 'job', action: 'slow', args: { extra_ms: 60_000 } }] }
  const out = await runWorld({ code: app, extraFiles: { 'job.py': job }, calls: [slow, RUN, later(20_000), READ, later(60_000), READ], parts: [blobPart('store', 'buckets:\n  in-files: {}\n'), pipelinePart('job', 'store'), cachePart('out')] })
  assert.equal(out.result.ok, true, JSON.stringify(out.result.violations))
  assert.deepEqual(results(out).map((t) => t.response).filter(Array.isArray), [[null], ['3']])
})
