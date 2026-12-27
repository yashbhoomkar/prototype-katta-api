// tests: the search engine part simulator and the reader's `search` client (plan phase L4b, 24-FORMATS.md section 7):
// opensearch-py's document and search calls with their exact replies, near-real-time refresh on the simulated clock,
// the Query DSL subset with deterministic BM25 ordering, sorting and paging, opensearch-py's errors, faults, the
// `<name>.yaml` file checks and determinism.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, searchPart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

// Why every mapped type: each query and sort rule depends on the field type; `fast` refreshes every 500 ms and
// `manual` only when asked, for the refresh tests.
const FILE = `# finder.yaml
indexes:
  restaurants:
    fields:
      name:     {type: text}
      cuisine:  {type: keyword}
      rating:   {type: float}
      seats:    {type: integer}
      opened:   {type: date}
      open_now: {type: boolean}
      location: {type: geo_point}
      address.city: {type: keyword}
  fast:
    fields:
      title: {type: text}
    refresh_interval: 500ms
  manual:
    fields:
      title: {type: text}
    refresh_interval: -1
`
const store = (text = FILE) => searchPart('finder', text)
const prelude = `from katta import search, TransportError, NotFoundError, ConflictError, RequestError, SerializationError, ImproperlyConfigured, OpenSearchConnectionError, OpenSearchConnectionTimeout
es = search("finder")
R = "restaurants"
def err(fn):
    try:
        fn()
        return "ok"
    except TransportError as e:
        return [type(e).__name__, e.status_code, e.error, e.info["error"]["reason"] if isinstance(e.info, dict) and "error" in e.info else None]
def ids(resp):
    return [h["_id"] for h in resp["hits"]["hits"]]
def seed():
    docs = [("r1", {"name": "Slice Corner Pizza", "cuisine": "pizza", "rating": 4.1, "seats": 20, "opened": "2020-05-01", "open_now": True, "address": {"city": "Pune"}}),
            ("r2", {"name": "Pizza Pizza Pizza", "cuisine": "pizza", "rating": 3.5, "seats": 40, "opened": "2018-01-15", "open_now": False, "address": {"city": "Mumbai"}}),
            ("r3", {"name": "Golden Dragon Noodles", "cuisine": "chinese", "rating": 4.6, "seats": 60, "opened": "2021-11-30T18:00:00Z", "open_now": True, "address": {"city": "Pune"}}),
            ("r4", {"name": "Noodle Bar and Pizza Oven with a very long name indeed", "cuisine": "fusion", "rating": "4.1", "opened": 1600000000000, "address": {"city": "Delhi"}}),
            ("r5", {"name": "Dosa Palace", "cuisine": ["south-indian", "breakfast"], "rating": 3.9, "seats": 15, "open_now": True})]
    for i, d in docs:
        es.index(index=R, id=i, body=d)
    es.indices.refresh(index=R)
`

