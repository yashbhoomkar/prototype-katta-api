// Tests of the in-memory parts of the judge (JUDGE.md 3.2, 5.3): stores, caches, the clock and ids, the mocks.
// Why they are plain JavaScript tests with no Python: these classes are shared by the browser and the server, so their
// behaviour is fixed here once, without the cost of starting Pyodide.
const test = require('node:test')
const assert = require('node:assert/strict')
const { Store, familyOf } = require('../judge/core/stores')
const { CacheState } = require('../judge/core/caches')
const { Clock, parseDuration } = require('../judge/core/clock')
const { IdGenerator } = require('../judge/core/ids')
const { createMock } = require('../judge/core/mocks')
const { SdkError } = require('../judge/core/errors')
const { limitMemoryMax } = require('../judge/runner/wasmLimits')

// a table like the one in JUDGE.md 3.2
const ORDERS = {
  name: 'Orders',
  key: 'id',
  indexes: ['customer_id'],
  unique: ['idempotency_key'],
  fields: [
    { name: 'id', type: 'str', hasDefault: false },
    { name: 'customer_id', type: 'str', hasDefault: false },
    { name: 'idempotency_key', type: 'str', hasDefault: false },
    { name: 'status', type: 'str', hasDefault: true, default: 'new' }
  ]
}
const row = (id, customer, idem) => ({ id, customer_id: customer, idempotency_key: idem })
const sqlStore = () => new Store('orders_db', 'sql-database', [ORDERS])
const thrown = (fn) => {
  try {
    fn()
  } catch (e) {
    return e
  }
  assert.fail('expected an error')
}

test('store kinds map to the three operation families of JUDGE.md 3.2', () => {
  for (const k of ['sql-database', 'document-database', 'graph-database']) assert.equal(familyOf(k), 'transactional')
  for (const k of ['wide-column-database', 'search-engine', 'time-series-database', 'vector-database', 'data-warehouse']) assert.equal(familyOf(k), 'basic')
  for (const k of ['key-value-store', 'object-storage']) assert.equal(familyOf(k), 'kv')
})

test('insert checks the declared fields, fills defaults and refuses a taken key or unique value', () => {
  const t = sqlStore().table('Orders')
  assert.equal(t.insert(row('o1', 'c1', 'k1')).value.status, 'new')
  assert.match(thrown(() => t.insert({ id: 'o2' })).message, /missing fields customer_id, idempotency_key/)
  assert.equal(thrown(() => t.insert(row('o1', 'c2', 'k2'))).cls, 'DuplicateKeyError')
  assert.match(thrown(() => t.insert(row('o3', 'c3', 'k1'))).message, /unique field Orders.idempotency_key/)
})

test('None on a unique field is "no value": any number of rows may have it, and find(None) still finds them', () => {
  // Regression: None was indexed like a value, so a second row without an idempotency key was a DuplicateKeyError
  const t = sqlStore().table('Orders')
  t.insert(row('o1', 'c1', null))
  t.insert(row('o2', 'c1', null))
  t.insert(row('o3', 'c2', 'k1'))
  assert.equal(thrown(() => t.insert(row('o4', 'c3', 'k1'))).cls, 'DuplicateKeyError', 'a real value is still unique')
  assert.deepEqual(t.find({ idempotency_key: null }).value.map((r) => r.id), ['o1', 'o2'], 'a search for None is a scan of rows, not a lookup of an index that has none')
  assert.equal(t.find({ idempotency_key: null, customer_id: 'c1' }).access, 'index', 'another index can still answer')
  t.update('o3', { idempotency_key: null })
  assert.equal(t.find({ idempotency_key: 'k1' }).value.length, 0, 'the old value left the index')
  t.update('o1', { idempotency_key: 'k1' })
  assert.equal(thrown(() => t.update('o2', { idempotency_key: 'k1' })).cls, 'DuplicateKeyError')
  t.delete('o2')
  assert.deepEqual(t.find({ idempotency_key: null }).value.map((r) => r.id), ['o3'])
})

