// C++ designs: a compiled server in the judge's world. What it says about itself, every kind of answer, every kind of
// mistake, what a program may not do, and that a race puts all of its memory back.
const { test } = require('node:test')
const assert = require('node:assert')
const { skip, FILE, compile, cppRuntime, world, endpoint, ask, sqlPart } = require('./judge2LldCppKit')
const { ForeignHost, openModule } = require('../judge2/lld/foreign/host')

const HEAD = '#include "katta.h"\nusing namespace katta;\n'
// A server with one handler per way to answer or to go wrong. Why one file: each compile takes most of a second
const SERVER = `${HEAD}
#include <vector>
#include <cstdio>
#include <algorithm>
#include <chrono>
#include <random>
#include <stdexcept>
#include <climits>
Sql db("notes_db");
int hits = 0;
std::vector<std::string> kept;

struct Page { int limit; std::optional<std::string> after;
  static auto fields() { return std::tuple(field("limit", &Page::limit).min(1).max(50).or_else(10), field("after", &Page::after)); } };
struct Item { std::string name; std::vector<int> sizes; std::optional<double> price;
  static auto fields() { return std::tuple(field("name", &Item::name).length(1, 5), field("sizes", &Item::sizes), field("price", &Item::price)); } };

int deep(int n) { char room[64]; std::snprintf(room, sizeof room, "%d", n); return n == INT_MAX ? 0 : deep(n + 1) + room[0]; }

void setup(Router& app) {
  app.get("/plain", [](const Request& r) -> Json { return {{"method", r.method}, {"q", r.query.count("x") ? r.query.at("x") : ""}, {"agent", r.headers.count("x-agent") ? r.headers.at("x-agent") : ""}}; });
  app.get("/count", [] { ++hits; return Json{{"hits", hits}}; });
  app.get("/list/{owner}", [](std::string owner, Query<Page> page) -> Json { return {{"owner", owner}, {"limit", page->limit}, {"after", page->after ? Json(*page->after) : Json()}}; });
  app.post("/items/{id}", 201, [](int id, Item item) -> Json { return {{"id", id}, {"name", item.name}, {"n", item.sizes.size()}, {"price", item.price ? Json(*item.price) : Json()}}; });
  app.get("/empty", [] { return Response(204); });
  app.get("/header", [] { return Response(202, {{"ok", true}}).header("X-Kind", "a"); });
  app.get("/redirect", [] { return redirect("https://a.example/", 302); });
  app.get("/refuse", []() -> Json { throw HttpError(418, {{"error", "teapot"}}, {{"Retry-After", "3"}}); });
  app.get("/print", []() -> Json { std::printf("one\\ntwo\\n"); return "ok"; });
  app.get("/time", []() -> Json {
    using namespace std::chrono; const auto now = [] { return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count(); };
    const auto before = now(); std::random_device chance; const auto a = chance(), b = chance(); return {{"now", before}, {"differ", a != b}, {"a", a}, {"id", random_id(18)}}; });
  app.get("/row", []() -> Json { db.exec("INSERT INTO notes (id, text) VALUES ($1, $2)", "n1", "50% of $1"); return db.query_one("SELECT text FROM notes WHERE id = $1 AND text LIKE '50%'", "n1")->json(); });
  app.get("/truth", []() -> Json { auto row = db.query_one("SELECT 2 > 1 AS yes, 1 > 2 AS no"); return Json::array({row->get<bool>("yes"), row->get<bool>("no")}); });
  app.get("/twice", []() -> Json { try { db.exec("INSERT INTO notes (id, text) VALUES ('a', 'x')"); db.exec("INSERT INTO notes (id, text) VALUES ('a', 'y')"); } catch (const UniqueViolation&) { return "caught"; } return "missed"; });
  app.get("/toofew", []() -> Json { db.exec("INSERT INTO notes (id, text) VALUES ($1, $2)", "only one"); return "no"; });
  app.get("/throw", []() -> Json { throw std::runtime_error("no luck"); });
  app.get("/throwint", []() -> Json { throw 5; });
  app.get("/loop", []() -> Json { for (volatile int i = 0;; i = 0) {} });
  app.get("/deep", []() -> Json { return deep(0); });
  app.get("/memory", []() -> Json { std::vector<std::string> all; for (;;) all.push_back(std::string(1 << 20, 'x')); });
  app.get("/overflow", []() -> Json { int n = INT_MAX; n += static_cast<int>(kept.size()) + 1; return n; });
  app.get("/zero", []() -> Json { return 5 / static_cast<int>(kept.size()); });
  app.get("/null", []() -> Json { const Item* none = kept.empty() ? nullptr : new Item(); return none->name; });
  app.get("/index", []() -> Json { std::vector<int> v{1}; return v[kept.size() + 3]; });
  app.get("/front", []() -> Json { std::vector<Item> pages; if (kept.size() > 9) pages.push_back({}); return pages.front().name; });
  app.get("/nothing", []() -> Json { std::optional<std::string> missing; if (kept.size() > 9) missing = "x"; return *missing; });
  app.get("/nan", []() -> Json { return {{"average", 0.0 / static_cast<double>(kept.size())}}; });
  app.get("/refusenan", []() -> Json { throw HttpError(400, 0.0 / static_cast<double>(kept.size())); });
  app.get("/exit", []() -> Json { std::exit(0); });
  app.get("/grow", []() -> Json { for (int i = 0; i < 4; ++i) kept.push_back(std::string(1 << 20, 'k')); ++hits;
    const int n = db.exec("UPDATE notes SET text = 'z' WHERE id = 'none'"); db.exec("INSERT INTO notes (id, text) VALUES ($1, 't') ON CONFLICT DO NOTHING", hits * 1000 + kept.size());
    return {{"n", n}, {"kept", kept.size()}, {"hits", hits}}; });
}
`
const LINE = (text) => SERVER.split('\n').findIndex((l) => l.includes(text)) + 1
const PARTS = [sqlPart('notes_db', 'CREATE TABLE notes (id TEXT PRIMARY KEY, text TEXT NOT NULL);')]
const go = (calls, options) => ask(SERVER, calls, { parts: PARTS, ...options })
const answers = (out) => out.traces.map((t) => t.response)