// Runs `body` (reader code after the prelude) as one request and returns its response, failing on a trace error.
async function respond(body, opts = {}) {
  const { trace, result } = await runWorld({ code: prelude + body, parts: [store()], ...opts })
  assert.ok(result.ok, `world refused: ${JSON.stringify(result.violations)}`)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// Builds a store from `text`, expects the world to refuse it, and returns the first violation.
async function fileRefusal(text) {
  const { result } = await runWorld({ code: 'def handle():\n    return 1\n', parts: [store(text)] })
  assert.strictEqual(result.ok, false, `expected a refusal for:\n${text}`)
  return result.violations[0]
}

// ---- documents ----------------------------------------------------------------------------------------------------

// Why: the reply shapes are the contract the reader codes against (24 section 7.3): result created then updated,
// _version and _seq_no counting, get with found and _source, delete with result deleted.
test('index, get, delete: exact opensearch-py replies, versions and sequence numbers', async () => {
  const r = await respond(`
def handle():
    out = [es.index(index=R, id="r1", body={"name": "Slice Corner", "cuisine": "pizza", "rating": 4.1})]
    out.append(es.index(index=R, id="r1", body={"name": "Slice Corner", "cuisine": "pizza", "rating": 4.3}))
    got = es.get(index=R, id="r1")
    got["_source"]["rating"] = 0
    out.append(got)
    out.append(es.get(index=R, id="r1")["_source"]["rating"])
    out.append(es.delete(index=R, id="r1"))
    out.append(es.index(index=R, id="r1", body={"name": "Back"})["_version"])
    return out
`)
  assert.deepStrictEqual(r[0], { _index: 'restaurants', _id: 'r1', _version: 1, result: 'created', _shards: { total: 1, successful: 1, failed: 0 }, _seq_no: 0, _primary_term: 1 })
  assert.deepStrictEqual([r[1].result, r[1]._version, r[1]._seq_no], ['updated', 2, 1])
  assert.deepStrictEqual(r[2], { _index: 'restaurants', _id: 'r1', _version: 2, _seq_no: 1, _primary_term: 1, found: true, _source: { name: 'Slice Corner', cuisine: 'pizza', rating: 0 } })
  assert.strictEqual(r[3], 4.3)
  assert.deepStrictEqual(r[4], { _index: 'restaurants', _id: 'r1', _version: 3, result: 'deleted', _shards: { total: 1, successful: 1, failed: 0 }, _seq_no: 2, _primary_term: 1 })
  assert.strictEqual(r[5], 4)
})

// Why: opensearch-py raises for every 404 and 409; a missing document's `error` is the raw body (it has no "error"
// key), a missing index's is its type; op_type=create (and create()) refuse an existing id (24 section 7.2).
test('errors: NotFoundError for a missing doc, index or delete; ConflictError for create on an existing id', async () => {
  const r = await respond(`
def handle():
    es.index(index=R, id="r1", body={"name": "x"})
    out = [err(lambda: es.get(index=R, id="nope")), err(lambda: es.get(index="ghosts", id="1")),
           err(lambda: es.delete(index=R, id="nope")),
           err(lambda: es.index(index=R, id="r1", body={"name": "y"}, op_type="create")),
           err(lambda: es.create(index=R, id="r1", body={"name": "y"})),
           es.create(index=R, id="r2", body={"name": "z"})["result"]]
    try:
        es.get(index="ghosts", id="1")
    except NotFoundError as e:
        out.append(str(e))
    out.append(es.get(index=R, id="r1")["_source"])
    return out
`)
  assert.deepStrictEqual(r[0], ['NotFoundError', 404, '{"_index":"restaurants","_id":"nope","found":false}', null])
  assert.deepStrictEqual(r[1], ['NotFoundError', 404, 'index_not_found_exception', 'no such index [ghosts]'])
  assert.deepStrictEqual(r[2].slice(0, 2), ['NotFoundError', 404])
  assert.match(r[2][2], /"result":"not_found"/)
  assert.deepStrictEqual(r[3], ['ConflictError', 409, 'version_conflict_engine_exception', '[r1]: version conflict, document already exists (current version [1])'])
  assert.deepStrictEqual(r[4], r[3])
  assert.strictEqual(r[5], 'created')
  assert.strictEqual(r[6], "NotFoundError(404, 'index_not_found_exception', 'no such index [ghosts]')")
  assert.deepStrictEqual(r[7], { name: 'x' })
})

// Why: a document the mapping cannot hold is refused with mapper_parsing_exception (400); the client refuses what JSON
// cannot carry (SerializationError) and converts what opensearch-py converts; an id left out is generated (20 chars,
// from the seed); required arguments are checked as opensearch-py checks them.
test('documents: mapping errors, serialization, generated ids, required arguments', async () => {
  const r = await respond(`
import datetime
from decimal import Decimal
def handle():
    out = [err(lambda: es.index(index=R, id="b1", body={"rating": "five"})),
           err(lambda: es.index(index=R, id="b2", body={"seats": 1.5e12})),
           err(lambda: es.index(index=R, id="b3", body={"location": {"lat": 99, "lon": 0}})),
           err(lambda: es.index(index=R, id="b4", body={"cuisine": {"a": 1}}))]
    try:
        es.index(index=R, id="s", body={"tags": {"a", "b"}})
    except SerializationError as e:
        out.append(type(e).__name__)
    es.index(index=R, id="d", body={"opened": datetime.datetime(2026, 2, 3, 4, 5, 6), "rating": Decimal("4.5"), "extra": {"x": [1, 2]}})
    out.append(es.get(index=R, id="d")["_source"])
    gen = es.index(index=R, body={"name": "auto"})
    out.append([gen["result"], len(gen["_id"]), es.get(index=R, id=gen["_id"])["found"]])
    try:
        es.get(index=R, id="")
    except ValueError as e:
        out.append(str(e))
    try:
        es.index(index=R, body={"name": "x"}, routing="a")
    except RequestError as e:
        out.append(e.error)
    try:
        es.index(index=R, body={"name": "x"}, colour="red")
    except TypeError as e:
        out.append(str(e))
    try:
        es.bulk(body=[])
    except ValueError as e:
        out.append(str(e))
    return out
`)
  assert.deepStrictEqual(r[0], ['RequestError', 400, 'mapper_parsing_exception', "failed to parse field [rating] of type [float] in document with id 'b1'. Preview of field's value: 'five'"])
  assert.strictEqual(r[1][2], 'mapper_parsing_exception')
  assert.match(r[2][3], /field \[location\] of type \[geo_point\]/)
  assert.match(r[3][3], /field \[cuisine\] of type \[keyword\]/)
  assert.strictEqual(r[4], 'SerializationError')
  assert.deepStrictEqual(r[5], { opened: '2026-02-03T04:05:06', rating: 4.5, extra: { x: [1, 2] } })
  assert.deepStrictEqual(r[6], ['created', 20, true])
  assert.strictEqual(r[7], "Empty value passed for a required argument 'id'.")
  assert.strictEqual(r[8], 'illegal_argument_exception')
  assert.strictEqual(r[9], "index() got an unexpected keyword argument 'colour'")
  assert.strictEqual(r[10], "Empty value passed for a required argument 'body'.")
})

// ---- refresh ------------------------------------------------------------------------------------------------------

// Why: near real time is the lesson of 24 section 7.2: index then search at once sees nothing, get sees it at once,
// and the document becomes searchable at the next refresh tick of the simulated clock (1 s from capacity.yaml).
test('refresh: searchable only after the next 1 s tick; get is real time; an update and a delete wait for the tick too', async () => {
  const code = prelude + `
def write():
    es.index(index=R, id="a", body={"name": "Pizza Place"})
    return [es.search(index=R, body={"query": {"match": {"name": "pizza"}}})["hits"]["total"]["value"], es.get(index=R, id="a")["found"]]
def find():
    return [h["_source"]["name"] for h in es.search(index=R, body={"query": {"match_all": {}}})["hits"]["hits"]]
def rename():
    es.index(index=R, id="a", body={"name": "Burger Place"})
    return [find(), es.get(index=R, id="a")["_source"]["name"]]
def drop():
    es.delete(index=R, id="a")
    return find()
`
  const { traces } = await runWorld({ code, parts: [store()], calls: [
    { module: 'app', function: 'write' }, { module: 'app', function: 'find', advance_ms: 900 },
    { module: 'app', function: 'find', advance_ms: 100 }, { module: 'app', function: 'rename' },
    { module: 'app', function: 'find', advance_ms: 1000 }, { module: 'app', function: 'drop' },
    { module: 'app', function: 'find', advance_ms: 1000 }] })
  assert.deepStrictEqual(traces.map((t) => t.response), [[0, true], [], ['Pizza Place'],
    [['Pizza Place'], 'Burger Place'], ['Burger Place'], ['Burger Place'], []])
})

// Why: the three ways to publish a write: refresh=True now, refresh="wait_for" holds the reply until the next tick
// (the wait is the hop's latency), indices.refresh() on demand; a custom interval moves the ticks, -1 stops them, and
// wait_for with refresh disabled waits until the client's 10 s timeout (the write itself is kept).
test('refresh: refresh=True, refresh="wait_for" (latency to the tick), indices.refresh, 500ms and -1 intervals', async () => {
  const code = prelude + `
def count(index):
    return es.search(index=index, body={"query": {"match_all": {}}})["hits"]["total"]["value"]
def forced():
    r = es.index(index=R, id="a", body={"name": "x"}, refresh=True)
    return [r.get("forced_refresh"), count(R)]
def waited():
    es.index(index=R, id="b", body={"name": "x"}, refresh="wait_for")
    return count(R)
def fast():
    es.index(index="fast", id="a", body={"title": "x"})
    return count("fast")
def manual():
    es.index(index="manual", id="a", body={"title": "x"})
    return count("manual")
def manual_refresh():
    before = count("manual")
    es.indices.refresh(index="manual")
    return [before, count("manual")]
def manual_wait():
    try:
        es.index(index="manual", id="b", body={"title": "y"}, refresh="wait_for")
    except OpenSearchConnectionTimeout as e:
        return [str(e), es.get(index="manual", id="b")["found"]]
`
  const { traces } = await runWorld({ code, parts: [store()], calls: [
    { module: 'app', function: 'forced' }, { module: 'app', function: 'waited', advance_ms: 300 },
    { module: 'app', function: 'fast' }, { module: 'app', function: 'count', args: ['fast'], advance_ms: 500 },
    { module: 'app', function: 'manual' }, { module: 'app', function: 'count', args: ['manual'], advance_ms: 60000 },
    { module: 'app', function: 'manual_refresh' }, { module: 'app', function: 'manual_wait' }] })
  assert.deepStrictEqual(traces[0].response, [true, 1])
  assert.strictEqual(traces[1].response, 2)
  const waitHop = traces[1].hops.find((h) => h.operation === 'index')
  assert.strictEqual(waitHop.end_ms, 1000)          // held until the tick at 1 s
  assert.strictEqual(traces[2].response, 0)
  assert.strictEqual(traces[3].response, 1)
  assert.strictEqual(traces[4].response, 0)
  assert.strictEqual(traces[5].response, 0)
  assert.deepStrictEqual(traces[6].response, [0, 1])
  assert.deepStrictEqual(traces[7].response, ["ConnectionTimeout caused by - ReadTimeoutError(HTTPConnectionPool(host='finder', port=9200): Read timed out. (read timeout=10))", true])
  const timeoutHop = traces[7].hops.find((h) => h.operation === 'index')
  assert.strictEqual(timeoutHop.end_ms - timeoutHop.start_ms, 10000)
})

// Why: review finding: wait_for with a tick beyond the client's 10 s timeout used to hold the reply for the whole
// interval; the client gives up at its timeout (latency = timeout) as in the disabled case, and the write still
// becomes searchable at the tick.
test('refresh: wait_for with the next tick past the 10 s client timeout times out at 10 s; the write stays applied', async () => {
  const slow = FILE + `  slow:
    fields:
      title: {type: text}
    refresh_interval: 30s
`
  const code = prelude + `
def count(index):
    return es.search(index=index, body={"query": {"match_all": {}}})["hits"]["total"]["value"]
def slow_wait():
    try:
        es.index(index="slow", id="a", body={"title": "x"}, refresh="wait_for")
        return "replied"
    except OpenSearchConnectionTimeout as e:
        return [type(e).__name__, es.get(index="slow", id="a")["found"]]
`
  const { traces } = await runWorld({ code, parts: [store(slow)], calls: [
    { module: 'app', function: 'slow_wait' }, { module: 'app', function: 'count', args: ['slow'], advance_ms: 30000 }] })
  assert.deepStrictEqual(traces[0].response, ['ConnectionTimeout', true])
  const hop = traces[0].hops.find((h) => h.operation === 'index')
  assert.strictEqual(hop.end_ms - hop.start_ms, 10000)
  assert.strictEqual(traces[1].response, 1)
})

// ---- queries ------------------------------------------------------------------------------------------------------

// Why: each query of the subset (24 section 7.2) on the field types it applies to: match analyzes text (OR by default,
// AND on request, no stemming: "noodle" misses "Noodles") and is exact on keywords; term is NOT analyzed ("Pizza" misses the lowercased token); terms, range
// on numbers, dates (ISO or epoch ms) and keywords; dotted object fields; unmapped fields match nothing.
test('queries: match, multi_match, term, terms, range on each field type, match_all, unmapped fields', async () => {
  const r = await respond(`
def q(query, **kw):
    return sorted(ids(es.search(index=R, body={"query": query, "size": 50, **kw})))
def handle():
    seed()
    return [q({"match": {"name": "pizza"}}), q({"match": {"name": {"query": "pizza noodle", "operator": "and"}}}),
            q({"match": {"name": "noodle bar"}}), q({"match": {"cuisine": "pizza"}}), q({"match": {"cuisine": "Pizza"}}),
            q({"multi_match": {"query": "pizza", "fields": ["name", "cuisine"]}}),
            q({"term": {"name": "Pizza"}}), q({"term": {"name": "pizza"}}), q({"term": {"cuisine": {"value": "breakfast"}}}),
            q({"terms": {"cuisine": ["chinese", "fusion"]}}), q({"range": {"rating": {"gte": 4.1}}}),
            q({"range": {"rating": {"gt": 4.1, "lt": 5}}}), q({"range": {"seats": {"lte": 20}}}),
            q({"range": {"opened": {"gte": "2020-01-01", "lt": "2021-12-01"}}}), q({"range": {"opened": {"lt": 1600000000001}}}),
            q({"range": {"cuisine": {"gte": "f", "lt": "q"}}}), q({"term": {"open_now": "true"}}), q({"term": {"seats": "40"}}),
            q({"term": {"address.city": "Pune"}}), q({"match": {"missing_field": "pizza"}}), q({"match_all": {}}),
            q({"match": {"name": "!!!"}})]
`)
  assert.deepStrictEqual(r, [
    ['r1', 'r2', 'r4'], ['r4'], ['r4'], ['r1', 'r2'], [], ['r1', 'r2', 'r4'],
    [], ['r1', 'r2', 'r4'], ['r5'], ['r3', 'r4'], ['r1', 'r3', 'r4'],
    ['r3'], ['r1', 'r5'], ['r1', 'r3', 'r4'], ['r1', 'r2', 'r4'],
    ['r1', 'r2', 'r4'], ['r1', 'r3', 'r5'], ['r2'],
    ['r1', 'r3'], [], ['r1', 'r2', 'r3', 'r4', 'r5'], [],
  ])
})

// Why: bool is how real searches combine text with filters: must and should score, filter and must_not do not;
// should alone needs one match, beside must it is optional; minimum_should_match raises that; only filters score 0.
test('queries: bool must, filter, should, must_not and minimum_should_match, with filter context scoring 0', async () => {
  const r = await respond(`
def s(query):
    resp = es.search(index=R, body={"query": query, "size": 50})
    return [[h["_id"], round(h["_score"], 4)] for h in resp["hits"]["hits"]]
def handle():
    seed()
    pune = {"term": {"address.city": "Pune"}}
    return [s({"bool": {"must": {"match": {"name": "pizza"}}, "filter": [{"range": {"rating": {"gte": 4}}}]}}),
            [x[0] for x in s({"bool": {"filter": pune}})], [x[1] for x in s({"bool": {"filter": pune}})],
            sorted(x[0] for x in s({"bool": {"should": [{"match": {"name": "dragon"}}, {"match": {"name": "dosa"}}]}})),
            sorted(x[0] for x in s({"bool": {"filter": pune, "should": [{"match": {"name": "dragon"}}]}})),
            sorted(x[0] for x in s({"bool": {"should": [{"match": {"name": "pizza"}}, {"match": {"name": "noodle"}}, pune], "minimum_should_match": 2}})),
            sorted(x[0] for x in s({"bool": {"must_not": {"match": {"name": "pizza"}}}})),
            [x[1] for x in s({"bool": {"must_not": {"match": {"name": "pizza"}}}})],
            len(s({"bool": {}}))]
`)
  assert.deepStrictEqual(r[0].map((x) => x[0]), ['r1', 'r4'])
  assert.ok(r[0][0][1] > r[0][1][1], 'the shorter name scores higher (BM25 length norm)')
  assert.deepStrictEqual(r[1], ['r1', 'r3'])
  assert.deepStrictEqual(r[2], [0, 0])
  assert.deepStrictEqual(r[3], ['r3', 'r5'])
  assert.deepStrictEqual(r[4], ['r1', 'r3'])
  assert.deepStrictEqual(r[5], ['r1', 'r4'])
  assert.deepStrictEqual(r[6], ['r3', 'r5'])
  assert.deepStrictEqual(r[7], [0, 0])
  assert.strictEqual(r[8], 5)
})

// Why: the score formula is documented in search_query.py (BM25, k1 = 1.2, b = 0.75, no (k1 + 1) factor); this pins
// it to the digit for one case so a change of formula is a deliberate change, and pins equal-score ties to the order
// documents became searchable.
test('scoring: BM25 to the digit for a two-document case; equal scores keep index order', async () => {
  const r = await respond(`
def handle():
    es.index(index=R, id="long", body={"name": "pizza with extra cheese"})
    es.index(index=R, id="short", body={"name": "pizza"})
    es.index(index=R, id="other", body={"name": "noodles"}, refresh=True)
    hits = es.search(index=R, body={"query": {"match": {"name": "pizza"}}})["hits"]
    for i in ["t3", "t1", "t2"]:
        es.index(index=R, id=i, body={"cuisine": "same"})
    es.indices.refresh(index=R)
    tie = ids(es.search(index=R, body={"query": {"term": {"cuisine": "same"}}}))
    return [[[h["_id"], h["_score"]] for h in hits["hits"]], hits["max_score"], tie]
`)
  // N = 3 docs with name, n = 2 with "pizza", lengths 4 and 1, avgdl = 6 / 3 = 2
  const idf = Math.log(1 + (3 - 2 + 0.5) / (2 + 0.5))
  const score = (dl) => idf * 1 / (1 + 1.2 * (1 - 0.75 + 0.75 * dl / 2))
  assert.deepStrictEqual(r[0].map((h) => h[0]), ['short', 'long'])
  assert.ok(Math.abs(r[0][0][1] - score(1)) < 1e-12 && Math.abs(r[0][1][1] - score(4)) < 1e-12, JSON.stringify(r[0]))
  assert.strictEqual(r[1], r[0][0][1])
  assert.deepStrictEqual(r[2], ['t3', 't1', 't2'])
})

// Why: sorting by fields replaces scoring (_score and max_score become None) and puts each hit's sort values in it;
// missing values go last in both orders; a multi-valued field sorts by its min ascending, max descending; size and
// from page the result; track_total_hits caps the count with relation "gte".
test('sort and paging: field sorts with missing last, sort values in hits, size/from, _source filtering, total caps', async () => {
  const r = await respond(`
def handle():
    seed()
    def s(**body):
        return es.search(index=R, body={"query": {"match_all": {}}, **body})
    by_seats = s(sort=[{"seats": "desc"}])
    asc = s(sort=["seats"])
    mixed = s(sort=[{"rating": {"order": "desc"}}, {"cuisine": "asc"}])
    page = s(sort=[{"opened": "asc"}], size=2, **{"from": 1})
    words = s(sort=[{"cuisine": "desc"}], size=2)
    return [ids(by_seats), by_seats["hits"]["hits"][0]["_score"], by_seats["hits"]["max_score"], ids(asc),
            [h["sort"] for h in mixed["hits"]["hits"]], ids(page), page["hits"]["total"],
            [h["sort"] for h in words["hits"]["hits"]],
            s(size=1, _source=False)["hits"]["hits"][0].get("_source", "none"),
            s(size=1, _source=["name", "address.city"])["hits"]["hits"][0]["_source"],
            s(size=1, _source={"excludes": ["address"]})["hits"]["hits"][0]["_source"],
            s(size=0, track_total_hits=3)["hits"]["total"], s(size=0)["hits"]["hits"],
            ids(es.search(index=R, body={"query": {"match_all": {}}}, size=1, from_=4)),
            [ [h["_id"], h["sort"]] for h in s(sort=[{"open_now": "desc"}, "_doc"])["hits"]["hits"] ][:2]]
`)
  assert.deepStrictEqual(r[0], ['r3', 'r2', 'r1', 'r5', 'r4'])
  assert.strictEqual(r[1], null)
  assert.strictEqual(r[2], null)
  assert.deepStrictEqual(r[3], ['r5', 'r1', 'r2', 'r3', 'r4'])
  assert.deepStrictEqual(r[4], [[4.6, 'chinese'], [4.1, 'fusion'], [4.1, 'pizza'], [3.9, 'breakfast'], [3.5, 'pizza']])
  assert.deepStrictEqual(r[5], ['r1', 'r4'])
  assert.deepStrictEqual(r[6], { value: 5, relation: 'eq' })
  assert.deepStrictEqual(r[7], [['south-indian'], ['pizza']])
  assert.strictEqual(r[8], 'none')
  assert.deepStrictEqual(r[9], { name: 'Slice Corner Pizza', address: { city: 'Pune' } })
  assert.deepStrictEqual(Object.keys(r[10]).sort(), ['cuisine', 'name', 'open_now', 'opened', 'rating', 'seats'])
  assert.deepStrictEqual(r[11], { value: 3, relation: 'gte' })
  assert.deepStrictEqual(r[12], [])
  assert.deepStrictEqual(r[13], ['r5'])
  assert.deepStrictEqual(r[14], [['r1', [1, 0]], ['r3', [1, 2]]])
})

// Why: a query or body outside the subset answers 400 naming what is not available (24 section 7.2 "Refused first"),
// and the real engine's own refusals (sorting a text field, an unmapped sort field, a window past 10,000, a bad
// number) keep their real error types and messages.
test('query errors: unknown and refused queries, aggregations, text and unmapped sorts, result window, bad values', async () => {
  const r = await respond(`
def e(body):
    return err(lambda: es.search(index=R, body=body))[1:]
def handle():
    seed()
    return [e({"query": {"fuzzy_thing": {}}}), e({"query": {"query_string": {"query": "pizza"}}}),
            e({"aggs": {"by": {"terms": {"field": "cuisine"}}}}), e({"sort": ["name"]}), e({"sort": ["nope"]}),
            e({"size": 9000, "from": 2000}), e({"query": {"range": {"rating": {"gte": "high"}}}}),
            e({"query": {"match": {"name": "a", "cuisine": "b"}}}), e({"query": {"range": {"name": {"gte": "a"}}}}),
            e({"query": {"term": {"location": "1,2"}}}), e({"query": {"multi_match": {"query": "x", "fields": ["name^2"]}}}),
            e({"higlight": {}})]
`)
  assert.deepStrictEqual(r[0], [400, 'parsing_exception', 'unknown query [fuzzy_thing]'])
  assert.match(r[1][2], /^\[query_string\] is not available in the simulated search engine/)
  // Why 'k': e() cuts the first item off the reply, so this is the tail of 'ok'; a terms aggregation on a keyword
  // works, as in OpenSearch (test/twins/opensearch)
  assert.strictEqual(r[2], 'k')
  assert.deepStrictEqual(r[3].slice(0, 2), [400, 'search_phase_execution_exception'])
  assert.match(r[3][2], /^Fielddata is disabled on text fields by default/)
  assert.deepStrictEqual(r[4], [400, 'search_phase_execution_exception', 'No mapping found for [nope] in order to sort on'])
  assert.match(r[5][2], /^Result window is too large, from \+ size must be less than or equal to: \[10000\] but was \[11000\]/)
  assert.match(r[6][2], /cannot parse \['high'\] as float/)
  assert.strictEqual(r[7][2], "[match] query doesn't support multiple fields, found [name] and [cuisine]")
  assert.match(r[8][2], /range\] on text field \[name\]/)
  assert.match(r[9][2], /geo_point/)
  assert.strictEqual(r[10], 'k')
  assert.strictEqual(r[11][1], 'parsing_exception')
})