test('stored rows are copies: changing what a read returned does not change the store', () => {
  const t = sqlStore().table('Orders')
  const input = row('o1', 'c1', 'k1')
  t.insert(input)
  input.customer_id = 'changed'
  const out = t.get('o1').value
  out.customer_id = 'changed too'
  assert.equal(t.get('o1').value.customer_id, 'c1')
})

test('find reports its access path: key, unique index, index or full scan (JUDGE.md 3.2, 5.4)', () => {
  const t = sqlStore().table('Orders')
  t.insert(row('o1', 'c1', 'k1'))
  t.insert(row('o2', 'c1', 'k2'))
  t.insert({ ...row('o3', 'c2', 'k3'), status: 'paid' })
  assert.equal(t.find({ id: 'o2' }).access, 'key')
  assert.equal(t.find({ idempotency_key: 'k3' }).access, 'unique')
  assert.deepEqual(t.find({ customer_id: 'c1' }).value.map((r) => r.id), ['o1', 'o2'])
  assert.equal(t.find({ customer_id: 'c1' }).access, 'index')
  const scan = t.find({ status: 'paid' })
  assert.equal(scan.access, 'scan')
  assert.deepEqual(scan.value.map((r) => r.id), ['o3'])
  assert.equal(t.find_one({ status: 'nothing' }).value, null)
  assert.match(thrown(() => t.find({ nope: 1 })).message, /has no field nope/)
})

test('update keeps the indexes right, update_if is a compare-and-set, delete removes the row', () => {
  const t = sqlStore().table('Orders')
  t.insert(row('o1', 'c1', 'k1'))
  t.update('o1', { customer_id: 'c9' })
  assert.deepEqual(t.find({ customer_id: 'c1' }).value, [])
  assert.equal(t.find({ customer_id: 'c9' }).value.length, 1)
  assert.equal(t.update_if('o1', { status: 'paid' }, { status: 'shipped' }).value, false)
  assert.equal(t.update_if('o1', { status: 'new' }, { status: 'paid' }).value, true)
  assert.equal(t.get('o1').value.status, 'paid')
  assert.equal(t.update('missing', { status: 'x' }).value, null)
  assert.match(thrown(() => t.update('o1', { id: 'other' })).message, /cannot be changed/)
  assert.equal(t.delete('o1').value, true)
  assert.equal(t.delete('o1').value, false)
  assert.equal(t.find({ customer_id: 'c9' }).value.length, 0)
})

test('a transaction rolls back every change on an exception, and an inner commit joins the outer one', () => {
  const s = sqlStore()
  const t = s.table('Orders')
  t.insert(row('o1', 'c1', 'k1'))
  s.begin()
  t.insert(row('o2', 'c2', 'k2'))
  t.update('o1', { status: 'paid' })
  t.delete('o1')
  s.rollback()
  assert.equal(t.get('o2').value, null)
  assert.equal(t.get('o1').value.status, 'new')
  assert.equal(t.find({ idempotency_key: 'k2' }).value.length, 0, 'the unique index is rolled back too')

  s.begin()
  s.begin()
  t.insert(row('o3', 'c3', 'k3'))
  s.commit() // inner
  assert.equal(t.get('o3').value.id, 'o3')
  s.rollback() // outer undoes the inner's work as well
  assert.equal(t.get('o3').value, null)

  s.begin()
  t.insert(row('o4', 'c4', 'k4'))
  s.commit()
  assert.equal(t.get('o4').value.id, 'o4')
})