test('a compiled server answers: values, headers, no body, redirects, refusals, its own memory', { skip }, async () => {
  const out = await go([['GET', '/plain', undefined, { query: { x: 'é"\n' }, headers: { 'X-Agent': 'z' } }], ['GET', '/list/{owner}'.replace('{owner}', 'ann'), undefined, { query: { limit: '7' } }],
    ['GET', '/empty'], ['GET', '/header'], ['GET', '/redirect'], ['GET', '/refuse'], ['GET', '/count'], ['GET', '/count'], ['GET', '/count'], ['GET', '/print'], ['GET', '/row'], ['GET', '/twice'], ['GET', '/truth']])
  assert.deepStrictEqual(out.violations, [])
  const [plain, list, empty, header, moved, refused, ...rest] = answers(out)
  assert.deepStrictEqual(plain.body, { method: 'GET', q: 'é"\n', agent: 'z' })
  assert.deepStrictEqual(list.body, { owner: 'ann', limit: 7, after: null })
  assert.deepStrictEqual([empty.status_code, empty.body], [204, null])
  assert.deepStrictEqual([header.status_code, header.body, header.headers['x-kind']], [202, { ok: true }, 'a'])
  assert.deepStrictEqual([moved.status_code, moved.headers.location], [302, 'https://a.example/'])
  assert.deepStrictEqual([refused.status_code, refused.body, refused.headers['retry-after']], [418, { error: 'teapot' }, '3'])
  // Why 1, 1, 2: two copies take turns and share nothing, as two processes
  assert.deepStrictEqual(rest.slice(0, 3).map((r) => r.body.hits), [1, 1, 2])
  // Why the last: the database gives a computed truth back as 1 or 0, and get<bool> must still read it
  assert.deepStrictEqual(rest.slice(4).map((r) => r.body), [{ text: '50% of $1' }, 'caught', [true, false]])
  assert.ok(JSON.stringify(out).includes('two'), 'what it printed is in the log')
})

