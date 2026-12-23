// tests: `katta.azure` for Azure AI Search (plan section 13): the SDK's clients over the search part, with its query
// syntax, OData filters, facets, suggestions, indexing results and errors. No cloud is called.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const K = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')

const LIST = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'judge2', 'lld', 'cloud', 'ops', 'azure.json'), 'utf8')).services

const YAML = `indexes:
  hotels:
    key: id
    refresh_interval: 1s
    suggesters:
      sg: [name, category]
    fields:
      id: {type: keyword}
      name: {type: text}
      description: {type: text}
      category: {type: keyword, searchable: true}
      rating: {type: float}
      rooms: {type: integer}
      parking: {type: boolean}
      renovated: {type: date}
      tags: {type: keyword, collection: true, searchable: true}
  plain:
    fields:
      a: {type: keyword}
`
const parts = () => [{ ...K.searchPart('find', YAML), component: 'azure.ai-search' }]

const PRELUDE = `import datetime, time
from katta.azure import (SearchClient, SearchIndexClient, SearchIndexerClient, AzureKeyCredential, HttpResponseError,
    ResourceNotFoundError, IndexDocumentsBatch, QueryType, SearchMode, AutocompleteMode, AnalyzeTextOptions,
    VectorizedQuery)

client = SearchClient("https://s.search.windows.net", "hotels", AzureKeyCredential("k"))

HOTELS = [
    {"id": "1", "name": "Stay-Kay City Hotel", "description": "Cozy rooms near the park. Free wifi and a pool.",
     "category": "Boutique", "rating": 3.6, "rooms": 40, "parking": False, "renovated": "2022-01-18T00:00:00Z",
     "tags": ["pool", "air conditioning"]},
    {"id": "2", "name": "Old Century Hotel", "description": "A classic luxury hotel with a restaurant and wifi.",
     "category": "Boutique", "rating": 4.1, "rooms": 120, "parking": False,
     "renovated": datetime.datetime(2019, 2, 18), "tags": ["pool", "free wifi"]},
    {"id": "3", "name": "Gastronomic Landscape Hotel", "description": "Luxury dining. Wifi only in the lobby.",
     "category": "Luxury", "rating": 4.8, "rooms": 60, "parking": True, "renovated": "2015-09-20T10:00:00+02:00",
     "tags": ["restaurant"]},
    {"id": "4", "name": "Triple Landscape Resort", "description": "Budget resort close to the airport.",
     "category": "Budget", "rating": 2.6, "rooms": 80, "parking": True, "tags": []},
]

def ids(results):
    return [r["id"] for r in results]

def status(call):
    try:
        call()
    except HttpResponseError as e:
        return e.status_code or 0
    return None

def seed():
    out = client.upload_documents(HOTELS)
    time.sleep(2)
    return out
`

