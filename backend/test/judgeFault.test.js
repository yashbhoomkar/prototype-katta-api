// Tests of the `fail` fault (JUDGE.md 5.3.1): a store or a cache that raises inside the reader's own code, while a request runs.
// Why they run real Python: the point is that the exception reaches the reader's `except`, so a retry or a fallback is really run.
const test = require('node:test')
const assert = require('node:assert/strict')
const { judge } = require('./judgeKit')

const ORDERS_DB = 'from katta import Table, key\nclass Orders(Table):\n    id: str = key()\n    total: int\n'
const CACHE = 'from katta import Cache\ncache = Cache(ttl_seconds=60, eviction="lru", max_items=10)\n'
const PARTS = [
  { name: 'svc', kind: 'service' },
  { name: 'orders_db', kind: 'store', store: 'sql-database' },
  { name: 'menu_cache', kind: 'cache' },
  { name: 'other_cache', kind: 'cache' }
]
const FILES = { 'orders_db.py': ORDERS_DB, 'menu_cache.py': CACHE, 'other_cache.py': CACHE }

// one scenario against one service file and the shared store and caches, so each test states only its code and its steps
const run = async (source, steps, extra = {}) => {
  const r = await judge({ files: { 'svc.py': source, ...FILES }, parts: PARTS, scenarios: [{ id: 's', steps }], ...extra })
  assert.equal(r.internalError, null, 'no bug in the harness itself')
  return r.stage === 'compile' ? r : r.scenarios[0]
}

// reads through the cache and falls back to the store, as a reader who handles the failure would write it
const SAFE = `
from katta import cache, db, Unavailable, Timeout, KattaError
def read(k):
    try:
        v = cache("menu_cache").get(k)
    except (Unavailable, Timeout):
        v = None
    if v is None:
        row = db("orders_db").Orders.get(k)
        v = row["total"] if row else 0
    return v
def read_plain(k):
    return cache("menu_cache").get(k)
def which(k):
    try:
        cache("menu_cache").get(k)
        return "fine"
    except Timeout:
        return "timeout"
    except Unavailable:
        return "unavailable"
def base(k):
    try:
        cache("menu_cache").get(k)
    except KattaError as e:
        return type(e).__name__
    return "none"
def put(k, v):
    db("orders_db").Orders.insert({"id": k, "total": v})
    return v
`

test('an error fault raises Unavailable in the reader\'s code, and a timeout raises Timeout; both are a KattaError', async () => {
  const sc = await run(SAFE, [
    { fault: { fail: 'menu_cache', with: 'error' } },
    { call: 'which', args: ['a'] },
    { fault: { fail: 'menu_cache', with: 'timeout' } },
    { call: 'which', args: ['a'] },
    { fault: { fail: 'menu_cache', with: 'error' } },
    { call: 'base', args: ['a'] },
    { call: 'which', args: ['a'] }
  ])
  assert.equal(sc.status, 'completed')
  assert.deepEqual([sc.steps[1].value, sc.steps[3].value, sc.steps[5].value, sc.steps[6].value], ['unavailable', 'timeout', 'Unavailable', 'fine'])
})

test('the step result names the call that failed, and a timeout adds its wait to the request', async () => {
  const sc = await run(SAFE, [{ fault: { fail: 'menu_cache', with: 'timeout' } }, { call: 'which', args: ['a'] }, { call: 'which', args: ['a'] }])
  assert.deepEqual(sc.steps[1].fault, { part: 'menu_cache', with: 'timeout', call: 'cache.get', n: 1 })
  assert.equal(sc.steps[1].timeMs, 250)
  assert.equal(sc.steps[2].fault, undefined, 'the fault was used up by the first request')
  assert.equal(sc.steps[2].timeMs, undefined)
  const err = await run(SAFE, [{ fault: { fail: 'orders_db', with: 'error' } }, { call: 'put', args: ['o1', 5] }, { expect: { error: '$any' } }])
  assert.equal(err.steps[1].fault.call, 'db.Orders.insert')
  assert.equal(err.steps[1].timeMs, undefined, 'an error is reported at once')
})

test('calls counts the next N calls to that part, and defaults to 1', async () => {
  const sc = await run(SAFE, [
    { fault: { fail: 'menu_cache', with: 'error', calls: 3 } },
    { call: 'which', args: ['a'] },
    { call: 'which', args: ['a'] },
    { call: 'which', args: ['a'] },
    { call: 'which', args: ['a'] }
  ])
  assert.deepEqual(sc.steps.slice(1).map((s) => s.value), ['unavailable', 'unavailable', 'unavailable', 'fine'])
  assert.equal(sc.steps[3].fault.n, 3)
  assert.equal(sc.steps[4].fault, undefined)
})

test('faults are counted per part: a call to another part does not use one up', async () => {
  const sc = await run(SAFE, [
    { fault: { fail: 'menu_cache', with: 'error' } },
    { call: 'put', args: ['o1', 5] },
    { call: 'which', args: ['a'] }
  ])
  assert.equal(sc.steps[1].fault, undefined)
  assert.equal(sc.steps[2].value, 'unavailable')
})