// The first secrets.token_urlsafe(18) of Python's world with seed 1
const TOKEN = 'oBL8D-S6n6x6u-2Mf_YQJduV'
test('time and chance are the world\'s: the same seed gives the same run', { skip }, async () => {
  const [a, b, c] = await Promise.all([go([['GET', '/time']]), go([['GET', '/time']]), go([['GET', '/time']], { seed: 2 })])
  assert.strictEqual(answers(a)[0].body.differ, true)
  // Why the exact text: it is what Python's secrets.token_urlsafe(18) gives first in this world, and a description's example may hold it
  assert.strictEqual(answers(a)[0].body.id, TOKEN)
  assert.deepStrictEqual(answers(a), answers(b))
  assert.notStrictEqual(answers(a)[0].body.a, answers(c)[0].body.a)
})

// Why against a Python twin and not against a written text: the two languages must refuse with the same words
test('a value of the wrong type, length or range gets exactly the 422 a Python server gives', { skip }, async () => {
  const python = `
from katta import APIRouter, BaseModel, Field
router = APIRouter()
class Item(BaseModel):
    name: str = Field(min_length=1, max_length=5)
    sizes: list
    price: float | None = None
@router.post("/items/{id}", status_code=201)
def make(id: int, item: Item):
    return {"id": id, "name": item.name, "n": len(item.sizes), "price": item.price}
@router.get("/list/{owner}")
def show(owner: str, limit: int = 10, after: str | None = None):
    return {"owner": owner, "limit": limit, "after": after}
`
  const calls = [['POST', '/items/4', { name: 'abc', sizes: [1], price: 2 }], ['POST', '/items/x', { name: 'abc', sizes: [] }], ['POST', '/items/4', { name: '', sizes: [] }],
    ['POST', '/items/4', { name: 'abcdef', sizes: 3 }], ['POST', '/items/4', {}], ['POST', '/items/4', [1]], ['POST', '/items/4'], ['POST', '/items/4', { name: 5, sizes: [], price: 'cheap' }],
    ['GET', '/list/a', undefined, { query: { limit: 'x' } }], ['GET', '/list/a', undefined, { query: { after: 'z' } }]]
  const endpoints = [endpoint('POST', '/items/{id}'), endpoint('GET', '/list/{owner}')]
  const cpp = await go(calls, { endpoints })
  const runtime = await cppRuntime()
  const setup = world(SERVER, { [FILE]: { hash: null } }, { endpoints })
  const twin = runtime.runInWorld({ ...setup, files: { 'srv.py': python }, parts: [{ name: 'srv', kind: 'server', copies: 2, file: 'srv.py' }],
    calls: calls.map(([method, path, body, extra]) => ({ send: { method, path, ...(body === undefined ? {} : { body }), ...extra } })) })
  assert.deepStrictEqual([cpp.violations, twin.violations], [[], []])
  assert.deepStrictEqual(answers(cpp), answers(twin))
  assert.deepStrictEqual(answers(cpp).map((r) => r.status_code), [201, 422, 422, 422, 422, 422, 422, 422, 422, 200])
  // A query's own limits have no Python twin here: the judge's Python has no Query(...)
  const limits = answers(await go([['GET', '/list/a', undefined, { query: { limit: '0' } }], ['GET', '/list/a', undefined, { query: { limit: '51' } }]], { endpoints }))
  assert.deepStrictEqual(limits.map((r) => [r.status_code, r.body.detail[0].loc]), [[422, ['query', 'limit']], [422, ['query', 'limit']]])
})