// ---- client wiring ------------------------------------------------------------------------------------------------

// Why: `search(name)` takes the engine's name or one of its indexes (24's example uses the index name); a name that
// is neither is a wiring mistake shown at once; search() without index= uses the index the client was made for.
test('client: search() by engine or index name, ImproperlyConfigured for neither, default index for search()', async () => {
  const r = await respond(`
def handle():
    by_index = search("restaurants")
    by_index.index(index=R, id="a", body={"name": "x"}, refresh=True)
    out = [by_index.search(body={"query": {"match_all": {}}})["hits"]["total"]["value"]]
    try:
        search("nowhere")
    except ImproperlyConfigured as e:
        out.append(str(e))
    out.append(err(lambda: es.search(body={"query": {"match_all": {}}})))
    return out
`)
  assert.strictEqual(r[0], 1)
  assert.strictEqual(r[1], "there is no search engine or index called 'nowhere' on the canvas")
  assert.deepStrictEqual(r[2].slice(0, 3), ['RequestError', 400, 'illegal_argument_exception'])
})

// ---- faults -------------------------------------------------------------------------------------------------------

// Why: a killed cluster refuses the connection at once (opensearch-py's ConnectionError, caught by TransportError too),
// data survives a restart; a slow one past the client's 10 s timeout raises ConnectionTimeout and is not applied.
test('faults: kill gives ConnectionError at once, restart keeps data; slow past 10 s gives ConnectionTimeout, not applied', async () => {
  const code = prelude + `
def put(v):
    try:
        es.index(index=R, id="k", body={"name": v})
        return "ok"
    except OpenSearchConnectionTimeout as e:
        return ["timeout", type(e).__name__]
    except OpenSearchConnectionError as e:
        return ["down", type(e).__name__, isinstance(e, TransportError), e.status_code, str(e)]
def read():
    return es.get(index=R, id="k")["_source"]["name"]
`
  const { traces } = await runWorld({ code, parts: [store()], calls: [
    { module: 'app', function: 'put', args: ['one'] },
    { module: 'app', function: 'put', args: ['two'], actions: [{ part: 'finder', action: 'kill' }] },
    { module: 'app', function: 'read', actions: [{ part: 'finder', action: 'restart' }] },
    { module: 'app', function: 'put', args: ['three'], actions: [{ part: 'finder', action: 'slow', args: { extra_ms: 10000 } }] },
    { module: 'app', function: 'read', actions: [{ part: 'finder', action: 'slow', args: { extra_ms: 0 } }] }] })
  assert.deepStrictEqual(traces[1].response, ['down', 'ConnectionError', true, 'N/A',
    'ConnectionError([Errno 111] Connection refused) caused by: NewConnectionError(Failed to establish a new connection to finder:9200)'])
  assert.strictEqual(traces[1].hops[1].end_ms - traces[1].hops[1].start_ms, 1)
  assert.strictEqual(traces[2].response, 'one')
  assert.deepStrictEqual(traces[3].response, ['timeout', 'ConnectionTimeout'])
  assert.strictEqual(traces[3].hops[1].end_ms - traces[3].hops[1].start_ms, 10000)
  assert.strictEqual(traces[4].response, 'one')
})