test('a rollback undoes only the writes of the frame that opened the transaction, not another frame\'s committed writes', () => {
  // Why: `call` runs service B inside service A's transaction; B's insert is B's own (autocommitted), so A's rollback must keep it
  const s = sqlStore()
  const t = s.table('Orders')
  const A = { part: 'a' }
  const B = { part: 'b' }
  s.begin(A)
  s.as(A, () => t.insert(row('oa', 'c1', 'ka')))
  s.as(B, () => t.insert(row('ob', 'c2', 'kb'))) // B has no transaction: committed at once
  s.as(A, () => t.update('ob', { status: 'touched' })) // A changing B's row is A's write and is undone
  s.rollback(A)
  assert.equal(t.get('oa').value, null, "A's own insert is rolled back")
  assert.equal(t.get('ob').value.status, 'new', "A's update of B's row is rolled back")
  assert.equal(t.get('ob').value.id, 'ob', "B's committed insert stays")

  // B's own transaction inside A's: B's rollback undoes B's writes only, and B's commit does not join A's
  s.begin(A)
  s.as(A, () => t.insert(row('oa2', 'c3', 'ka2')))
  s.begin(B)
  s.as(B, () => t.insert(row('ob2', 'c4', 'kb2')))
  s.commit(B)
  s.as(A, () => t.insert(row('oa3', 'c5', 'ka3')))
  s.rollback(A)
  assert.equal(t.get('oa2').value, null)
  assert.equal(t.get('oa3').value, null)
  assert.equal(t.get('ob2').value.id, 'ob2', "B committed its own transaction, so A's rollback keeps it")

  s.begin(A)
  s.begin(B)
  s.as(B, () => t.insert(row('ob3', 'c6', 'kb3')))
  s.rollback(B)
  s.commit(A)
  assert.equal(t.get('ob3').value, null, "B's rollback undid B's insert")
})

test('a rollback skips what another frame has since deleted or changed, and never crashes on a missing row', () => {
  // Regression: the undo entries were blind. A inserts o1, B (called by A, no transaction of its own) deletes it, A raises:
  // the undo removed a row that was not there, _indexRemove(k, undefined) threw a TypeError, and the step ended as judge_failed
  const s = sqlStore()
  const t = s.table('Orders')
  const A = { part: 'a' }
  const B = { part: 'b' }
  s.begin(A)
  s.as(A, () => t.insert(row('o1', 'c1', 'k1')))
  s.as(B, () => t.delete('o1'))
  s.rollback(A) // must not throw
  assert.equal(t.get('o1').value, null, "B's delete stands")
  assert.equal(t.find({ customer_id: 'c1' }).value.length, 0, 'and the indexes agree with the rows')

  // the update variant: A inserts, B updates, A rolls back: B's committed update survives, and so does the row it changed
  s.begin(A)
  s.as(A, () => t.insert(row('o2', 'c2', 'k2')))
  s.as(B, () => t.update('o2', { status: 'paid' }))
  s.rollback(A)
  assert.equal(t.get('o2').value.status, 'paid', "B's update survives A's rollback")
  assert.equal(t.find({ idempotency_key: 'k2' }).value.length, 1, 'the unique index still finds it')

  // A updates a row, B deletes it and inserts the key again: A's inverse must not put the old row back over B's
  t.insert(row('o3', 'c3', 'k3'))
  s.begin(A)
  s.as(A, () => t.update('o3', { status: 'held' }))
  s.as(B, () => t.delete('o3'))
  s.as(B, () => t.insert(row('o3', 'c9', 'k9')))
  s.rollback(A)
  assert.equal(t.get('o3').value.customer_id, 'c9', "B's new row stands")
  assert.equal(t.find({ customer_id: 'c3' }).value.length, 0)

  // A deletes a row, B inserts the key again: A's inverse must not overwrite B's row either
  t.insert(row('o4', 'c4', 'k4'))
  s.begin(A)
  s.as(A, () => t.delete('o4'))
  s.as(B, () => t.insert(row('o4', 'c8', 'k8')))
  s.rollback(A)
  assert.equal(t.get('o4').value.customer_id, 'c8')

  // a rollback of one frame's own chain of writes still restores everything, newest first
  t.insert(row('o5', 'c5', 'k5'))
  s.begin(A)
  s.as(A, () => t.update('o5', { status: 'a' }))
  s.as(A, () => t.update('o5', { status: 'b' }))
  s.as(A, () => t.delete('o5'))
  s.rollback(A)
  assert.equal(t.get('o5').value.status, 'new')
})