// [path, kind, the line's own text or null]. Why the line matters: it is what the reader is shown
const MISTAKES = [
  ['/toofew', 'ProgrammingError', '"only one"'], ['/throw', 'std::runtime_error', null], ['/throwint', 'int', null], ['/loop', 'TimeLimitExceeded', null],
  ['/deep', 'RecursionLimitExceeded', null], ['/memory', 'MemoryLimitExceeded', null], ['/overflow', 'IntegerOverflow', 'n += '], ['/zero', 'DivisionByZero', '5 / '],
  ['/null', 'NullPointer', 'none->name'], ['/index', 'LibraryCheck', 'v[kept'], ['/front', 'LibraryCheck', 'pages.front'], ['/nothing', 'LibraryCheck', '*missing'], ['/exit', 'ProgramExit', null],
]
test('every mistake ends its own request with a 500, and the server goes on', { skip }, async () => {
  for (const [path, kind, text] of MISTAKES) {
    const out = await go([['GET', path], ['GET', '/count'], ['GET', '/count'], ['GET', '/count']])
    const [bad, ...after] = out.traces
    assert.strictEqual(bad.response.status_code, 500, path)
    assert.strictEqual(bad.error && bad.error.kind, kind, `${path}: ${JSON.stringify(bad.error)}`)
    if (text) assert.deepStrictEqual([bad.error.file, bad.error.line], [FILE, LINE(text)], path)
    assert.deepStrictEqual(after.map((t) => t.response.status_code), [200, 200, 200], path)
  }
})

// Why asked twice of one schedule: request A grows its memory by 4 MB and counts, is stopped at its call, and starts
// again later. If one byte or one global stayed, the second attempt would count 2 or keep 8 strings.
test('a race puts back a program\'s whole memory, also when it had grown before the stop', { skip }, async () => {
  const runtime = await cppRuntime()
  const made = await compile(SERVER)
  runtime.addPrograms(made.programs)
  const send = { send: { method: 'GET', path: '/grow' } }
  const setup = world(SERVER, made.programs, { parts: PARTS, copies: 1, endpoints: [endpoint('GET', '/grow')] })
  const out = runtime.runRace({ ...setup, setup: [send, send], requests: [{ ...send, request_id: 'A' }, { ...send, request_id: 'B' }] })
  assert.strictEqual(out.error ?? null, null)
  // Each racing send runs on a copy of its own, and each copy answered one request before
  for (const s of out.schedules) for (const r of s.responses) assert.deepStrictEqual(r.response.body, { n: 0, kept: 8, hits: 2 }, s.label)
})

test('mistakes in the file are told at their line before any request', { skip }, async () => {
  const build = async (body, parts = []) => (await ask(`${HEAD}${body}`, [['GET', '/a']], { parts })).violations.map((v) => [v.line, v.message])
  assert.deepStrictEqual(await build('int x;'), [[1, 'srv.cpp has no function void setup(Router& app)']])
  assert.deepStrictEqual(await build('Sql db("gone");\nvoid setup(Router& app) {}'), [[3, "there is no SQL database called 'gone' on the canvas"]])
  assert.match((await build('void setup(Router& app) {\n app.get("/a/{b}", [] { return Json(1); });\n}'))[0].join(' '), /^4 the path \/a\/\{b\} has 1 values but its handler takes 0/)
  assert.match((await build('void setup(Router& app) {\n app.get("/a", [](int b) { return Json(b); });\n}'))[0].join(' '), /^4 the handler of GET \/a takes more values/)
  assert.match((await build('void setup(Router& app) { throw std::runtime_error("not today"); }'))[0][1], /std::runtime_error: not today/)
  assert.match((await build('int zero = 0; int bad = 1 / zero;\nvoid setup(Router& app) {}'))[0].join(' '), /^3 DivisionByZero/)
  // Why refused at the start: every copy would write its own, and no arrow has been checked yet
  assert.match((await build('Sql db("notes_db");\nvoid setup(Router& app) { db.exec("DELETE FROM notes"); }', PARTS))[0][1], /only while a request is handled/)
  assert.match((await build('void setup(Router& app) { for (volatile int i = 0;; i = 0) {} }'))[0][1], /TimeLimitExceeded/)
})

