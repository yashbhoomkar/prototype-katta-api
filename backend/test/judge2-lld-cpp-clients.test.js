// The clients of the C++ library beside SQL: Redis, the key-value store, queues, documents, and a worker's file. Each
// runs against the judge's own parts, so what is checked is the way there and back: names, options, values, errors.
const { test } = require('node:test')
const assert = require('node:assert')
const { skip, FILE, compile, cppRuntime, world, endpoint, ask } = require('./judge2LldCppKit')
const { cachePart, kvPart, docsPart, queuePart, cqlPart, blobPart, searchPart, streamPart, sqlPart } = require('./judge2LldKit')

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
    'return Json::array({Json(r.set_get("s", 1)), Json(r.set_get("s", 2, {.ex = 60})), r.ttl("s")});',
  ], [cachePart('cache1')])
  assert.deepStrictEqual(out.slice(0, 7), [
    [true, false, 'v', null, 60, -2], [6, 10, 9, true, 1, false, false], [['1', null, '2'], 2],
    [{ x: '1', y: '2', z: 't' }, 't', null, 4, 1], [['cid', 'ann', 'bob'], ['bob'], 1, null, 7.5, 3, 2],
    ['bob', 7.5, 0, 1, 1], [['b', 'a'], 'b', 'a', null],
  ])
  assert.match(out[7], /DataError/)
  assert.strictEqual(out[8], 'ResponseError')
  assert.deepStrictEqual(out[9], [null, '1', 60])
})

