// tests: the cache part simulator and the reader's `redis` client (plan phase L4, step a): every command's exact reply
// (as redis-py with decode_responses=True), time to live on the simulated clock, maxmemory with each eviction policy,
// redis-py's error classes, faults, and determinism. Each test runs reader code through `runInWorld`.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, cachePart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

// Latency of zero for tests that count exact milliseconds: with the real 0.5 ms per command the clock drifts by one
// command's time between two requests and a boundary test would have to know how many commands ran.
const table = loadLatencyTable()
const NO_LATENCY = { ...table, cache: { ...table.cache, op_ms: 0 } }

const prelude = 'from katta import redis, ResponseError, OutOfMemoryError, RedisError, ConnectionError, TimeoutError, RedisDataError\nr = redis("link_cache")\n'
const cache = (config = {}) => cachePart('link_cache', config)

// Runs `body` (reader code after the prelude) in one request and returns its response, failing on a trace error.
async function respond(body, config = {}, opts = {}) {
  const { trace, result } = await runWorld({ code: prelude + body, parts: [cache(config)], ...opts })
  assert.ok(result.ok, `world refused: ${JSON.stringify(result.violations)}`)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// Builds a cache from `config`, expects the world to refuse it, and returns the first violation.
async function configRefusal(config) {
  const { result } = await runWorld({ code: 'def handle():\n    return 1\n', parts: [cache(config)] })
  assert.strictEqual(result.ok, false, `expected a refusal for ${JSON.stringify(config)}`)
  return result.violations[0]
}

// ---- exact replies ------------------------------------------------------------------------------------------------

// Why: the reply of every command is the contract the reader codes against (24-FORMATS.md 2.2). One request runs the
// whole table in order so the expected list reads top to bottom, each line one reply.
test('strings: SET options, GET, DEL, EXISTS, INCR family, SETNX, MGET reply exactly as redis-py does', async () => {
  const r = await respond(`
def handle():
    return [
        r.set("k", "v"), r.set("k", "w", nx=True), r.set("k2", "v", xx=True), r.set("k", "w", xx=True),
        r.set("k", "z", get=True), r.set("nk", "1", nx=True, get=True), r.set("nk", "2", nx=True, get=True),
        r.get("k"), r.get("none"), r.set("n", 5), r.get("n"), r.set("pi", 3.5), r.get("pi"),
        r.delete("k", "k2", "nope"), r.exists("n", "n", "nope"), r.exists("nope"),
        r.incr("c"), r.incr("c", 5), r.decr("c"), r.incrby("c", 10), r.decrby("c", 3), r.incr("c", 2),
        r.setnx("s", "1"), r.setnx("s", "2"), r.get("s"), r.mget(["n", "c", "none"]), r.mget("n", "s"),
        r.set("big", "x" * 10),
    ]
`, { maxmemory: '10mb' })
  assert.deepStrictEqual(r, [
    true, null, null, true, 'w', null, '1', 'z', null, true, '5', true, '3.5', 1, 2, 0,
    1, 6, 5, 15, 12, 14, true, false, '1', ['5', '14', null], ['5', '1'], true,
  ])
})

// Why: hash replies are easy to get subtly wrong (hset counts only NEW fields, hdel counts removed ones, hgetall of a
// missing key is {}); a rate limiter or counter built on them depends on each.
test('hashes: HSET counts new fields, HGET, HGETALL, HINCRBY, HDEL, and the key vanishes when empty', async () => {
  const r = await respond(`
def handle():
    return [
        r.hset("h", "f1", "v1"), r.hset("h", mapping={"f1": "x", "f2": "2"}), r.hget("h", "f1"), r.hget("h", "nof"),
        r.hgetall("h"), r.hincrby("h", "f2", 3), r.hincrby("h", "newf", 2), r.hincrby("h", "newf"),
        r.hdel("h", "f1", "nof"), r.hgetall("h"), r.hgetall("none"), r.hdel("h", "f2", "newf"), r.exists("h"),
    ]
`)
  assert.deepStrictEqual(r, [1, 1, 'x', null, { f1: 'x', f2: '2' }, 5, 2, 3, 1, { f2: '5', newf: '3' }, {}, 2, 0])
})

// Why: sorted sets carry the leaderboard and sliding-window problems; ties by member, REV indexes, WITHSCORES shapes,
// NX/XX/GT/LT/CH and the score-range commands each have a rule that a wrong simulator would break silently.
test('sorted sets: ZADD flags, ZRANGE/ZREVRANGE with scores, ranks, ZINCRBY, ZCOUNT, ZREMRANGEBYSCORE, ZREM', async () => {
  const r = await respond(`
def handle():
    out = []
    out.append(r.zadd("z", {"a": 1, "b": 2, "c": 3}))
    out.append(r.zadd("z", {"a": 5}))
    out.append(r.zadd("z", {"a": 6, "d": 4}, ch=True))
    out.append(r.zadd("z", {"a": 9}, nx=True))
    out.append(r.zadd("z", {"q": 1}, xx=True))
    out.append(r.zadd("z", {"a": 1}, gt=True, ch=True))
    out.append(r.zadd("z", {"a": 2}, lt=True, ch=True))
    out.append(r.zrange("z", 0, -1))
    out.append(r.zrange("z", 0, -1, withscores=True))
    out.append(r.zrevrange("z", 0, 1))
    out.append(r.zrevrange("z", 0, 0, withscores=True))
    out.append(r.zrange("z", 0, -1, desc=True))
    out.append(r.zrange("z", -2, -1))
    out.append(r.zrange("z", 5, 9))
    out.append(r.zrank("z", "c"))
    out.append(r.zrevrank("z", "c"))
    out.append(r.zrank("z", "nope"))
    out.append(r.zscore("z", "c"))
    out.append(r.zscore("z", "nope"))
    out.append(r.zincrby("z", 1.5, "c"))
    out.append(r.zincrby("z", 2, "new"))
    out.append(r.zcard("z"))
    out.append(r.zcount("z", 2, 4))
    out.append(r.zcount("z", "(2", "+inf"))
    out.append(r.zremrangebyscore("z", "-inf", "(3"))
    out.append(r.zrem("z", "d", "nope"))
    out.append(r.zrange("z", 0, -1))
    out.append(r.zcard("none"))
    out.append(r.zrem("z", "c"))
    out.append(r.exists("z"))
    return out
`)
  assert.deepStrictEqual(r, [
    3, 0, 2, 0, 0, 0, 1,
    ['a', 'b', 'c', 'd'], [['a', 2], ['b', 2], ['c', 3], ['d', 4]], ['d', 'c'], [['d', 4]], ['d', 'c', 'b', 'a'],
    ['c', 'd'], [], 2, 1, null, 3, null, 4.5, 2, 5, 4, 2, 3, 1, ['c'], 0, 1, 0,
  ])
})

// Why: the reader sees Python types, not JSON: scores are floats (even when written as ints), ZINCRBY and ZSCORE give
// floats, WITHSCORES gives tuples, INCR gives ints and everything else is str; a `== 3.0` or `isinstance` check relies on it.
test('types: scores are floats, withscores items are tuples, counters are ints, values are str', async () => {
  const r = await respond(`
def handle():
    r.zadd("z", {"a": 1})
    r.set("n", 7)
    return [type(r.zscore("z", "a")).__name__, type(r.zincrby("z", 1, "a")).__name__,
            type(r.zrange("z", 0, -1, withscores=True)[0]).__name__, type(r.zrange("z", 0, -1, withscores=True)[0][1]).__name__,
            type(r.incr("n")).__name__, type(r.get("n")).__name__, type(r.exists("n")).__name__, type(r.expire("n", 5)).__name__,
            type(r.hgetall("none")).__name__, type(r.zrank("z", "a")).__name__]
`)
  assert.deepStrictEqual(r, ['float', 'float', 'tuple', 'float', 'int', 'str', 'int', 'bool', 'dict', 'int'])
})

// Why: lists back activity feeds and queues; LPUSH order (last pushed first), negative LRANGE indexes, LPOP/RPOP with and
// without count, LTRIM and "an empty list is a missing key" are the rules a feed implementation depends on.
test('lists: LPUSH/RPUSH, LRANGE, LPOP/RPOP, LTRIM reply as redis-py does and an emptied list is gone', async () => {
  const r = await respond(`
def handle():
    return [
        r.lpush("l", "a", "b", "c"), r.rpush("l", "d"), r.lrange("l", 0, -1), r.lrange("l", 1, 2), r.lrange("l", -2, -1),
        r.lrange("l", 9, 12), r.lpop("l"), r.rpop("l"), r.lpop("l", 5), r.lpop("l"), r.lrange("l", 0, -1), r.exists("l"),
        r.rpush("l2", "1", "2", "3", "4", "5"), r.ltrim("l2", 1, 3), r.lrange("l2", 0, -1), r.ltrim("l2", 5, 9), r.exists("l2"),
        r.ltrim("nokey", 0, 1), r.lrange("nokey", 0, -1),
    ]
`)
  assert.deepStrictEqual(r, [3, 4, ['c', 'b', 'a', 'd'], ['b', 'a'], ['a', 'd'], [], 'c', 'd', ['b', 'a'], null, [], 0,
    5, true, ['2', '3', '4'], true, 0, true, []])
})

// ---- errors -------------------------------------------------------------------------------------------------------

// Why: the error text and class are what a reader's `except` and a trace show; redis-py strips "ERR " but keeps
// "WRONGTYPE", and the OOM subclass is what a "cache full" handler catches.
test('errors: WRONGTYPE, not an integer, not a float, hash value, syntax, invalid expire time, overflow', async () => {
  const r = await respond(`
def attempt(fn):
    try:
        fn()
        return "ok"
    except ResponseError as e:
        return [type(e).__name__, str(e)]
def handle():
    r.set("s", "abc"); r.lpush("lst", "x"); r.hset("h", "f", "text"); r.set("max", "9223372036854775807")
    return [
        attempt(lambda: r.lpush("s", "x")), attempt(lambda: r.get("lst")), attempt(lambda: r.hset("s", "f", "v")),
        attempt(lambda: r.zadd("s", {"a": 1})), attempt(lambda: r.incr("s")), attempt(lambda: r.incrby("s", 1.5)),
        attempt(lambda: r.zadd("z", {"a": "abc"})), attempt(lambda: r.hincrby("h", "f", 1)),
        attempt(lambda: r.set("k", "v", nx=True, xx=True)), attempt(lambda: r.set("k", "v", ex=0)),
        attempt(lambda: r.incr("max")), attempt(lambda: r.expire("s", "soon")), attempt(lambda: r.lrange("lst", "a", 1)),
        attempt(lambda: r.expire("s", 5, nx=True, xx=True)), attempt(lambda: r.set("k", "v", ex=5, keepttl=True)),
    ]
`)
  const W = 'WRONGTYPE Operation against a key holding the wrong kind of value'
  const I = 'value is not an integer or out of range'
  assert.deepStrictEqual(r, [
    ['ResponseError', W], ['ResponseError', W], ['ResponseError', W], ['ResponseError', W], ['ResponseError', I], ['ResponseError', I],
    ['ResponseError', 'value is not a valid float'], ['ResponseError', 'hash value is not an integer'],
    ['ResponseError', 'syntax error'], ['ResponseError', "invalid expire time in 'set' command"],
    ['ResponseError', 'increment or decrement would overflow'], ['ResponseError', I], ['ResponseError', I],
    ['ResponseError', 'NX and XX, GT or LT options at the same time are not compatible'], ['ResponseError', 'syntax error'],
  ])
})

// Why: the client refuses what redis-py refuses (None, bool, other types, a float ex), with the same class (DataError)
// and message; the reader's mistake then shows up here, not as "1" or "None" stored silently.
test('client: arguments redis-py refuses raise DataError; bytes and numbers are encoded as text', async () => {
  const r = await respond(`
def attempt(fn):
    try:
        fn()
        return "ok"
    except RedisDataError as e:
        return [type(e).__name__, str(e)]
def handle():
    r.set("b", b"bytes")
    return [attempt(lambda: r.set("k", None)), attempt(lambda: r.set("k", True)), attempt(lambda: r.set("k", [1])),
            attempt(lambda: r.set("k", "v", ex=1.5)), attempt(lambda: r.hset("h")), attempt(lambda: r.zadd("z", {})),
            r.get("b"), r.set(1, 2), r.get("1")]
`)
  assert.deepStrictEqual(r, [
    ['DataError', "Invalid input of type: 'NoneType'. Convert to a bytes, string, int or float first."],
    ['DataError', "Invalid input of type: 'bool'. Convert to a bytes, string, int or float first."],
    ['DataError', "Invalid input of type: 'list'. Convert to a bytes, string, int or float first."],
    ['DataError', 'ex must be datetime.timedelta or int'], ['DataError', "'hset' with no key value pairs"],
    ['DataError', 'ZADD requires at least one element/score pair'], 'bytes', true, '2'])
})

// Why: reader code catches by class; the hierarchy of redis-py (every error is a RedisError, OOM is a ResponseError, a
// connection error is also an OSError subclass here) must hold or an `except` would miss.
test('error classes: hierarchy of redis.exceptions, and the builtin ConnectionError and TimeoutError also catch them', async () => {
  const r = await respond(`
def handle():
    return [issubclass(ResponseError, RedisError), issubclass(OutOfMemoryError, ResponseError), issubclass(ConnectionError, RedisError),
            issubclass(TimeoutError, RedisError), issubclass(RedisDataError, RedisError), RedisDataError.__name__,
            issubclass(ConnectionError, OSError), issubclass(TimeoutError, OSError)]
`)
  assert.deepStrictEqual(r, [true, true, true, true, true, 'DataError', true, true])
})

// Why: the commands outside the subset (24-FORMATS.md 2.2) must say so by name; AttributeError would read as a typo and
// a silent no-op would hide that the reader's design needs a feature the judge does not offer yet.
test('refused commands: pub/sub, streams, blocking pops, flushall, config name what is not available', async () => {
  const r = await respond(`
def attempt(fn):
    try:
        fn()
        return "ok"
    except ResponseError as e:
        return str(e)
def handle():
    out = [attempt(lambda: r.publish("c", "m")), attempt(lambda: r.xadd("s", {"a": "1"})), attempt(lambda: r.blpop("l")),
           attempt(lambda: r.flushall()), attempt(lambda: r.config_get("maxmemory")),
           attempt(lambda: r.eval("return cjson.encode({})", 0)), attempt(lambda: r.eval("redis.call('set','a','1') return string.gsub('a','a','b')", 0)),
           r.exists("a")]
    try:
        r.frobnicate()
    except AttributeError as e:
        out.append(str(e))
    return out
`)
  assert.match(r[0], /publish\(\) is not available.*no pub\/sub/)
  assert.match(r[1], /xadd\(\) is not available.*no streams/)
  assert.match(r[2], /blpop\(\) is not available.*no blocking commands/)
  assert.match(r[3], /flushall\(\) is not available/)
  assert.match(r[4], /config_get\(\) is not available/)
  assert.match(r[5], /cjson is not available in the simulated cache's Lua/)
  // Why the key must not exist: a script outside the subset is refused while it is read, before it writes anything
  assert.match(r[6], /string\.gsub is not available/)
  assert.strictEqual(r[7], 0)
  assert.match(r[8], /the simulated cache has no method 'frobnicate'/)
})

// Why: a counter raced three ways. The race runner may switch between WATCH and EXEC and between two plain commands,
// never inside EXEC or a script.
async function counterRace(body) {
  const runtime = await getPythonRuntime()
  const code = `from katta import redis, WatchError\nr = redis("link_cache")\ndef add():\n${body}\n    return "ok"\n`
  const request = { module: 'app', function: 'add', args: [] }
  const result = runtime.runRace({ seed: 7, files: { 'app.py': code }, parts: [cachePart('link_cache')], latency: loadLatencyTable(), setup: [], requests: [request, request] })
  assert.ok(result.ok, JSON.stringify(result))
  assert.ok(result.schedules.every((s) => s.diverged === null))
  return result.schedules.map((s) => s.snapshots.link_cache.keys.n.value)
}

test('a race: GET then SET loses a count; WATCH / MULTI / EXEC and a Lua script never do', async () => {
  const unsafe = await counterRace('    r.set("n", int(r.get("n") or 0) + 1)')
  assert.ok(unsafe.includes('1'), 'some schedule loses one of the two counts')
  const watched = await counterRace(`    with r.pipeline() as p:
        while True:
            try:
                p.watch("n")
                n = int(p.get("n") or 0)
                p.multi()
                p.set("n", n + 1)
                p.execute()
                break
            except WatchError:
                pass`)
  const script = await counterRace('    r.eval("local n = tonumber(redis.call(\'get\', KEYS[1]) or \'0\') return redis.call(\'set\', KEYS[1], n + 1)", 1, "n")')
  assert.deepStrictEqual([...new Set([...watched, ...script])], ['2'])
  assert.ok(watched.length > 2, 'the runner switched inside the watched section')
})

// Why: a pipeline is one trip and costs the server by what it does, not as one GET
test('a pipeline is one hop; a large range costs more time than a GET', async () => {
  const { trace } = await runWorld({ code: prelude + `
def handle():
    with r.pipeline(transaction=False) as p:
        for i in range(3000):
            p.rpush("l", i)
        p.execute()
    r.lrange("l", 0, -1)
    r.get("x")
`, parts: [cache()] })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  const hops = trace.hops.filter((h) => h.part === 'link_cache')
  assert.deepStrictEqual(hops.map((h) => h.operation), ['PIPELINE', 'LRANGE', 'GET'])
  // Why 3 ms: one for the command and about one microsecond for each of the 3,000 items
  const took = (h) => h.end_ms - h.start_ms
  assert.ok(took(hops[1]) >= 3 && took(hops[2]) <= 1, JSON.stringify(hops.map(took)))
})

// ---- time to live ---------------------------------------------------------------------------------------------------

// Why: decision 5 of 24-FORMATS.md: "an item is gone for every read at its expiry time on the seeded clock". Every
// command, on every type, must stop seeing the key at exactly the expiry millisecond, one millisecond earlier it is still
// there. Zero latency makes the test's clock exact.
test('TTL: a key is alive 1 ms before its expiry and gone for every command at the expiry millisecond', async () => {
  const code = prelude + `
def setup():
    return [r.set("a", "1", ex=10), r.set("b", "1", px=1500), r.set("c", "5", ex=2),
            r.hset("h", "f", "v"), r.expire("h", 2), r.zadd("z", {"m": 1}), r.expire("z", 2),
            r.lpush("l", "x"), r.expire("l", 2), r.set("nottl", "1"),
            r.ttl("a"), r.ttl("b"), r.ttl("nottl"), r.ttl("nokey")]
def just_before():
    return [r.get("c"), r.ttl("c"), r.exists("c", "h", "z", "l"), r.hget("h", "f"), r.zscore("z", "m"), r.lrange("l", 0, -1), r.get("b")]
def at_expiry():
    return [r.get("c"), r.get("b"), r.exists("c", "h", "z", "l"), r.ttl("c"), r.hget("h", "f"), r.hgetall("h"), r.zscore("z", "m"),
            r.zcard("z"), r.lrange("l", 0, -1), r.mget(["c", "a"]), r.incr("c"), r.get("nottl"), r.ttl("a")]
def a_just_before():
    return [r.get("a"), r.ttl("a")]
def a_expired():
    return [r.get("a"), r.exists("a"), r.ttl("a")]
`
  const { traces } = await runWorld({
    code, parts: [cache()], latency: NO_LATENCY,
    calls: [{ module: 'app', function: 'setup' }, { module: 'app', function: 'just_before', advance_ms: 1499 },
      { module: 'app', function: 'at_expiry', advance_ms: 501 }, { module: 'app', function: 'a_just_before', advance_ms: 7999 },
      { module: 'app', function: 'a_expired', advance_ms: 1 }],
  })
  assert.deepStrictEqual(traces[0].response, [true, true, true, 1, true, 1, true, 1, true, true, 10, 2, -1, -2])
  // t = 1499: 'c' expires at 2000 (1.5 s of life left, TTL rounds to nearest), 'b' (px 1500) has 1 ms left
  assert.deepStrictEqual(traces[1].response, ['5', 1, 4, 'v', 1, ['x'], '1'])
  // t = 2000: everything with a TTL of 2 s or less is gone, 'b' (1500 ms) too; the key without TTL stays
  assert.deepStrictEqual(traces[2].response, [null, null, 0, -2, null, {}, null, 0, [], [null, '1'], 1, '1', 8])
  assert.deepStrictEqual(traces[3].response, ['1', 0]) // t = 9999: 1 ms left rounds to 0, as Redis does
  assert.deepStrictEqual(traces[4].response, [null, 0, -2]) // t = 10000
})

// Why: the rules for what clears or keeps a TTL decide whether a rate-limit window or a session lives as long as the
// reader thinks: SET clears it, KEEPTTL and INCR keep it, an emptied aggregate takes it along.
test('TTL: SET clears it unless KEEPTTL, INCR keeps it, EXAT and PXAT use the simulated epoch, a past time deletes', async () => {
  const r = await respond(`
import time
def handle():
    r.set("a", "1", ex=100)
    r.set("a", "2")
    cleared = r.ttl("a")
    r.set("b", "1", ex=100)
    r.set("b", "2", keepttl=True)
    kept = r.ttl("b")
    r.set("n", 1, ex=50)
    r.incr("n")
    incr_kept = r.ttl("n")
    r.set("x", "1", exat=int(time.time()) + 5)
    exat = r.ttl("x")
    px_past = r.set("y", "1", pxat=1)
    return [cleared, kept, incr_kept, exat, px_past, r.get("y"), r.exists("y")]
`, {}, { latency: NO_LATENCY })
  assert.deepStrictEqual(r, [-1, 100, 50, 5, true, null, 0])
})

// Why: EXPIRE's four conditions are how rate limiters set a window once (NX) or extend it (GT); the missing-TTL rule
// ("infinite": GT never passes, LT always does) is the one people get wrong.
test('EXPIRE: NX, XX, GT, LT conditions, a missing key, and zero or negative seconds delete the key', async () => {
  const r = await respond(`
def handle():
    r.set("n", "v")
    out = [r.expire("n", 100), r.expire("nokey", 5), r.ttl("n"), r.expire("n", 50, nx=True), r.expire("n", 50, xx=True), r.ttl("n"),
           r.expire("n", 60, gt=True), r.ttl("n"), r.expire("n", 70, lt=True), r.expire("n", 10, lt=True), r.ttl("n")]
    r.set("m", "v")
    out += [r.expire("m", 5, gt=True), r.expire("m", 5, lt=True), r.ttl("m"), r.expire("m", 5, xx=True)]
    r.set("z", "v")
    out += [r.expire("z", 5, xx=True), r.expire("z", 0), r.exists("z"), r.set("z2", "v"), r.expire("z2", -1), r.exists("z2")]
    return out
`, {}, { latency: NO_LATENCY })
  assert.deepStrictEqual(r, [true, false, 100, false, true, 50, true, 60, false, true, 10,
    false, true, 5, true, false, true, 0, true, true, 0])
})

// ---- memory and eviction -----------------------------------------------------------------------------------------------

// The memory model (cache.py): a string key costs 64 + len(key) + 16 + len(value) bytes, and 16 more with a TTL. With a
// 2-character key and a 34-character value that is 116 bytes (132 with a TTL). Redis evicts at the START of the next
// command when memory is over the limit, so a test sets keys, then runs one more command to see who went.
const V = 'v'.repeat(34)

// Sets k0..kN with the value above, optionally touching keys, and returns which of the keys still exist.
const evictionRun = (policy, setup, maxmemory = 580, opts = {}) => respond(`
def handle():
${setup}
    return {"alive": [k for k in KEYS if r.exists(k)]}
KEYS = ["k0", "k1", "k2", "k3", "k4", "k5", "k6", "k7", "k8", "k9", "k10", "k11", "k12", "k13", "k14", "k15", "k16", "k17", "k18", "k19"]
`, { maxmemory, 'maxmemory-policy': policy }, opts)

// Why: allkeys-lru must drop the key untouched the longest: five keys fill the limit exactly (5 x 116 = 580), a read of
// k0 makes k1 the oldest, and the sixth write pushes memory over so the next command evicts k1 (not k0).
test('eviction allkeys-lru: the least recently used key goes, a read counts as use', async () => {
  const r = await evictionRun('allkeys-lru', `
    for i in range(5):
        r.set("k%d" % i, "${V}")
    r.get("k0")
    r.set("k5", "${V}")
    r.exists("zz")`)
  assert.deepStrictEqual(r.alive, ['k0', 'k2', 'k3', 'k4', 'k5'])
})

// Why: allkeys-lfu keeps the frequently read keys: new keys start at a count of 5 (as Redis), k0 is read three times and
// k1 once, so k2 (count 5, oldest of those) is the victim.
test('eviction allkeys-lfu: the least frequently used key goes, ties go to the oldest', async () => {
  const r = await evictionRun('allkeys-lfu', `
    for i in range(5):
        r.set("k%d" % i, "${V}")
    for _ in range(3):
        r.get("k0")
    r.get("k1")
    r.set("k5", "${V}")
    r.exists("zz")`)
  assert.deepStrictEqual(r.alive, ['k0', 'k1', 'k3', 'k4', 'k5'])
})

// Why: allkeys-random must still be deterministic (the same seed evicts the same keys) and must keep memory in bounds;
// 20 keys through a limit of 5 means 15 evictions and 5 survivors, and a different seed need not give the same ones.
test('eviction allkeys-random: seeded, keeps memory within the limit, same seed same survivors', async () => {
  // keys "r00".."r19" all have 3 characters and the value 33, so every entry is the same 116 bytes
  const run = (seed) => respond(`
def handle():
    for i in range(20):
        r.set("r%02d" % i, "${V.slice(1)}")
    r.exists("zz")
    return [k for k in ["r%02d" % i for i in range(20)] if r.exists(k)]
`, { maxmemory: 580, 'maxmemory-policy': 'allkeys-random' }, { seed })
  const a = await run(3)
  const b = await run(3)
  const c = await run(4)
  assert.deepStrictEqual(a, b)
  assert.strictEqual(a.length, 5)
  assert.strictEqual(c.length, 5)
  assert.notDeepStrictEqual(a, c)
})

// Why: volatile-lru is the real default and the trap of 24-FORMATS.md 2.5: with no TTLs nothing can be evicted and a
// write fails with an OOM error; with TTLs only those keys are candidates and the oldest of them goes.
test('eviction volatile-lru: keys without a TTL are never evicted; with no candidate a write raises OutOfMemoryError', async () => {
  const mixed = await evictionRun('volatile-lru', `
    for i in range(3):
        r.set("k%d" % i, "${V}", ex=100)
    r.set("k3", "${V}")
    r.set("k4", "${V}")
    r.exists("zz")`, 600)
  assert.deepStrictEqual(mixed.alive, ['k1', 'k2', 'k3', 'k4'])
  const none = await respond(`
def handle():
    for i in range(6):
        r.set("k%d" % i, "${V}")
    try:
        r.set("k6", "${V}")
        err = "no error"
    except OutOfMemoryError as e:
        err = [type(e).__name__, str(e), isinstance(e, ResponseError)]
    return [err, r.get("k0"), r.exists("k0", "k1", "k2", "k3", "k4", "k5")]
`, { maxmemory: 600, 'maxmemory-policy': 'volatile-lru' })
  assert.deepStrictEqual(none, [['OutOfMemoryError', "command not allowed when used memory > 'maxmemory'.", true], V, 6])
})

// Why: volatile-random must also leave non-TTL keys alone: three keys without TTL and six with, limit for 3 + 2: only
// TTL keys are drawn, so all three plain keys survive and exactly two TTL keys remain.
test('eviction volatile-random: only keys with a TTL are drawn', async () => {
  const r = await respond(`
def handle():
    for i in range(3):
        r.set("n%d" % i, "${V}")
    for i in range(6):
        r.set("t%d" % i, "${V}", ex=100)
    r.exists("zz")
    return [[k for k in ["n0", "n1", "n2"] if r.exists(k)], len([k for k in ["t0", "t1", "t2", "t3", "t4", "t5"] if r.exists(k)])]
`, { maxmemory: 612, 'maxmemory-policy': 'volatile-random' })
  assert.deepStrictEqual(r, [['n0', 'n1', 'n2'], 2])
})

// Why: volatile-ttl evicts the key closest to expiry: t1 (100 s) goes before t2 (300 s) and t0 (500 s).
test('eviction volatile-ttl: the key closest to its expiry goes first', async () => {
  const r = await respond(`
def handle():
    r.set("t0", "${V}", ex=500)
    r.set("t1", "${V}", ex=100)
    r.set("t2", "${V}", ex=300)
    r.exists("zz")
    return [k for k in ["t0", "t1", "t2"] if r.exists(k)]
`, { maxmemory: 300, 'maxmemory-policy': 'volatile-ttl' })
  assert.deepStrictEqual(r, ['t0', 't2'])
})

// Why: noeviction is "memory full means writes fail, reads and deletes still work, and space freed lets writes back in".
test('eviction noeviction: writes over the limit raise OutOfMemoryError, reads and DEL work, DEL frees room', async () => {
  const r = await respond(`
def handle():
    for i in range(6):
        r.set("k%d" % i, "${V}")
    try:
        r.set("k6", "${V}")
        err = "no error"
    except OutOfMemoryError:
        err = "OOM"
    got = r.get("k0")
    r.delete("k0", "k1")
    return [err, got == "${V}", r.set("k6", "${V}"), r.exists("k0")]
`, { maxmemory: 580, 'maxmemory-policy': 'noeviction' })
  assert.deepStrictEqual(r, ['OOM', true, true, 0])
})

// Why: no maxmemory means no limit at all (Redis' default); a cache with the setting left out must never evict or refuse.
test('eviction: without maxmemory nothing is ever evicted or refused', async () => {
  const { result } = await runWorld({
    code: prelude + `def handle():\n    for i in range(3000):\n        r.set("key%d" % i, "x" * 200)\n    return r.exists("key0")\n`,
    parts: [cache({})],
  })
  assert.strictEqual(result.traces[0].response, 1)
  assert.strictEqual(result.part_stats.link_cache.evicted_keys, 0)
  assert.strictEqual(result.part_stats.link_cache.maxmemory_policy, 'volatile-lru') // the real default (24-FORMATS.md 2.5)
})

// Why: the reader's YAML says `maxmemory: 100mb` the way Redis does; the units and the errors for a bad value must be
// Redis' own, with a message the reader can act on.
test('config: maxmemory units, and refusals for a bad size, an unknown policy or an unknown setting', async () => {
  const sizes = async (value) => {
    const { result } = await runWorld({ code: 'def handle():\n    return 1\n', parts: [cache({ maxmemory: value })] })
    return result.part_stats.link_cache.maxmemory
  }
  assert.strictEqual(await sizes('1kb'), 1024)
  assert.strictEqual(await sizes('1k'), 1000)
  assert.strictEqual(await sizes('100mb'), 100 * 1024 * 1024)
  assert.strictEqual(await sizes('2gb'), 2 * 1024 ** 3)
  assert.strictEqual(await sizes(4096), 4096)
  assert.strictEqual(await sizes(0), 0)
  assert.match((await configRefusal({ maxmemory: 'lots' })).message, /maxmemory 'lots' is not a size/)
  assert.match((await configRefusal({ maxmemory: -5 })).message, /is not a size/)
  assert.match((await configRefusal({ 'maxmemory-policy': 'lru' })).message, /maxmemory-policy 'lru' is not one of: allkeys-lfu, allkeys-lru/)
  assert.match((await configRefusal({ 'default-ttl': 60 })).message, /unknown setting 'default-ttl'/)
})

// ---- faults, state, stats ---------------------------------------------------------------------------------------------

// Why: a cache that is down must raise redis-py's ConnectionError (the class a "fall back to the database" handler
// catches), answer fast (a refused connection), and keep working with its data after a restart.
test('faults: kill raises ConnectionError at once, restart brings the same data back', async () => {
  const code = prelude + `
def put():
    return r.set("a", "1")
def read():
    try:
        return r.get("a")
    except ConnectionError as e:
        return ["down", type(e).__name__, str(e), isinstance(e, RedisError)]
`
  const { traces } = await runWorld({
    code, parts: [cache()],
    calls: [{ module: 'app', function: 'put' },
      { module: 'app', function: 'read', actions: [{ part: 'link_cache', action: 'kill' }] },
      { module: 'app', function: 'read', actions: [{ part: 'link_cache', action: 'restart' }] }],
  })
  assert.deepStrictEqual(traces[1].response, ['down', 'ConnectionError', 'Error 111 connecting to link_cache:6379. Connection refused.', true])
  assert.strictEqual(traces[1].hops[1].outcome, 'ConnectionError')
  assert.strictEqual(traces[1].hops[1].end_ms - traces[1].hops[1].start_ms, 1)
  assert.strictEqual(traces[2].response, '1')
})

// Why: a slow cache must end in TimeoutError after the client's timeout (1 s), not apply the command, and a slow cache
// under the timeout just costs more simulated time; both are what "cache slow" fault tests will observe.
test('faults: slow beyond the timeout raises TimeoutError after 1 s without applying the command; under it only adds time', async () => {
  const code = prelude + `
def write():
    try:
        r.set("a", "1")
        return "ok"
    except TimeoutError as e:
        return [type(e).__name__, str(e), isinstance(e, RedisError)]
def read():
    return r.get("a")
`
  const { traces } = await runWorld({
    code, parts: [cache()],
    calls: [{ module: 'app', function: 'write', actions: [{ part: 'link_cache', action: 'slow', args: { extra_ms: 5000 } }] },
      { module: 'app', function: 'read', actions: [{ part: 'link_cache', action: 'slow', args: { extra_ms: 200 } }] }],
  })
  assert.deepStrictEqual(traces[0].response, ['TimeoutError', 'Timeout reading from socket', true])
  assert.strictEqual(traces[0].hops[1].end_ms - traces[0].hops[1].start_ms, 1000)
  assert.strictEqual(traces[1].response, null) // the timed-out SET did not happen
  assert.strictEqual(traces[1].end_ms - traces[1].start_ms, 200) // 200.5 ms of simulated time, rounded down by the carry
})

// Why: flush is the "cache emptied at the peak" fault and snapshot is how a test sees contents; flush must drop every
// type, keep settings, and bring memory back to zero.
test('Stateful: flush empties every key and the memory, snapshot lists keys with type and remaining TTL', async () => {
  const code = prelude + `
def fill():
    r.set("s", "1", ex=10)
    r.hset("h", "f", "v")
    r.zadd("z", {"m": 2})
    r.rpush("l", "x", "y")
`
  const { result } = await runWorld({
    code, parts: [cache({ maxmemory: '1mb' })], latency: NO_LATENCY,
    calls: [{ module: 'app', function: 'fill', actions: [] },
      { actions: [{ part: 'link_cache', action: 'snapshot' }, { part: 'link_cache', action: 'flush' }, { part: 'link_cache', action: 'snapshot' }] }],
  })
  const [before, , after] = result.action_results.map((a) => a.result)
  assert.deepStrictEqual(Object.keys(before.keys), ['s', 'h', 'z', 'l'])
  assert.deepStrictEqual(before.keys.s, { type: 'string', value: '1', ttl_ms: 10000 })
  assert.deepStrictEqual(before.keys.z, { type: 'zset', value: [['m', 2]], ttl_ms: null })
  assert.deepStrictEqual(before.keys.l.value, ['x', 'y'])
  assert.ok(before.used_memory > 0)
  assert.deepStrictEqual(after, { used_memory: 0, keys: {} })
  assert.strictEqual(result.part_stats.link_cache.maxmemory, 1048576)
})

// Why: the hit ratio is what the meter turns into "how often the database is spared"; reads of present keys count as
// hits, reads of missing or expired keys as misses, and eviction and expiry counts say why a key was missing.
test('stats: hits, misses, hit ratio, expired and evicted keys', async () => {
  const { result } = await runWorld({
    code: prelude + `
def handle():
    r.set("a", "1", ex=1)
    r.get("a")
    r.get("a")
    r.get("nope")
`, parts: [cache()], latency: NO_LATENCY,
    calls: [{ module: 'app', function: 'handle' }, { module: 'app', function: 'handle', advance_ms: 5000 }],
  })
  const s = result.part_stats.link_cache
  assert.deepStrictEqual([s.keyspace_hits, s.keyspace_misses, s.expired_keys, s.evicted_keys, s.commands, s.hit_ratio], [4, 2, 1, 0, 8, 4 / 6])
})

// ---- latency, determinism, isolation ----------------------------------------------------------------------------------

// Why: the cache hop costs round_trip_typical_ms of capacity.yaml (0.5 ms), a fraction the whole-millisecond clock cannot
// show per call; the carried remainder makes two commands one millisecond, and the time stays exact over many calls.
test('latency: 0.5 ms per command from capacity.yaml, the remainder carried so 1000 commands take 500 ms', async () => {
  assert.strictEqual(table.cache.op_ms, 0.5)
  const { trace } = await runWorld({ code: prelude + 'def handle():\n    for i in range(1000):\n        r.get("a")\n', parts: [cache()] })
  assert.strictEqual(trace.end_ms, 500)
  const hops = trace.hops.filter((h) => h.part === 'link_cache')
  assert.deepStrictEqual([hops[0].start_ms, hops[0].end_ms, hops[1].start_ms, hops[1].end_ms], [0, 0, 0, 1])
  assert.deepStrictEqual([hops[0].operation, hops[0].outcome, hops[0].detail], ['GET', 'ok', undefined])
})

// Why: same seed, same trace is the judge's central promise; LRU, LFU, random eviction and expiry must not depend on
// anything but the seed and the clock.
test('determinism: the same seed gives identical traces for a workload with expiry and eviction', async () => {
  const code = prelude + `
def handle():
    out = []
    for i in range(60):
        r.set("k%d" % (i % 25), "x" * 40, ex=(i % 7) + 1)
        if i % 5 == 0:
            r.get("k%d" % (i % 9))
    return [r.exists("k%d" % i) for i in range(25)]
`
  const run = (seed, policy) => runWorld({
    code, parts: [cache({ maxmemory: 1500, 'maxmemory-policy': policy })], seed,
    calls: [{ module: 'app', function: 'handle' }, { module: 'app', function: 'handle', advance_ms: 3000 }],
  })
  for (const policy of ['allkeys-lru', 'allkeys-lfu', 'allkeys-random', 'volatile-random', 'volatile-ttl']) {
    const [a, b] = [await run(9, policy), await run(9, policy)]
    assert.strictEqual(JSON.stringify(a.result), JSON.stringify(b.result), policy)
    assert.ok(a.result.part_stats.link_cache.evicted_keys > 0, `${policy} evicted nothing`)
  }
})

// Why: two caches are two keyspaces; a reader that writes to "the wrong cache" must not see its own data come back, and
// a missing cache name fails at creation the way a refused connection would.
test('isolation: two cache parts are separate, and an unknown name raises ConnectionError at creation', async () => {
  const { trace } = await runWorld({
    code: prelude + `
def handle():
    other = redis("other_cache")
    r.set("a", "1")
    out = [other.get("a"), r.get("a")]
    try:
        redis("nothere")
    except ConnectionError as e:
        out.append(str(e))
    return out
`, parts: [cache(), cachePart('other_cache', {})],
  })
  assert.deepStrictEqual(trace.response.slice(0, 2), [null, '1'])
  assert.match(trace.response[2], /there is no cache called 'nothere'/)
})

// Why: the reader's client object must give no path to the part or the world: the closure behind it is a dunder the
// sandbox refuses, and `redis` itself cannot be used to import anything else.
test('sandbox: the client offers no path to the part or the world', async () => {
  const { result } = await runWorld({ code: prelude + 'def handle():\n    return r._call.__closure__\n', parts: [cache()] })
  assert.strictEqual(result.ok, false)
  assert.ok(result.violations.some((v) => v.rule === 'attribute' && /__closure__/.test(v.message)))
})

// Why: a SQL file given to a cache name (or the reverse) must not be mistaken for the other kind; `sql("link_cache")` is a
// wiring mistake the reader should see at once.
test('wiring: sql() on a cache part and redis() on a SQL part are refused by name', async () => {
  const { trace } = await runWorld({
    code: 'from katta import sql, redis, OperationalError, ConnectionError\ndef handle():\n    out = []\n    try:\n        sql("link_cache")\n    except OperationalError as e:\n        out.append("sql refused")\n    try:\n        redis("links_db")\n    except ConnectionError as e:\n        out.append("redis refused")\n    return out\n',
    parts: [cache(), { name: 'links_db', kind: 'sql-database', statements: [] }],
  })
  assert.deepStrictEqual(trace.response, ['sql refused', 'redis refused'])
})

// ---- review fixes: argument counts and expire ranges ---------------------------------------------------------------

// Why: redis-py lets a reader call `lpush("L")` or `delete()` with nothing to push or delete, and a real server answers
// "wrong number of arguments" without touching anything. Here `lpush("L")` used to create an empty list key (and use
// memory); no command with too few arguments may change the keyspace, and the error text names the command.
test('arguments: a command with too few arguments raises "wrong number of arguments" and creates no key', async () => {
  const r = await respond(`
def attempt(fn):
    try:
        return ["ok", fn()]
    except ResponseError as e:
        return [type(e).__name__, str(e)]
def handle():
    out = [attempt(lambda: r.lpush("L")), attempt(lambda: r.rpush("L")), attempt(lambda: r.delete()),
           attempt(lambda: r.exists()), attempt(lambda: r.hdel("h")), attempt(lambda: r.zrem("z")),
           attempt(lambda: r.mget([]))]
    r.hset("h", "f", "1")
    r.zadd("z", {"m": 1})
    out.append(attempt(lambda: r.hdel("h")))
    out.append(attempt(lambda: r.zrem("z")))
    out.append(attempt(lambda: r.lpush("L", "x")))
    return [out, r.exists("L"), r.hgetall("h"), r.zcard("z"), r.lrange("L", 0, -1)]
`)
  const [out, listExists, hash, card, items] = r
  const wrong = (cmd) => ['ResponseError', `wrong number of arguments for '${cmd}' command`]
  assert.deepStrictEqual(out, [
    wrong('lpush'), wrong('rpush'), wrong('del'), wrong('exists'), wrong('hdel'), wrong('zrem'), wrong('mget'),
    wrong('hdel'), wrong('zrem'), ['ok', 1],
  ])
  assert.strictEqual(listExists, 1, 'only the valid push created the list')
  assert.deepStrictEqual(hash, { f: '1' })
  assert.strictEqual(card, 1)
  assert.deepStrictEqual(items, ['x'])
})

// Why: a refused command must not use memory or time-based work: with maxmemory set, the empty list that `lpush("L")`
// used to leave behind took 112 bytes. Also checks the keyspace is exactly as before.
test('arguments: a refused command leaves the memory and the keyspace as they were', async () => {
  const { trace, result } = await runWorld({
    code: prelude + `
def handle():
    r.set("a", "1")
    for fn in (lambda: r.lpush("L"), lambda: r.delete(), lambda: r.hdel("h")):
        try:
            fn()
        except ResponseError:
            pass
`, parts: [cache({ maxmemory: '1mb' })],
  })
  assert.ok(result.ok)
  assert.strictEqual(trace.error, null)
  const before = result.part_stats.link_cache
  assert.strictEqual(before.keys, 1)
  assert.strictEqual(before.used_memory, 64 + 1 + 16 + 1)
})

// Why: Redis rejects a time that does not fit signed 64-bit milliseconds ("invalid expire time"), before it even looks
// at the key. A huge value used to be accepted and made a key that never expired. SET with EX, PX, EXAT and PXAT follows
// the same limits; a negative EXPIRE is valid (it deletes the key).
test('expire: out-of-range times raise "invalid expire time in \'<cmd>\' command" for EXPIRE and SET', async () => {
  const r = await respond(`
def attempt(fn):
    try:
        return ["ok", fn()]
    except ResponseError as e:
        return [type(e).__name__, str(e)]
def handle():
    r.set("k", "v")
    big = 9223372036854775807
    out = {
        "expire_max": attempt(lambda: r.expire("k", big)),
        "expire_missing_key": attempt(lambda: r.expire("nokey", big)),
        "expire_just_over": attempt(lambda: r.expire("k", 9223372036854776)),
        "expire_min": attempt(lambda: r.expire("k", -big - 1)),
        "set_ex_max": attempt(lambda: r.set("a", "1", ex=big)),
        "set_ex_over": attempt(lambda: r.set("a", "1", ex=9223372036854776)),
        "set_px_max": attempt(lambda: r.set("a", "1", px=big)),
        "set_exat_max": attempt(lambda: r.set("a", "1", exat=big)),
        "set_pxat_zero": attempt(lambda: r.set("a", "1", pxat=0)),
        "set_exat_neg": attempt(lambda: r.set("a", "1", exat=-5)),
        "set_px_zero": attempt(lambda: r.set("a", "1", px=0)),
        "expire_ok": attempt(lambda: r.expire("k", 100)),
        "expire_negative_deletes": attempt(lambda: r.expire("k", -1)),
        "set_ex_ok": attempt(lambda: r.set("b", "1", ex=3600)),
        "set_px_ok": attempt(lambda: r.set("c", "1", px=2500)),
    }
    out["after"] = [r.exists("k"), r.exists("a"), r.ttl("b"), r.ttl("c")]
    return out
`)
  const bad = (cmd) => ['ResponseError', `invalid expire time in '${cmd}' command`]
  assert.deepStrictEqual(r.expire_max, bad('expire'))
  assert.deepStrictEqual(r.expire_missing_key, bad('expire'))
  assert.deepStrictEqual(r.expire_just_over, bad('expire'))
  assert.deepStrictEqual(r.expire_min, bad('expire'))
  for (const k of ['set_ex_max', 'set_ex_over', 'set_px_max', 'set_exat_max', 'set_pxat_zero', 'set_exat_neg', 'set_px_zero']) {
    assert.deepStrictEqual(r[k], bad('set'), k)
  }
  assert.deepStrictEqual(r.expire_ok, ['ok', true])
  assert.deepStrictEqual(r.expire_negative_deletes, ['ok', true])
  assert.deepStrictEqual(r.set_ex_ok, ['ok', true])
  assert.deepStrictEqual(r.set_px_ok, ['ok', true])
  // no refused SET created "a"; the negative EXPIRE deleted "k"; the valid times are set (3600 s; 2.5 s minus a few ms of command time rounds to 2)
  assert.deepStrictEqual(r.after[0], 0)
  assert.deepStrictEqual(r.after[1], 0)
  assert.strictEqual(r.after[2], 3600)
  assert.strictEqual(r.after[3], 2)
})