test('the compiler\'s words reach the reader with their own line', { skip }, async () => {
  const errors = async (files) => { const out = await compile(files); assert.strictEqual(out.ok, false); return out.errors.map((e) => [e.file, e.line, e.message]) }
  assert.match((await errors(`${HEAD}void setup(Router& app) {\n  int x = "a";\n}`))[0].join(' '), /^srv.cpp 4 cannot initialize a variable of type 'int'/)
  assert.deepStrictEqual((await errors(`${HEAD}void setup(Router& app) {\n  app.get("/a", [](std::string id) { });\n}`))[0], [FILE, 4, 'a handler must return Json or a Response'])
  assert.match((await errors(`${HEAD}int left();\nvoid setup(Router& app) { left(); }`))[0].join(' '), /left\(\) is declared but never written/)
  assert.match((await errors(`${HEAD}#include <mutex>\nvoid setup(Router& app) {}`))[0].join(' '), /^srv.cpp 3 <mutex> is not available: a lock in memory/)
  assert.match((await errors(`${HEAD}#include "/etc/passwd"\nvoid setup(Router& app) {}`))[0][2], /neither a file of yours/)
  assert.match((await errors(`${HEAD}const char x[] = {\n#embed "/etc/passwd"\n};`))[0].join(' '), /^srv.cpp 4 #embed is not available/)
  // Why allowed: words in a comment or a text are not code
  assert.strictEqual((await compile(`${HEAD}// asm __has_include\nconst char* a = "#embed asm";\nvoid setup(Router& app) {}`)).ok, true)
})

test('a file name can never be a compiler option', { skip }, async () => {
  for (const name of ['@args.cpp', '-o/tmp/x.cpp', 'lib/-x.cpp', 'a b.cpp', '../x.cpp']) {
    const out = await compile({ [FILE]: `${HEAD}void setup(Router& app) {}`, [name]: '' })
    assert.deepStrictEqual([out.ok, out.errors[0].file], [false, name])
  }
})

// Why the server's memory is asked after it: an answer that cannot be written is one request's error, not a crash
test('an answer that is not finite is a 500 and the server keeps its memory', { skip }, async () => {
  const out = await go([['GET', '/count'], ['GET', '/nan'], ['GET', '/refusenan'], ['GET', '/count']], { copies: 1 })
  assert.deepStrictEqual(out.traces.map((t) => t.response.status_code), [200, 500, 500, 200])
  assert.deepStrictEqual(out.traces.slice(1, 3).map((t) => t.error.message), Array(2).fill('a number that is not finite cannot be written as JSON'))
  const counts = out.traces.filter((t) => t.response.body.hits)
  assert.ok(new Set(counts.map((t) => `${t.hops.at(-1).copy}:${t.response.body.hits}`)).size === 2)
})

test('a file can be split: a header and a second .cpp are linked in', { skip }, async () => {
  const out = await ask({ [FILE]: `${HEAD}#include "lib/add.h"\nvoid setup(Router& app) { app.get("/a", [] { return Json(add(2, 3)); }); }`,
    'lib/add.h': '#pragma once\nint add(int a, int b);\n', 'lib/add.cpp': '#include "add.h"\nint add(int a, int b) { return a + b; }\n' }, [['GET', '/a']])
  assert.strictEqual(answers(out)[0].body, 5)
})

// ---- the door itself: a program is a stranger's and may send anything ----

// Writes to the door directly, as a program that has its own copy of the import could
const FORGER = `${HEAD}
extern "C" { int door(const char*, int) __asm__("host"); }
Sql db("notes_db");
void setup(Router& app) {}`
// Why each of them: streams, format, regex and the C library's dates all ask an operating system for something at link time
test('what C++ has for text and dates works, in UTC', { skip }, async () => {
  const out = await ask(`${HEAD}#include <chrono>
#include <ctime>
#include <format>
#include <iostream>
#include <regex>
#include <sstream>
void setup(Router& app) { app.get("/a", []() -> Json {
  std::istringstream in("1 2"); int a = 0, b = 0; in >> a >> b;
  std::ostringstream day; day << std::chrono::year_month_day{std::chrono::sys_days{std::chrono::days{59}}};
  const std::time_t t = 1709210096; char text[40]; std::strftime(text, sizeof text, "%F %T %j %a", std::gmtime(&t));
  std::tm later = *std::localtime(&t); later.tm_mday += 1;
  std::cout << "seen" << std::endl;
  return Json::array({a + b, day.str(), text, std::mktime(&later) - t, later.tm_mon, std::format("{:04d} {:.2f}", 7, 2.5), std::regex_match("2024-01-02", std::regex("\\\\d{4}-\\\\d{2}-\\\\d{2}")), std::getenv("PATH") == nullptr}); }); }`, [['GET', '/a']])
  assert.deepStrictEqual(answers(out)[0].body, [3, '1970-03-01', '2024-02-29 12:34:56 060 Thu', 86400, 2, '0007 2.50', true, true])
  assert.ok(JSON.stringify(out).includes('seen'), 'std::cout is in the log')
})

test('assembler names and foreign imports are refused by the text check', { skip }, async () => {
  const out = await compile(FORGER)
  assert.deepStrictEqual([out.ok, out.errors[0].line], [false, 4])
})

test('forged questions are answered with an error, never with a part', { skip }, async () => {
  const runtime = await cppRuntime()
  const made = await compile(`${HEAD}Sql db("notes_db");\nvoid setup(Router& app) { app.get("/a", [] { return db.query("SELECT 1 AS x").front().json(); }); }`)
  runtime.addPrograms(made.programs)
  const host = runtime._host
  const real = host.answer
  const ask = (question) => {
    // Why in the place of the real question: only a program that is running may ask
    host.answer = (text) => {
      const forged = typeof question === 'string' ? question : JSON.stringify({ ...JSON.parse(text), ...question })
      seen = real(forged)
      return real(text)
    }
    let seen
    const out = runtime.runInWorld({ ...world('', made.programs, { parts: [...PARTS, sqlPart('other_db', 'CREATE TABLE t (id TEXT PRIMARY KEY);')], endpoints: [endpoint('GET', '/a')] }), calls: [{ send: { method: 'GET', path: '/a' } }] })
    assert.deepStrictEqual(out.traces[0].response.body, { x: 1 }, 'the program itself goes on')
    return JSON.parse(seen).error.message
  }
  try {
    assert.match(ask({ part: 'other_db' }), /was not declared/)
    assert.match(ask({ client: 'redis' }), /was not declared/)
    assert.match(ask({ part: ['notes_db'] }), /unhashable|was not declared/)
    assert.match(ask({ op: 'abandon' }), /no operation 'abandon'/)
    assert.match(ask({ op: '__class__' }), /no operation/)
    assert.match(ask({ args: { a: 1 } }), /list of arguments/)
    assert.match(ask({ args: ['SELECT 1'] }), /./)
    assert.match(ask({ op: 'exit', args: [-1, true] }), /transaction is ended with/)
    assert.match(ask({ client: 'world', op: 'random', args: [1e9] }), /no operation/)
    assert.match(ask({ client: 'world', op: 'sleep', args: [1e12] }), /at most/)
    assert.match(ask({ client: 'world', op: 'eval', args: [1] }), /no operation/)
    assert.match(ask('not json'), /Expecting value/)
    assert.match(ask('[]'), /./)
    assert.match(ask(`"${'x'.repeat(1024 * 1024)}"`), /at most 1024 KiB/)
  } finally {
    host.answer = real
  }
})

// A tiny binary by hand: header, then the sections given as [id, bytes]
const wasm = (...sections) => new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...sections.flatMap(([id, bytes]) => [id, bytes.length, ...bytes])])
const text = (t) => [t.length, ...Buffer.from(t)]
test('the host starts no module that is not one of ours', () => {
  const type = [1, [1, 0x60, 0, 0]]
  assert.throws(() => openModule(wasm(type, [2, [1, ...text('env'), ...text('fetch'), 0, 0]])), /asks for env.fetch/)
  assert.throws(() => openModule(wasm(type, [2, [1, ...text('katta'), ...text('eval'), 0, 0]])), /asks for katta.eval/)
  assert.throws(() => openModule(wasm(type)), /has no memory/)
  const names = ['memory', '__stack_pointer', '_initialize', 'katta_room', 'katta_text', 'katta_start', 'katta_run']
  const exports = (extra = []) => [7, [names.length + extra.length, ...names.flatMap((n) => [...text(n), n === 'memory' ? 2 : 0, 0]), ...extra.flat()]]
  const withMemory = (limits, globals = [], extra = []) => wasm(type, [3, [1, 0]], [5, [1, ...limits]], ...globals, exports(extra), [10, [1, 2, 0, 0x0b]])
  const twoPages = [1, 1, 2]
  openModule(withMemory(twoPages))
  assert.throws(() => openModule(withMemory([0, 1])), /more memory than allowed/)
  assert.throws(() => openModule(withMemory([1, 1, 0x81, 0x08])), /more memory than allowed/)
  const global = [6, [2, 0x7f, 1, 0x41, 0x80, 1, 0x0b, 0x7e, 0, 0x42, 1, 0x0b]]
  assert.throws(() => openModule(withMemory(twoPages, [global])), /cannot be put back/)
  openModule(withMemory(twoPages, [global], [[...text('sp'), 3, 0]]))
})