// Why: flush is the "store emptied" fault and snapshot how a test sees contents: documents by id with their version
// and whether the latest version is searchable yet; mappings stay.
test('Stateful: snapshot shows documents and their searchability; flush empties every index and keeps the mappings', async () => {
  const code = prelude + `
def fill():
    es.index(index=R, id="b", body={"name": "Bee"}, refresh=True)
    es.index(index=R, id="a", body={"name": "Ay"})
def after():
    es.index(index=R, id="c", body={"name": "Cee"}, refresh=True)
    return es.search(index=R, body={"query": {"match": {"name": "cee"}}})["hits"]["total"]["value"]
`
  const { result, traces } = await runWorld({ code, parts: [store()], calls: [{ module: 'app', function: 'fill' },
    { actions: [{ part: 'finder', action: 'snapshot' }, { part: 'finder', action: 'flush' }, { part: 'finder', action: 'snapshot' }] },
    { module: 'app', function: 'after' }] })
  const [snap, , emptied] = result.action_results.map((a) => a.result)
  assert.deepStrictEqual(snap.indexes.restaurants, [
    { _id: 'a', _version: 1, _source: { name: 'Ay' }, searchable: false },
    { _id: 'b', _version: 1, _source: { name: 'Bee' }, searchable: true }])
  assert.deepStrictEqual(emptied, { indexes: { restaurants: [], fast: [], manual: [] } })
  assert.strictEqual(traces[1].response, 1)
  assert.deepStrictEqual(result.part_stats.finder.docs, { restaurants: 1, fast: 0, manual: 0 })
})