test('a dict is one key whatever order its fields were written in: unique, find and cache keys', () => {
  // Regression: keyOf was JSON.stringify, so {city, zip} and {zip, city} were two keys: a unique dict field accepted the
  // duplicate, find() by an index missed the row, and a cache get missed the entry
  const def = { name: 'Places', key: 'id', indexes: [], unique: ['addr'], fields: [{ name: 'id', type: 'str', hasDefault: false }, { name: 'addr', type: 'dict', hasDefault: false }] }
  const t = new Store('places_db', 'sql-database', [def]).table('Places')
  t.insert({ id: 'p1', addr: { city: 'Pune', zip: '411001', geo: { lat: 1, lng: 2 } } })
  assert.equal(thrown(() => t.insert({ id: 'p2', addr: { zip: '411001', geo: { lng: 2, lat: 1 }, city: 'Pune' } })).cls, 'DuplicateKeyError', 'reordered duplicate is refused')
  const found = t.find({ addr: { geo: { lng: 2, lat: 1 }, zip: '411001', city: 'Pune' } })
  assert.equal(found.access, 'unique', 'answered by the index, not a scan')
  assert.deepEqual(found.value.map((r) => r.id), ['p1'])
  assert.equal(t.get('p1').value.id, 'p1')
  // different values are still different keys, and a list keeps its order
  t.insert({ id: 'p3', addr: { city: 'Pune', zip: '411002' } })
  assert.equal(t.find({ addr: { zip: '411002', city: 'Pune' } }).value.length, 1)
  t.insert({ id: 'p4', addr: [1, 2] })
  t.insert({ id: 'p5', addr: [2, 1] })
  assert.deepEqual(t.find({ addr: [2, 1] }).value.map((r) => r.id), ['p5'])

  const c = new CacheState('geo', { ttl_seconds: 60, eviction: 'lru', max_items: null }, new Clock(0))
  c.set({ a: 1, b: { x: 1, y: 2 } }, 'v', null)
  assert.equal(c.get({ b: { y: 2, x: 1 }, a: 1 }).hit, true, 'a cache key is the same dict in any order')
  assert.equal(c.get({ a: 1, b: { x: 1, y: 3 } }).hit, false)
})

test('a store operation given something that is not a dict is a SchemaError, never an internal TypeError', () => {
  // Regression: update_if("o1", None, ...) reached Object.keys(null), a TypeError the engine reported as a bug in the judge
  const t = sqlStore().table('Orders')
  t.insert(row('o1', 'c1', 'k1'))
  for (const bad of [null, undefined, 'status', 5, ['status']]) {
    assert.equal(thrown(() => t.update_if('o1', bad, { status: 'paid' })).cls, 'SchemaError', `expect ${JSON.stringify(bad)}`)
    assert.equal(thrown(() => t.update_if('o1', { status: 'new' }, bad)).cls, 'SchemaError', `fields ${JSON.stringify(bad)}`)
    assert.equal(thrown(() => t.update('o1', bad)).cls, 'SchemaError', `update ${JSON.stringify(bad)}`)
    assert.equal(thrown(() => t.find(bad)).cls, 'SchemaError', `find ${JSON.stringify(bad)}`)
    assert.equal(thrown(() => t.find_one(bad)).cls, 'SchemaError', `find_one ${JSON.stringify(bad)}`)
  }
  assert.equal(t.get('o1').value.status, 'new', 'nothing was changed')
})

test('a step that ended inside a transaction does not leave half of one behind', () => {
  const s = sqlStore()
  s.begin()
  s.table('Orders').insert(row('o1', 'c1', 'k1'))
  s.abortOpen()
  assert.equal(s.table('Orders').size(), 0)
})