test('more copies than fit rest as what they changed, and keep it', { skip }, async () => {
  const made = await compile(SERVER)
  const host = new ForeignHost()
  host.add(made.programs)
  host.connect(() => null, () => {})
  const ids = Array.from({ length: 300 }, () => host.open(made.programs[FILE].hash))
  const message = (path) => JSON.stringify({ route: path, path: [], query: {} })
  for (const id of ids) assert.strictEqual(host.start(id, 1e6)[0], '+')
  for (let round = 1; round <= 2; round++) for (const id of ids) assert.match(host.run(id, message(1), 1e6), new RegExp(`"hits":${round}\\b`))
  assert.ok([...host.copies.values()].filter((c) => c.copy).length <= 12)
  // Why this number: a server of 2,600 copies must stay inside the limit of all copies together
  assert.ok(host.bytes() / ids.length < 192 * 1024 * 1024 / 3000 + 12 * 524288 / ids.length, `${host.bytes()} bytes`)
})

// Why: a browser sets aside gigabytes of addresses for each memory, so one Chrome tab had room for 59 and the reader's right code answered 500.
// The stand-in refuses as that browser did, by what the host holds
test('a browser with room for few memories runs every copy of two programs, and they keep what they know', { skip }, async () => {
  const two = await Promise.all([SERVER, `${SERVER}\nint more = 1;\n`].map((text) => compile(text)))
  const host = new ForeignHost()
  const held = () => [...host.copies.values()].filter((c) => c.copy).length + [...host.programs.values()].reduce((sum, p) => sum + p.idle.length, 0)
  const Real = WebAssembly.Instance
  let room = 3
  let refused = 0
  let most = 0
  WebAssembly.Instance = function (...args) {
    if (held() >= room) { refused++; throw new RangeError('WebAssembly.Instance(): Out of memory: Cannot allocate Wasm memory for new instance') }
    return new Real(...args)
  }
  try {
    for (const made of two) host.add(made.programs)
    host.connect(() => null, () => {})
    const ids = Array.from({ length: 60 }, (_, i) => host.open(two[i % 2].programs[FILE].hash))
    const count = JSON.stringify({ route: 1, path: [], query: {} })
    const rounds = (from, to) => { for (let round = from; round <= to; round++) for (const id of ids) { assert.match(host.run(id, count, 1e6), new RegExp(`"hits":${round}\\b`)); most = Math.max(most, held()) } }
    for (const id of ids) assert.strictEqual(host.start(id, 1e6)[0], '+')
    rounds(1, 2)
    assert.ok(refused > 0)
    // and with room enough it stays at its own number
    room = Infinity
    rounds(3, 4)
    assert.ok(most <= 12, `${most} instances`)
    // the next Run starts with nothing of this one, but for copies that are still open
    for (const id of ids) host.close(id)
    assert.ok(held() > 0)
    host.add(two[0].programs)
    assert.equal(held(), 0)
  } finally {
    WebAssembly.Instance = Real
  }
})