// ---- the file -----------------------------------------------------------------------------------------------------

// Why: a broken `<name>.yaml` must stop the world with the line of the mistake (21 section 4.1), each rule its message.
const BAD_FILES = [
  ['an unknown field type', 'indexes:\n  shops:\n    fields:\n      name: {type: string}\n', 4, /unknown type 'string'/],
  ['an uppercase index name', 'indexes:\n  Shops:\n    fields: {}\n', 2, /index name 'Shops'/],
  ['a bad refresh interval', 'indexes:\n  shops:\n    refresh_interval: soon\n', 3, /refresh_interval must be a time/],
  ['an analyzer other than standard', 'indexes:\n  shops:\n    fields:\n      name: {type: text, analyzer: english}\n', 4, /analyzer 'english' is not available/],
  ['an analyzer on a keyword', 'indexes:\n  shops:\n    fields:\n      tag: {type: keyword, analyzer: standard}\n', 4, /only text fields take an analyzer/],
  ['a metadata field name', 'indexes:\n  shops:\n    fields:\n      _id: {type: keyword}\n', 4, /not starting with '_'/],
  ['a field inside a value', 'indexes:\n  shops:\n    fields:\n      a: {type: keyword}\n      a.b: {type: keyword}\n', 5, /'a' is a value, so 'a.b'/],
  ['an unknown index setting', 'indexes:\n  shops:\n    shards: 3\n', 3, /unknown setting 'shards'/],
  ['an unknown top-level setting', 'indexes: {}\nreplicas: 2\n', 2, /unknown setting 'replicas'/],
]
for (const [label, text, line, message] of BAD_FILES) {
  test(`file: ${label} is refused with its line`, async () => {
    const v = await fileRefusal(text)
    assert.strictEqual(v.file, 'finder.yaml')
    assert.strictEqual(v.line, line)
    assert.match(v.message, message)
  })
}