test('operations a store kind does not have are an AttributeError naming the kind (JUDGE.md 3.2)', () => {
  const kv = new Store('sessions', 'key-value-store', [ORDERS])
  const e = thrown(() => kv.checkOp('insert'))
  assert.equal(e.cls, 'AttributeError')
  assert.match(e.message, /key-value-store store 'sessions' has no operation 'insert'/)
  kv.checkOp('put')
  const wide = new Store('events', 'wide-column-database', [ORDERS])
  assert.match(thrown(() => wide.checkOp('transaction')).message, /wide-column-database store/)
  assert.match(thrown(() => wide.checkOp('update_if')).message, /no operation 'update_if'/)
  const t = kv.table('Orders')
  t.put(row('o1', 'c1', 'k1'))
  t.put({ ...row('o1', 'c1', 'k1'), status: 'again' })
  assert.equal(t.get('o1').value.status, 'again')
  assert.match(thrown(() => kv.table('Nope')).message, /has no table 'Nope'/)
})

test('a cache has a real TTL on the virtual clock and a ttl passed to set wins over the file', () => {
  const clock = new Clock(1000)
  const c = new CacheState('menu', { ttl_seconds: 60, eviction: 'lru', max_items: null }, clock)
  c.set('a', { v: 1 }, null)
  c.set('b', 2, 10)
  clock.advance(9)
  assert.equal(c.get('b').value, 2)
  clock.advance(1)
  assert.deepEqual(c.get('b'), { value: null, hit: false }, 'b lived 10 s')
  assert.deepEqual(c.get('a').value, { v: 1 })
  clock.advance(51)
  assert.equal(c.get('a').hit, false, 'a lived the file ttl of 60 s')
  const forever = new CacheState('f', {}, clock)
  forever.set('x', 1)
  clock.advance(1e9)
  assert.equal(forever.get('x').value, 1)
})

test('a cache evicts at max_items: lru drops the least recently used, fifo the oldest, lfu the least used', () => {
  const make = (eviction) => new CacheState('c', { eviction, max_items: 2 }, new Clock())
  const lru = make('lru')
  lru.set('a', 1)
  lru.set('b', 2)
  lru.get('a') // a is now newer than b
  lru.set('c', 3)
  assert.equal(lru.get('b').hit, false)
  assert.equal(lru.get('a').hit, true)
  const fifo = make('fifo')
  fifo.set('a', 1)
  fifo.set('b', 2)
  fifo.get('a')
  fifo.set('c', 3)
  assert.equal(fifo.get('a').hit, false, 'fifo ignores reads')
  const lfu = make('lfu')
  lfu.set('a', 1)
  lfu.set('b', 2)
  lfu.get('a')
  lfu.get('a')
  lfu.set('c', 3)
  assert.equal(lfu.get('b').hit, false)
  assert.equal(lfu.get('a').hit, true)
  const one = make('lru')
  one.maxItems = 1
  one.set('a', 1)
  one.set('b', 2)
  assert.equal(one.get('b').value, 2, 'the entry just written is never the victim')
  assert.equal(one.size(), 1)
})

test('a ttl passed to set must be a finite positive number or None: anything else is a ValueError for the reader', () => {
  // Regression: a string, a bool, zero or a negative number used to be stored as it came and made an entry that never
  // expires or is dead on arrival; the cache must also be unchanged by the refused call.
  const c = new CacheState('c', { ttl_seconds: 60 }, new Clock())
  for (const bad of ['5', true, false, 0, -1, NaN, Infinity, {}, [5]]) {
    const e = thrown(() => c.set('k', 1, bad))
    assert.ok(e instanceof SdkError, `${JSON.stringify(bad)} is refused`)
    assert.equal(e.cls, 'ValueError')
  }
  assert.equal(c.size(), 0, 'a refused set stores nothing')
  c.set('k', 1, undefined)
  c.set('k', 2, null)
  c.set('k', 3, 0.5)
  assert.equal(c.get('k').value, 3, 'None, undefined and a positive number are fine')
})