async function respond(body, opts = {}) {
  const code = `${PRELUDE}\ndef handle():\n${body.trim().split('\n').map((l) => `    ${l}`).join('\n')}\n`
  const { trace, result } = await K.runWorld({ code, parts: parts(), ...opts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// Why one line per operation: a method that only exists and crashes when called would pass the signature check
const CALLS = {
  'SearchClient.upload_documents': 'assert [(r.key, r.succeeded, r.status_code) for r in seed()][0] == ("1", True, 201)',
  'SearchClient.merge_documents': 'assert client.merge_documents([{"id": "1", "rooms": 41}])[0].status_code == 200',
  'SearchClient.merge_or_upload_documents': 'assert client.merge_or_upload_documents([{"id": "9", "name": "New"}])[0].status_code == 201',
  'SearchClient.delete_documents': 'assert client.delete_documents([{"id": "9"}])[0].status_code == 200',
  'SearchClient.index_documents': 'batch = IndexDocumentsBatch(); batch.add_merge_actions([{"id": "1", "rooms": 40}]); assert client.index_documents(batch)[0].succeeded',
  'SearchClient.get_document': 'assert client.get_document("1", selected_fields=["id", "rooms"]) == {"id": "1", "rooms": 40}',
  'SearchClient.get_document_count': 'time.sleep(2); assert client.get_document_count() == 4',
  'SearchClient.search': 'assert ids(client.search("airport")) == ["4"]',
  'SearchClient.suggest': 'assert [s.text for s in client.suggest("lands", "sg", order_by=["rating desc"])] == ["Gastronomic Landscape Hotel", "Triple Landscape Resort"]',
  'SearchClient.autocomplete': 'assert [a.text for a in client.autocomplete("lands", "sg")] == ["landscape"]',
  'SearchIndexClient.analyze_text': 'assert [t.token for t in SearchIndexClient("u", "k").analyze_text("hotels", AnalyzeTextOptions(text="Old Century", analyzer_name="standard.lucene")).tokens] == ["old", "century"]',
}

test('every run-time Azure AI Search operation runs', async () => {
  const wanted = LIST['azure.ai-search'].operations.filter((o) => o.use === 'run-time').map((o) => o.name)
  assert.deepStrictEqual(Object.keys(CALLS).sort(), wanted.sort())
  await respond(`${Object.values(CALLS).join('\n')}\nreturn "ok"`)
})

// Why: a result per document is how a reader learns which one failed; a bad request fails whole
test('indexing: results per document, merge, delete, keys and types, the refresh delay', async () => {
  const out = await respond(`
first = client.upload_documents(HOTELS)
early = ids(client.search("*"))
time.sleep(2)
again = client.upload_documents([HOTELS[0]])
mixed = client.merge_documents([{"id": "2", "rating": 5}, {"id": "no", "rating": 1}, {"id": "2", "parking": None}])
doc = client.get_document("2")
gone = client.delete_documents([{"id": "nothing"}])
assert status(lambda: client.get_document("nothing")) == 404
bad = [status(lambda: client.upload_documents([d])) for d in (
    {"name": "no key"}, {"id": "a b"}, {"id": "5", "nope": 1}, {"id": "5", "rooms": "4"}, {"id": "5", "tags": "pool"},
    {"id": "5", "renovated": "yesterday"})]
assert status(lambda: client.upload_documents([{"id": str(i)} for i in range(1001)])) == 400
assert status(lambda: SearchClient("u", "nothing", None).search("*").get_count()) == 404
assert status(lambda: SearchClient("u", "plain", None).search("*").get_count()) == 400
return [len(first), early, again[0].status_code, [(r.key, r.status_code, r.error_message) for r in mixed],
        [doc["rating"], doc["parking"], doc["renovated"]], gone[0].succeeded, bad]
`)
  assert.deepStrictEqual(out, [4, [], 200, [['2', 200, null], ['no', 404, 'Document not found.'], ['2', 200, null]],
    [5, null, '2019-02-18T00:00:00Z'], true, [400, 400, 400, 400, 400, 400]])
})

// Why: what a query matches is what the reader's answer is checked on
test('simple and full query syntax, search_mode and search_fields', async () => {
  const out = await respond(`
seed()
def run(text, **kw):
    return sorted(ids(client.search(text, **kw)))
full = dict(query_type=QueryType.FULL)
return [
    run(None), run("*"), run("pool airport"), run("wifi pool", search_mode=SearchMode.ALL), run("wifi + luxury"),
    run("airport | lobby"), run("wifi -luxury", search_mode="all"), run("wifi -luxury"), run('"luxury hotel"'),
    run("lux*"), run("wifi+(pool|lobby)"), run("landscape", search_fields=["description"]), run("boutique"),
    run("category:budget", **full), run("name:(century OR landscape) AND NOT resort", **full), run("-luxury", **full),
    run("luxry~1", **full), run("air?ort", **full), run("/rest.*nt/", **full), run("wifi NOT lobby", **full),
    status(lambda: run('"wifi pool"~3', **full)), status(lambda: run("x", search_fields=["rating"])),
    ids(client.search("luxury^5 airport", search_mode="any", **full))[-1],
]
`)
  assert.deepStrictEqual(out, [
    ['1', '2', '3', '4'], ['1', '2', '3', '4'], ['1', '2', '4'], ['1', '2'], ['2', '3'], ['3', '4'], ['1'],
    // simple + any: "wifi OR NOT luxury"
    ['1', '2', '3', '4'], ['2'], ['2', '3'], ['1', '2', '3'], [], ['1', '2'],
    ['4'], ['2', '3'], [], ['2', '3'], ['4'], ['2', '3'], ['1', '2'],
    400, 400, '4',
  ])
})

// Why: filters, ordering, paging and facets are what a listing page is made of
test('OData filters, order_by, select, top and skip, facets, count and highlights', async () => {
  const out = await respond(`
seed()
def run(f, **kw):
    return ids(client.search("*", filter=f, order_by=["id"], **kw))
filters = [
    run("rating ge 4 and parking eq false"), run("category eq 'Budget' or rooms lt 50"), run("not (parking)"),
    run("renovated gt 2018-01-01T00:00:00Z"), run("renovated eq null"), run("4 lt rating"),
    run("tags/any(t: t eq 'pool')"), run("tags/all(t: t ne 'pool')"), run("tags/any()"),
    run("search.in(category, 'Luxury, Budget')"), run("category ne 'Boutique'"),
]
refused = [status(lambda: run(f)) for f in ("name eq 'x'", "rating eq 'x'", "tags eq 'pool'", "nope eq 1",
                                              "geo.distance(rating, 1) lt 1", "rating gt")]
results = client.search("*", facets=["category", "rating,interval:1", "rooms,values:50|100", "tags,count:2"],
                        include_total_count=True, order_by=["rating desc"], select=["id", "rating"], top=2, skip=1)
page = list(results)
facets = results.get_facets()
marked = list(client.search("wifi", highlight_fields="description", filter="id eq '1'"))[0]
assert status(lambda: list(client.search("*", skip=100001))) == 400
assert status(lambda: list(client.search("*", order_by=["name"]))) == 400
return [filters, refused, results.get_count(), [sorted(h) for h in page][0], ids(page), facets,
        marked["@search.highlights"], marked["@search.score"] > 0]
`)
  assert.deepStrictEqual(out, [
    [['2'], ['1', '4'], ['1', '2'], ['1', '2'], ['4'], ['2', '3'], ['1', '2'], ['3', '4'], ['1', '2', '3'], ['3', '4'], ['3', '4']],
    [400, 400, 400, 400, 400, 400],
    4,
    ['@search.captions', '@search.document_debug_info', '@search.highlights', '@search.reranker_boosted_score', '@search.reranker_score', '@search.score', 'id', 'rating'],
    ['2', '1'],
    {
      category: [{ value: 'Boutique', count: 2 }, { value: 'Budget', count: 1 }, { value: 'Luxury', count: 1 }],
      rating: [{ value: 2, count: 1 }, { value: 3, count: 1 }, { value: 4, count: 2 }],
      rooms: [{ count: 1, to: 50 }, { count: 2, from: 50, to: 100 }, { count: 1, from: 100 }],
      tags: [{ value: 'pool', count: 2 }, { value: 'air conditioning', count: 1 }],
    },
    { description: ['Free <em>wifi</em> and a pool.'] },
    true,
  ])
})

// Why: a page is one request, and the service's page sizes decide how many a full read costs
test('pages: 50 without top, continuation tokens, at most 1,000 a page', async () => {
  const code = `${PRELUDE}
def handle():
    client.upload_documents([{"id": str(i), "rooms": i} for i in range(1000)])
    client.upload_documents([{"id": str(i), "rooms": i} for i in range(1000, 1100)])
    time.sleep(2)
    pages = client.search("*", order_by="rooms").by_page()
    first = ids(next(pages))
    rest = ids(next(client.search("*", order_by="rooms").by_page(pages.continuation_token)))
    big = [len(list(p)) for p in client.search("*", top=1050).by_page()]
    small = [len(list(p)) for p in client.search("*", top=3).by_page()]
    return [len(first), first[-1], rest[0], big, small]
`
  const { trace } = await K.runWorld({ code, parts: parts() })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response, [50, '49', '50', [1000, 50], [3]])
})

// Why: what the facade stores and costs must be what the generic client's is
test('search() reads what SearchClient indexed; a batch weighs its actions; management says where', async () => {
  const code = `${PRELUDE}
from katta import search

def handle():
    seed()
    seen = search("find").search(index="hotels", body={"query": {"match": {"name": "century"}}})["hits"]["hits"]
    search("find").index(index="hotels", id="g", body={"id": "g", "name": "generic one"}, refresh=True)
    found = ids(client.search("generic"))
    refused = [status(lambda: SearchIndexClient("u", "k").create_index(None)), status(lambda: SearchIndexClient("u", "k").delete_index("hotels")),
               status(lambda: SearchIndexerClient("u", "k").run_indexer("i")),
               status(lambda: client.search(vector_queries=[VectorizedQuery(vector=[1.0], fields="v")])),
               status(lambda: client.search("x", query_type="semantic"))]
    return [[h["_id"] for h in seen], found, refused]
`
  const { trace } = await K.runWorld({ code, parts: parts() })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response, [['2'], ['g'], [0, 0, 0, 0, 0]])
  const upload = trace.hops[1]
  assert.deepStrictEqual([upload.operation, upload.detail.actions], ['index', 4])
})

test('the Azure index settings are refused elsewhere and when wrong; a killed part is a 503', async () => {
  const bad = async (yaml, component = 'azure.ai-search') => {
    const { result } = await K.runWorld({ code: 'def handle():\n    return 1\n', parts: [{ ...K.searchPart('find', yaml), component }] })
    assert.strictEqual(result.ok, false, yaml)
    return `${result.violations[0].line} ${result.violations[0].message}`
  }
  assert.match(await bad(YAML, 'aws.opensearch'), /^3 .*setting of an Azure AI Search part/)
  assert.match(await bad('indexes:\n  a:\n    key: n\n    fields:\n      n: {type: integer}\n'), /^3 .*type keyword/)
  assert.match(await bad('indexes:\n  a:\n    suggesters:\n      s: [n]\n    fields:\n      n: {type: keyword}\n'), /^3 .*searchable/)
  const out = await respond('return status(lambda: client.get_document("1"))', { calls: [{ actions: [{ part: 'find', action: 'kill' }] }, { module: 'app', function: 'handle' }] })
  assert.strictEqual(out, 503)
})

test('SearchClient needs its arrow, and only an Azure part will do', async () => {
  const runtime = await K.getPythonRuntime()
  const app = `from katta.azure import SearchClient

client = SearchClient("u", "hotels", None)


def handle(request):
    return list(client.search("x"))
`
  const build = (component, arrows) => buildDesign({
    canvas: { parts: [{ id: 'api', kind: 'server' }, { id: 'find', kind: 'search-engine', component }], arrows: arrows.map((to) => ({ from: 'api', to })) },
    files: { 'api.py': app, 'find.yaml': 'indexes:\n  hotels:\n    fields:\n      a: {type: keyword}\n' },
    runtime,
    latency: K.loadLatencyTable(),
  })
  assert.deepStrictEqual((await build('azure.ai-search', [])).wiringFound.map((w) => w.arrow), [{ from: 'api', to: 'find' }])
  assert.deepStrictEqual((await build('azure.ai-search', ['find'])).wiringFound, [])
  assert.match((await build('aws.opensearch', ['find'])).errors[0].message, /an AWS part.*from katta import search/)
})