// Why: a field without a type is text (24 section 7.5 default); a field outside the mapping is mapped by itself, as
// OpenSearch's dynamic mapping does
// but not searchable (OpenSearch's dynamic: false).
test('file: a field without a type is text; unmapped fields are mapped when first written', async () => {
  const { trace } = await runWorld({ code: `from katta import search
es = search("finder")
def handle():
    es.index(index="shops", id="1", body={"name": "Corner Shop", "owner": "Asha"}, refresh=True)
    return [len(es.search(index="shops", body={"query": {"match": {"name": "corner"}}})["hits"]["hits"]),
            len(es.search(index="shops", body={"query": {"match": {"owner": "asha"}}})["hits"]["hits"]),
            es.get(index="shops", id="1")["_source"]["owner"]]
`, parts: [store('indexes:\n  shops:\n    fields:\n      name: {}\n')] })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response, [1, 1, 'Asha'])
})

// ---- latency, determinism, sandbox --------------------------------------------------------------------------------

// Why: the hop costs come from capacity.yaml (index 5 ms, search and get 20 ms), and the default refresh interval
// from index_to_searchable_s, never from numbers in Python.
test('latency: writes, reads and the default refresh interval come from capacity.yaml', async () => {
  const table = loadLatencyTable()['search-engine']
  assert.deepStrictEqual([table.write_ms, table.read_ms, table.refresh_ms, table.timeout_ms], [5, 20, 1000, 10000])
  const { trace } = await runWorld({ code: prelude + 'def handle():\n    es.index(index=R, id="a", body={})\n    es.get(index=R, id="a")\n    return es.search(index=R)["took"]\n', parts: [store()] })
  const hops = trace.hops.filter((h) => h.part === 'finder')
  assert.deepStrictEqual(hops.map((h) => [h.operation, h.end_ms - h.start_ms]), [['index', 5], ['get', 20], ['search', 20]])
  assert.strictEqual(trace.response, 20)
})