test('overwriting a key keeps its hit count, so lfu evicts the least used and not the one just refreshed', () => {
  // Regression: set() reset hits to 0, so refreshing the hottest key made it the next victim
  const lfu = new CacheState('c', { eviction: 'lfu', max_items: 2 }, new Clock())
  lfu.set('hot', 1)
  lfu.set('cold', 2)
  for (let i = 0; i < 3; i++) lfu.get('hot')
  lfu.get('cold')
  lfu.set('hot', 10) // refreshed: it is still the most used
  lfu.set('new', 3)
  assert.equal(lfu.get('cold').hit, false, 'cold (1 hit) is the victim')
  assert.equal(lfu.get('hot').value, 10)
})

test('flush empties a cache, a cache value is a copy', () => {
  const c = new CacheState('c', {}, new Clock())
  const v = { n: [1] }
  c.set('k', v)
  v.n.push(2)
  assert.deepEqual(c.get('k').value, { n: [1] })
  c.flush()
  assert.equal(c.get('k').hit, false)
})

test('durations: "10m", "30s", "1500ms", "2h", "1d" and plain seconds; anything else throws', () => {
  assert.equal(parseDuration('10m'), 600)
  assert.equal(parseDuration('1500ms'), 1.5)
  assert.equal(parseDuration('2h'), 7200)
  assert.equal(parseDuration('1d'), 86400)
  assert.equal(parseDuration(5), 5)
  assert.throws(() => parseDuration('soon'))
  assert.throws(() => parseDuration(-1))
})

test('ids are the same sequence every time and differ from each other', () => {
  const a = new IdGenerator('seed')
  const b = new IdGenerator('seed')
  const first = [a.next(), a.next(), a.next()]
  assert.deepEqual(first, [b.next(), b.next(), b.next()])
  assert.equal(new Set(first).size, 3)
  assert.match(first[0], /^id_[0-9a-f]{12}$/)
  assert.notEqual(new IdGenerator('other').next(), first[0])
})

test('the payments mock is scriptable: a declined card, a timeout, and every call is recorded', () => {
  const m = createMock('payments', 'payments')
  assert.deepEqual(m.call('charge', ['c1', 25, 'k1']), { ok: true, payment_id: 'pay_1' })
  m.script('charge', 'decline')
  assert.deepEqual(m.call('charge', ['c1', 25, 'k2']), { ok: false, reason: 'card_declined' })
  m.script('charge', 'timeout')
  assert.equal(thrown(() => m.call('charge', ['c1', 25, 'k3'])).cls, 'ExternalTimeout')
  assert.equal(m.call('charge', ['c1', 25, 'k4']).ok, true, 'the script was used up')
  assert.equal(m.countCalls('charge'), 4)
  assert.equal(m.countCalls('charge', ['c1', null, 'k2']), 1)
  assert.throws(() => m.script('charge', 'no-such-behaviour'))
  assert.equal(thrown(() => m.call('nope', [])).cls, 'AttributeError')
  assert.throws(() => createMock('no-such-mock', 'x'), /no mock called/)
  assert.ok(thrown(() => m.script('nope', 'decline')) instanceof SdkError)
})

test('the memory maximum of the wasm binary is lowered in place and never raised', () => {
  // a minimal module: header, then a memory section with one memory { min 480, max 65536 } in the padded 3-byte form Pyodide's build uses
  const wasm = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 5, 7, 1, 1, 0xe0, 3, 0x80, 0x80, 4])
  const lowered = limitMemoryMax(wasm, 4160)
  assert.equal(lowered.length, wasm.length)
  assert.deepEqual([...lowered.subarray(10)], [1, 1, 0xe0, 3, 0xc0, 0xa0, 0])
  assert.equal(wasm[14], 0x80, 'the input is not changed')
  const small = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 5, 4, 1, 1, 1, 10])
  assert.deepEqual([...limitMemoryMax(small, 4160)], [...small], 'a smaller maximum stays')
  assert.throws(() => limitMemoryMax(Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), 10), /no memory section/)
})