test('$cache and $store mean the first cache or store a call reaches, found when the call happens', async () => {
  const src = `
from katta import cache, db, Unavailable
def two(k):
    out = []
    for name in ("other_cache", "menu_cache"):
        try:
            cache(name).get(k)
            out.append("fine")
        except Unavailable:
            out.append("down")
    return out
def store(k):
    try:
        db("orders_db").Orders.get(k)
        return "fine"
    except Unavailable:
        return "down"
`
  const sc = await run(src, [{ fault: { fail: '$cache', with: 'error' } }, { call: 'two', args: ['a'] }, { call: 'two', args: ['a'] }, { fault: { fail: '$store', with: 'error' } }, { call: 'store', args: ['a'] }, { call: 'store', args: ['a'] }])
  // other_cache is the first cache the request touches, so it is the one that fails, and only once
  assert.deepEqual(sc.steps[1].value, ['down', 'fine'])
  assert.equal(sc.steps[1].fault.part, 'other_cache')
  assert.deepEqual(sc.steps[2].value, ['fine', 'fine'])
  assert.deepEqual([sc.steps[4].value, sc.steps[5].value], ['down', 'fine'])
})

test('a fault is gone when the scenario ends', async () => {
  const r = await judge({
    files: { 'svc.py': SAFE, ...FILES },
    parts: PARTS,
    scenarios: [
      { id: 'a', steps: [{ fault: { fail: 'menu_cache', with: 'error', calls: 5 } }] },
      { id: 'b', steps: [{ call: 'which', args: ['a'] }] }
    ]
  })
  assert.equal(r.scenarios[1].steps[0].value, 'fine')
})

test('a call that is not handled ends the request: the step fails and carries the fault', async () => {
  const sc = await run(SAFE, [{ fault: { fail: 'menu_cache', with: 'timeout' } }, { call: 'read_plain', args: ['a'] }])
  assert.equal(sc.status, 'runtime_error')
  assert.equal(sc.error.type, 'Timeout')
  assert.equal(sc.steps[1].fault.part, 'menu_cache')
})

test('a design that handles the failure and reads the store gives the right answer', async () => {
  const sc = await run(SAFE, [{ call: 'put', args: ['o1', 5] }, { fault: { fail: '$cache', with: 'timeout' } }, { call: 'read', args: ['o1'] }, { expect: 5 }])
  assert.equal(sc.status, 'completed', JSON.stringify(sc.error))
})

test('an expected error may be an uncaught exception, but only right after a call that was made to fail, and only for {error: "$any"}', async () => {
  const hit = await run(SAFE, [{ fault: { fail: 'menu_cache', with: 'error' } }, { call: 'read_plain', args: ['a'] }, { expect: { error: '$any' } }, { call: 'which', args: ['a'] }, { expect: 'fine' }])
  assert.equal(hit.status, 'completed', JSON.stringify(hit.error))
  // no fault was scripted, so the exception is the reader's own failure
  const none = await run('def boom():\n    raise ValueError("x")\n', [{ call: 'boom' }, { expect: { error: '$any' } }])
  assert.equal(none.status, 'runtime_error')
  // a fault was scripted but the exception is not what the test said it expected
  const other = await run(SAFE, [{ fault: { fail: 'menu_cache', with: 'error' } }, { call: 'read_plain', args: ['a'] }, { expect: { error: 'not_found' } }])
  assert.equal(other.status, 'runtime_error')
})

test('a wrong answer after a failure says which part failed, in plain words', async () => {
  const sc = await run(SAFE, [{ call: 'put', args: ['o1', 5] }, { fault: { fail: 'menu_cache', with: 'timeout' } }, { call: 'read', args: ['o1'] }, { expect: 6 }])
  assert.equal(sc.status, 'wrong_answer')
  assert.match(sc.error.message, /^while menu_cache timed out on cache\.get, /)
  assert.equal(sc.steps[3].fault.part, 'menu_cache')
})

test('a fault that names no store or cache, or is badly written, is a harness error and not a pass', async () => {
  const none = await run(SAFE, [{ fault: { fail: 'svc', with: 'error' } }])
  assert.equal(none.status, 'harness')
  assert.match(none.error.message, /no store or cache called svc/)
  const bad = await run(SAFE, [{ fault: { fail: '$cache', with: 'slow' } }])
  assert.equal(bad.status, 'harness')
})

test('a run that was made to fail is left out of the profile of what a function costs', async () => {
  const sc = await run(SAFE, [{ call: 'read', args: ['a'] }, { fault: { fail: '$cache', with: 'error' } }, { call: 'read', args: ['a'] }])
  assert.equal(sc.runs.length, 2)
  assert.deepEqual(sc.runs.map((r) => !!r.faulted), [false, true])
})

// Intent: a call that a correct design may or may not fail (one that retries inside) is accepted either way with { error: "$any", orOk: true }, and a name given to it
// is checked later only when there was a result
test('orOk accepts an error or a result, and a later reference to the call is checked only when it had a result', async () => {
  const src = `
from katta import db, Unavailable
def put(k, v, retry):
    try:
        db("orders_db").Orders.insert({"id": k, "total": v})
    except Unavailable:
        if not retry:
            raise
        db("orders_db").Orders.insert({"id": k, "total": v})
    return {"id": k, "total": v}
`
  const steps = (retry) => [
    { fault: { fail: 'orders_db', with: 'error' } },
    { call: 'put', args: ['a', 5, retry], as: 'f' },
    { expect: { error: '$any', orOk: true } },
    { call: 'put', args: ['b', 5, true], as: 'l' },
    { expect: { total: '$f.total' } }
  ]
  assert.equal((await run(src, steps(true))).status, 'completed', 'a result: $f.total is 5 and so is the next')
  assert.equal((await run(src, steps(false))).status, 'completed', 'an error: $f stands for no result')
  const wrong = steps(true)
  wrong[4] = { expect: { total: '$f.total' } }
  wrong[3] = { call: 'put', args: ['b', 6, true], as: 'l' }
  assert.equal((await run(src, wrong)).status, 'wrong_answer', 'a result that differs from the first is still caught')
})