// Why: same seed, same trace; generated ids come from the seed, scores and orders from the data alone.
test('determinism: the same seed gives identical traces for generated ids, refreshes, scores and sorts', async () => {
  const code = prelude + `
import random
def handle():
    words = ["pizza", "noodle", "dosa", "corner", "golden", "bar"]
    for i in range(25):
        es.index(index=R, body={"name": " ".join(random.choice(words) for _ in range(random.randint(1, 5))), "rating": random.randint(1, 5)})
    first = es.search(index=R, body={"query": {"match": {"name": "pizza noodle"}}, "size": 5})
    es.indices.refresh(index=R)
    return [first["hits"]["total"], es.search(index=R, body={"query": {"bool": {"should": [{"match": {"name": "pizza"}}], "filter": {"range": {"rating": {"gte": 3}}}}}, "size": 5}),
            es.search(index=R, body={"sort": [{"rating": "desc"}], "size": 3})]
`
  const run = () => runWorld({ code, parts: [store()], seed: 11, calls: [{ module: 'app', function: 'handle' }, { module: 'app', function: 'handle', advance_ms: 1500 }] })
  const [a, b] = [await run(), await run()]
  assert.strictEqual(JSON.stringify(a.result), JSON.stringify(b.result))
  assert.ok(a.traces[1].response[1].hits.hits.length > 0)
})

// Why: the client object must give no path to the part or the world.
test('sandbox: the OpenSearch client offers no path to the part or the world', async () => {
  const { result } = await runWorld({ code: prelude + 'def handle():\n    return es._send.__closure__\n', parts: [store()] })
  assert.strictEqual(result.ok, false)
  assert.ok(result.violations.some((v) => v.rule === 'attribute' && /__closure__/.test(v.message)))
})
