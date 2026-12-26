// The clients of the C++ library beside SQL: Redis, the key-value store, queues, documents, and a worker's file. Each
// runs against the judge's own parts, so what is checked is the way there and back: names, options, values, errors.
const { test } = require('node:test')
const assert = require('node:assert')
const { skip, FILE, compile, cppRuntime, world, endpoint, ask } = require('./judge2LldCppKit')
const { cachePart, kvPart, docsPart, queuePart } = require('./judge2LldKit')

const HEAD = '#include "katta.h"\nusing namespace katta;\n'
// One route that runs `body` and answers what it returns
const route = (path, body) => `  app.get("${path}", []() -> Json { ${body} });\n`
// Runs one request per body, in order, in one world
async function run(tops, bodies, parts) {
  const source = `${HEAD}${tops}\nvoid setup(Router& app) {\n${bodies.map((b, i) => route(`/r${i}`, b)).join('')}}\n`
  const out = await ask(source, bodies.map((_, i) => ['GET', `/r${i}`]), { parts, copies: 1 })
  assert.deepStrictEqual(out.violations, [])
  return out.traces.map((t) => (t.error ? `${t.error.kind}: ${t.error.message}` : t.response.body))
}

test('redis: every command with its options', { skip }, async () => {
  const out = await run('Redis r("cache1");', [
    'const bool a = r.set("k", "v", {.ex = 60}), b = r.set("k", "w", {.nx = true}); return Json::array({a, b, r.get("k") ? Json(*r.get("k")) : Json(), Json(r.get("none")), r.ttl("k"), r.ttl("none")});',
    'r.set("n", 5); return Json::array({r.incr("n"), r.incr("n", 4), r.decr("n"), r.exists("n"), r.del("n"), r.exists("n"), r.expire("n", 5)});',
    'r.set("a", 1); r.set("b", 2); return Json::array({Json(r.mget({"a", "none", "b"})), r.del(std::vector<std::string>{"a", "b"})});',
    'r.hset("h", "x", 1); r.hset("h", {{"y", 2}, {"z", "t"}}); return Json::array({Json(r.hgetall("h")), Json(r.hget("h", "z")), Json(r.hget("h", "none")), r.hincrby("h", "x", 3), r.hdel("h", "x")});',
    'r.zadd("z", "ann", 5); r.zadd("z", {{"bob", 7.5}, {"cid", 1}}); r.zincrby("z", 1, "ann"); return Json::array({Json(r.zrange("z", 0, -1)), Json(r.zrevrange("z", 0, 0)), Json(r.zrank("z", "ann")), Json(r.zrevrank("z", "none")), Json(r.zscore("z", "bob")), r.zcard("z"), r.zcount("z", "(1", "+inf")});',
    'const auto all = r.zrevrange_with_scores("z", 0, -1); return Json::array({all[0].first, all[0].second, r.zadd("z", "ann", 1, {.gt = true, .ch = true}), r.zremrangebyscore("z", "-inf", 1), r.zrem("z", "bob")});',
    'r.rpush("l", "a"); r.lpush("l", "b"); r.rpush("l", "c"); r.ltrim("l", 0, 1); return Json::array({Json(r.lrange("l", 0, -1)), Json(r.lpop("l")), Json(r.rpop("l")), Json(r.rpop("l"))});',
    'r.set("k", nullptr); return 0;',
    'try { r.hget("k", "x"); } catch (const RedisError& e) { return e.kind; } return "missed";',
  ], [cachePart('cache1')])
  assert.deepStrictEqual(out.slice(0, 7), [
    [true, false, 'v', null, 60, -2], [6, 10, 9, true, 1, false, false], [['1', null, '2'], 2],
    [{ x: '1', y: '2', z: 't' }, 't', null, 4, 1], [['cid', 'ann', 'bob'], ['bob'], 1, null, 7.5, 3, 2],
    ['bob', 7.5, 0, 1, 1], [['b', 'a'], 'b', 'a', null],
  ])
  assert.match(out[7], /DataError/)
  assert.strictEqual(out[8], 'ResponseError')
})