// Why its own test: the commands added with the fuller cache go through the same bridge, sets and pairs included
test('redis: sets, scored pops, geo, bits and a Lua script', { skip }, async () => {
  const out = await run('Redis r("cache1");', [
    'r.sadd("a", "y"); r.sadd("a", "x"); r.sadd("b", "x"); return Json::array({Json(r.smembers("a")), Json(r.sinter({"a", "b"})), r.sismember("a", "x"), r.scard("a"), r.srem("a", "x"), Json(r.spop("b"))});',
    'r.zadd("z", {{"ann", 5}, {"bob", 7}}); const auto low = r.zpopmin("z"); return Json::array({low[0].first, low[0].second, Json(r.zrangebyscore("z", "-inf", "+inf"))});',
    'r.setex("k", 60, "v"); r.mset({{"m", 1}}); return Json::array({r.type("k"), r.strlen("k"), r.persist("k"), Json(r.getdel("m")), r.exists("m"), r.incrbyfloat("f", 1.5)});',
    'r.geoadd("g", 13.361389, 38.115556, "p"); r.pfadd("u", "a"); r.setbit("d", 3, 1); return Json::array({Json(r.geosearch("g", 13.4, 38.1, 50)), r.pfcount("u"), r.getbit("d", 3), r.bitcount("d")});',
    'r.set("lock", "me"); return r.eval("if redis.call(\'get\',KEYS[1])==ARGV[1] then return redis.call(\'del\',KEYS[1]) end return 0", {"lock"}, {"me"});',
  ], [cachePart('cache1')])
  assert.deepStrictEqual(out, [[['x', 'y'], ['x'], true, 2, 1, 'x'], ['ann', 5, ['bob']], ['string', 1, true, '1', false, 1.5], [['p'], 1, 1, 1], 1])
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
    'for (int i = 2; i < 5; ++i) links.put({{"owner", "o"}, {"n", i}}); const auto page = links.query("#o = :o", {.names = {{"#o", "owner"}}, .values = {{":o", "o"}}, .limit = 2, .forward = false}); const auto rest = links.query("#o = :o", {.names = {{"#o", "owner"}}, .values = {{":o", "o"}}, .forward = false, .start = page.next}); return Json::array({page.items[0]["n"], page.next, rest.items.size(), rest.next});',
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

test('cql: values, one row, IF NOT EXISTS', { skip }, async () => {
  const out = await run('Cql db("rows1");', [
    'return Json::array({db.exec("INSERT INTO seen (id, at) VALUES (?, ?) IF NOT EXISTS", "a", 5), db.exec("INSERT INTO seen (id, at) VALUES (?, ?) IF NOT EXISTS", "a", 6), db.exec("INSERT INTO seen (id, at) VALUES (?, ?)", "b", 7)});',
    'return db.query_one("INSERT INTO seen (id, at) VALUES (?, ?) IF NOT EXISTS", "a", 6)->json();',
    'return Json::array({db.query("SELECT at FROM seen WHERE id = ?", "b").size(), db.query_one("SELECT at FROM seen WHERE id = ?", "b")->get<int>("at"), db.query_one("SELECT at FROM seen WHERE id = ?", "c").has_value()});',
    'try { db.query("SELECT nothing FROM seen"); } catch (const CqlUnavailable&) { return "wrong"; } catch (const CqlError&) { return "caught"; } return "missed";',
  ], [cqlPart('rows1', 'CREATE TABLE seen (id text PRIMARY KEY, at bigint);')])
  assert.deepStrictEqual(out, [[true, false, true], { '[applied]': false, id: 'a', at: 5 }, [1, 7, false], 'caught'])
})

test('blob: only a new name, contents, what is known, keys', { skip }, async () => {
  const out = await run('Blob photos("photos");', [
    'photos.put("a/1", "h\u00e9", {.content_type = "text/plain", .only_new = true, .metadata = {{"who", "x"}}}); try { photos.put("a/1", "z", {.only_new = true}); } catch (const ObjectExists&) { return *photos.get("a/1"); } return "missed";',
    'const auto known = photos.head("a/1"); return Json::array({known->size, known->content_type, Json(known->metadata), Json(photos.get("none")), photos.head("none").has_value()});',
    'photos.put("a/2", "2"); photos.put("b", "3"); photos.remove("b"); return Json::array({Json(photos.list("a/")), photos.list().size()});',
  ], [blobPart('store', 'buckets:\n  photos: {}\n')])
  assert.deepStrictEqual(out, ['hé', [3, 'text/plain', { who: 'x' }, null, false], [['a/1', 'a/2'], 2]])
})

test('search: write, find, read, remove', { skip }, async () => {
  const out = await run('Search engine("finder");', [
    'engine.index("places", "1", {{"area", "north"}, {"name", "Blue Door"}}, {.refresh = true}); const Json found = engine.search("places", {{"query", {{"term", {{"area", "north"}}}}}}); return found["hits"]["hits"][0]["_source"]["name"];',
    'return Json::array({engine.get("places", "1")->at("area"), engine.get("places", "2").has_value(), engine.remove("places", "1"), engine.remove("places", "1")});',
    'try { engine.search("places", {{"query", {{"nothing", 1}}}}); } catch (const SearchUnavailable&) { return "wrong"; } catch (const SearchError&) { return "caught"; } return "missed";',
  ], [searchPart('finder', 'indexes:\n  places:\n    fields:\n      area: {type: keyword}\n      name: {type: text}\n')])
  assert.deepStrictEqual(out, ['Blue Door', ['north', false, true, false], 'caught'])
})

test('a statement may take its values as one list', { skip }, async () => {
  const [n] = await run('Sql db("db1");', ['std::vector<Json> values{"a", 1, "b", 2}; return db.exec("INSERT INTO t (id, n) VALUES ($1, $2), ($3, $4)", values);'], [sqlPart('db1', 'CREATE TABLE t (id TEXT PRIMARY KEY, n INT);')])
  assert.strictEqual(n, 2)
})

test('sha256 is the one everybody has', { skip }, async () => {
  // Why these lengths: the end of the text falls before, at and after the place where a second block becomes needed
  const texts = ['', 'abc', 'é', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'x'.repeat(200)]
  const [got] = await run('', [`return Json::array({${texts.map((t) => `sha256(${JSON.stringify(t)})`).join(', ')}});`], [])
  assert.deepStrictEqual(got, texts.map((t) => require('node:crypto').createHash('sha256').update(t).digest('hex')))
})

test('http: a call with its body and headers, an answer that refuses, no answer at all', { skip }, async () => {
  const other = `${HEAD}struct Push { std::string text; static auto fields() { return std::tuple(field("text", &Push::text)); } };
void setup(Router& app) {
  app.post("/pushes", 201, [](const Request& r, Push body) { return Response(201, {{"text", body.text}, {"key", r.headers.at("idempotency-key")}, {"q", r.query.at("q")}}).header("X-Kind", "a"); });
  app.get("/refuse", []() -> Json { throw HttpError(409, "no"); });
}`
  const caller = `${HEAD}Http push("push", {.timeout_ms = 2000});
void setup(Router& app) {
${route('/r0', 'const auto r = push.post("/pushes", {{"text", "hi"}}, {.headers = {{"Idempotency-Key", "k"}}, .query = {{"q", "1"}}}); return Json::array({r.status, r.ok(), r.json(), r.headers.at("x-kind")});')}
${route('/r1', 'const auto r = push.get("/refuse"); try { r.expect_ok(); } catch (const HttpRefused& e) { return Json::array({r.status, r.ok(), e.what()}); } return "missed";')}
${route('/r2', 'try { push.get("/refuse"); } catch (const HttpUnavailable&) { return "no answer"; } return "answered";')}}`
  const files = { [FILE]: caller, 'w.cpp': other }
  const made = await compile(files)
  assert.ok(made.ok, JSON.stringify(made.errors))
  const runtime = await cppRuntime()
  runtime.addPrograms(made.programs)
  const parts = [{ name: 'push', kind: 'server', copies: 1, file: 'w.cpp', program: made.programs['w.cpp'].hash }]
  const out = runtime.runInWorld({ ...world(files, made.programs, { parts, endpoints: ['/r0', '/r1', '/r2'].map((p) => endpoint('GET', p)) }),
    calls: [send('GET', '/r0'), send('GET', '/r1'), { actions: [{ part: 'push', action: 'kill' }] }, send('GET', '/r2')] })
  assert.deepStrictEqual(out.traces.filter((t) => t.response).map((t) => t.response.body),
    [[201, true, { text: 'hi', key: 'k', q: '1' }, 'a'], [409, false, 'the service answered 409'], 'no answer'])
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

test('a worker of an event stream gets the record and its key', { skip }, async () => {
  const files = { [FILE]: `${HEAD}Stream votes("votes"); Redis seen("cache1");
void setup(Router& app) {
  app.post("/send/{day}", 202, [](int day) -> Json { return votes.send("k" + std::to_string(day), {{"day", day}}).offset; });
  app.get("/seen", []() -> Json { return Json(seen.lrange("all", 0, -1)); });
}`, 'w.cpp': `${HEAD}Redis seen("cache1");\nvoid on_message(const Message& msg) { seen.rpush("all", msg.key + " " + msg.json()["day"].dump() + " " + msg.id); }` }
  const made = await compile(files)
  assert.ok(made.ok, JSON.stringify(made.errors))
  const runtime = await cppRuntime()
  runtime.addPrograms(made.programs)
  const parts = [cachePart('cache1'), streamPart('ev', 'topics:\n  votes: {}\n'),
    { name: 'w', kind: 'worker', copies: 1, file: 'w.cpp', program: made.programs['w.cpp'].hash, source: { part: 'ev', topic: 'votes' } }]
  const out = runtime.runInWorld({ ...world(files, made.programs, { parts, endpoints: [endpoint('POST', '/send/{day}'), endpoint('GET', '/seen')] }),
    calls: [send('POST', '/send/1'), send('POST', '/send/2'), { advance_ms: 5000 }, send('GET', '/seen')] })
  assert.deepStrictEqual(out.violations, [])
  assert.deepStrictEqual(out.traces.filter((t) => t.response).map((t) => t.response.body), [0, 1, ['k1 1 votes-0-0', 'k2 2 votes-0-1']])
})