const LINKS = `tables:
  links:
    partition_key: {name: owner, type: S}
    sort_key: {name: n, type: N}
`
test('kv: writes with conditions, numbers both ways, pages', { skip }, async () => {
  const out = await run('Kv links("links");', [
    'links.put({{"owner", "o"}, {"n", 1}, {"price", 2.5}, {"tags", Json::array({"a"})}, {"on", true}}, {.condition = "attribute_not_exists(n)"}); return *links.get({{"owner", "o"}, {"n", 1}}, {.consistent = true});',
    'try { links.put({{"owner", "o"}, {"n", 1}}, {.condition = "attribute_not_exists(n)"}); } catch (const ConditionFailed& e) { return e.kind; } return "missed";',
    'return links.update({{"owner", "o"}, {"n", 1}}, "SET #p = #p + :x", {.names = {{"#p", "price"}}, .values = {{":x", 0.1}}, .returns = "UPDATED_NEW"});',
    'for (int i = 2; i < 5; ++i) links.put({{"owner", "o"}, {"n", i}}); const auto page = links.query("owner = :o", {.values = {{":o", "o"}}, .limit = 2, .forward = false}); const auto rest = links.query("owner = :o", {.values = {{":o", "o"}}, .forward = false, .start = page.next}); return Json::array({page.items[0]["n"], page.next, rest.items.size(), rest.next});',
    'links.remove({{"owner", "o"}, {"n", 1}}); return Json(links.get({{"owner", "o"}, {"n", 1}}));',
    'try { links.get({{"owner", "o"}}); } catch (const KvUnavailable&) { return "wrong"; } catch (const KvError& e) { return e.kind; } return "missed";',
  ], [kvPart('kv1', LINKS)])
  assert.deepStrictEqual(out, [{ owner: 'o', n: 1, price: 2.5, tags: ['a'], on: true }, 'ConditionalCheckFailedException', { price: 2.6 },
    [4, { owner: 'o', n: 3 }, 2, null], null, 'ClientError'])
})

test('docs: filters, updates, order, ids the database made', { skip }, async () => {
  const out = await run('Docs areas("areas");', [
    'areas.create_index({{"name", 1}}, {.unique = true}); areas.insert_many({{{"_id", 1}, {"name", "a"}, {"s", Json::array({"x", "y"})}}, {{"_id", 2}, {"name", "b"}, {"s", Json::array({"y"})}}}); return Json(areas.find({{"s", "y"}}, {.fields = {{"_id", 1}}, .sort = {{"_id", -1}}}));',
    'const Json id = areas.insert_one({{"name", "c"}}); return areas.find_one({{"_id", id}})->at("_id") == id && id.contains("$oid");',
    'try { areas.insert_one({{"name", "a"}}); } catch (const DuplicateKey&) { return "caught"; } return "missed";',
    'const auto r = areas.update_one({{"_id", 9}}, {{"$set", {{"name", "z"}}}}, {.upsert = true}); return Json::array({r.matched, r.modified, r.upserted_id});',
    'return *areas.find_one_and_update({{"_id", 9}}, {{"$set", {{"name", "zz"}}}}, {.after = true});',
    'return Json::array({areas.count(Json::object()), areas.delete_one({{"_id", 9}}), areas.delete_many({{"s", "y"}}), areas.count(Json::object()), Json(areas.find_one({{"_id", 1}}))});',
  ], [docsPart('docs1', 'collections:\n  areas: {}\n')])
  assert.deepStrictEqual(out, [[{ _id: 2 }, { _id: 1 }], true, 'caught', [0, 0, 9], { _id: 9, name: 'zz' }, [4, 1, 2, 1, null]])
})

test('queue: send, receive, hide, remove', { skip }, async () => {
  const out = await run('Queue jobs("jobs");', [
    'jobs.send({{"day", 4}}); jobs.send("plain"); return "sent";',
    'const auto got = jobs.receive({.max = 10}); Json all = Json::array(); for (const auto& m : got) all.push_back(m.body); jobs.hide(got[0], 0); jobs.remove(got[1]); return all;',
    'const auto got = jobs.receive({.max = 10}); return Json::array({got.size(), got[0].json()["day"], got[0].receive_count});',
    'jobs.send("x", {.delay_seconds = 100000}); return 0;',
  ], [queuePart('q1', 'queues:\n  jobs: {}\n')])
  assert.deepStrictEqual(out.slice(0, 3), ['sent', ['{"day":4}', 'plain'], [1, 4, 2]])
  assert.match(out[3], /ClientError|Param/)
})

test('a store that is away is an "unavailable" of its own client', { skip }, async () => {
  const parts = [cachePart('cache1'), kvPart('kv1', LINKS), docsPart('docs1', 'collections:\n  areas: {}\n'), queuePart('q1', 'queues:\n  jobs: {}\n')]
  const runtime = await cppRuntime()
  const source = `${HEAD}Redis r("cache1"); Kv links("links"); Docs areas("areas"); Queue jobs("jobs");
void setup(Router& app) {
${route('/r0', 'try { r.get("k"); } catch (const RedisUnavailable&) { return "away"; } return "there";')}${route('/r1', 'try { links.get({{"owner", "o"}, {"n", 1}}); } catch (const KvUnavailable&) { return "away"; } return "there";')}${route('/r2', 'try { areas.find_one({{"_id", 1}}); } catch (const DocsUnavailable&) { return "away"; } return "there";')}${route('/r3', 'try { jobs.send("x"); } catch (const QueueUnavailable&) { return "away"; } return "there";')}}`
  const made = await compile(source)
  assert.ok(made.ok, JSON.stringify(made.errors))
  runtime.addPrograms(made.programs)
  const paths = [0, 1, 2, 3].map((i) => `/r${i}`)
  const out = runtime.runInWorld({ ...world(source, made.programs, { parts, copies: 1, endpoints: paths.map((p) => endpoint('GET', p)) }),
    calls: [{ actions: parts.map((p) => ({ part: p.name, action: 'kill' })) }, ...paths.map((path) => ({ send: { method: 'GET', path } }))] })
  assert.deepStrictEqual(out.traces.filter((t) => t.response).map((t) => t.response.body), ['away', 'away', 'away', 'away'])
})

// Why a table with the attempt: what a worker was given is seen only through what it writes
const WORKER = `${HEAD}Redis seen("cache1");
void on_message(const Message& msg) {
  seen.rpush("all", msg.body + " " + std::to_string(msg.receive_count));
  if (msg.json()["day"] == Json(2) && msg.receive_count == 1) throw std::runtime_error("later");
}`
const SENDER = `${HEAD}Queue jobs("jobs"); Redis seen("cache1");
void setup(Router& app) {
  app.post("/send/{day}", 202, [](int day) -> Json { jobs.send({{"day", day}}); return nullptr; });
  app.get("/seen", []() -> Json { return Json(seen.lrange("all", 0, -1)); });
}`
async function withWorker(files, calls) {
  const runtime = await cppRuntime()
  const made = await compile(files)
  if (!made.ok) return made
  runtime.addPrograms(made.programs)
  const parts = [cachePart('cache1'), queuePart('q1', 'queues:\n  jobs:\n    visibility_timeout_seconds: 5\n'),
    { name: 'w', kind: 'worker', copies: 2, file: 'w.cpp', program: made.programs['w.cpp'].hash, source: { part: 'q1', queue: 'jobs' } }]
  return runtime.runInWorld({ ...world(files, made.programs, { parts, endpoints: [endpoint('POST', '/send/{day}'), endpoint('GET', '/seen')] }), calls })
}
const send = (method, path) => ({ send: { method, path } })

test('a worker: returning ends the message, throwing brings it back', { skip }, async () => {
  const out = await withWorker({ [FILE]: SENDER, 'w.cpp': WORKER }, [send('POST', '/send/1'), send('POST', '/send/2'), { advance_ms: 20000 }, send('GET', '/seen')])
  assert.deepStrictEqual(out.violations, [])
  assert.deepStrictEqual(out.traces.filter((t) => t.response).at(-1).response.body.sort(), ['{"day":1} 1', '{"day":2} 1', '{"day":2} 2'])
  assert.deepStrictEqual([out.part_stats.w.processed, out.part_stats.w.failed], [2, 1])
})

test('a worker\'s file without on_message says so', { skip }, async () => {
  const out = await withWorker({ [FILE]: SENDER, 'w.cpp': `${HEAD}int nothing = 0;` }, [])
  assert.match(out.violations[0].message, /w\.cpp has no function void on_message\(const Message& msg\)/)
})
