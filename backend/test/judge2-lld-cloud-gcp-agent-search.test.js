// tests: `katta.gcp` Agent Search (plan section 13): the official list's operations are there and run, the facade changes
// the same search part as the generic client, with structured search, filters, facets, documents, completion and user
// events; what needs an AI model is refused with a message. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { coverage } = require('./judge2LldCloudKit')
const { buildDesign } = require('../judge2/lld/build/build')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const FILE = `indexes:
  products:
    fields:
      title: {type: text}
      description: {type: text}
      category: {type: keyword}
      price: {type: float}
      in_stock: {type: boolean}
      added: {type: date}
    refresh_interval: 1s
`
const store = (component = 'gcp.agent-search') => ({ ...K.searchPart('shop_search', FILE), ...(component && { component }) })
const parts = () => [store()]

const HEAD = `import time
from katta.gcp import discoveryengine_v1 as discoveryengine, exceptions

STORE = "projects/p/locations/global/collections/default_collection/dataStores/products"
BRANCH = STORE + "/branches/default_branch"
CONFIG = STORE + "/servingConfigs/default_search"
docs = discoveryengine.DocumentServiceClient()
finder = discoveryengine.SearchServiceClient()
events = discoveryengine.UserEventServiceClient()
completion = discoveryengine.CompletionServiceClient()

SHOP = [("p1", {"title": "red running shoe", "category": "shoes", "price": 90, "in_stock": True, "added": "2026-01-05"}),
        ("p2", {"title": "blue shoe", "category": "shoes", "price": 40.5, "in_stock": False, "added": "2026-03-01"}),
        ("p3", {"title": "red scarf", "category": "clothes", "price": 15, "in_stock": True})]

def load(wait=True):
    made = [discoveryengine.Document(id=i, struct_data=d) for i, d in SHOP]
    result = docs.import_documents(discoveryengine.ImportDocumentsRequest(
        parent=BRANCH, inline_source=discoveryengine.ImportDocumentsRequest.InlineSource(documents=made))).result()
    assert not result.error_samples
    if wait:
        time.sleep(2)

def find(**kw):
    return finder.search(discoveryengine.SearchRequest(serving_config=CONFIG, **kw))

def ids(**kw):
    return [r.id for r in find(**kw)]

def error(kind, fn):
    try:
        fn()
    except kind as e:
        return type(e).__name__
    return "no error"
`

async function respond(body, opts = {}) {
  const code = `${HEAD}\ndef handle():\n${body.split('\n').map((l) => `    ${l}`).join('\n')}\n`
  const { trace, result } = await K.runWorld({ code, parts: parts(), ...opts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// ---- the official list --------------------------------------------------------------------------------------------

test('every listed Agent Search operation exists and takes its parameters', () => {
  coverage(runtime, { cloud: 'gcp', library: 'katta.gcp', file: 'from katta.gcp import discoveryengine_v1', parts: parts(), finished: ['gcp.agent-search'], prelude: `
discoveryengine = names["discoveryengine_v1"]
def find(service, cls):
    return getattr(discoveryengine, cls)
def make(service, cls):
    return getattr(discoveryengine, cls)()
ERROR = names["exceptions"].GoogleAPICallError
` })
})

// ---- search -------------------------------------------------------------------------------------------------------

test('words, filters, order, facets and pages', async () => {
  const out = await respond(`load()
page = find(query="red shoe", page_size=2)
spec = discoveryengine.SearchRequest.FacetSpec(facet_key=discoveryengine.SearchRequest.FacetSpec.FacetKey(key="category"))
faceted = find(facet_specs=[spec])
return [
    [r.id for r in page][0], page.total_size, [len(p.results) for p in find(query="red shoe", page_size=2).pages],
    sorted(ids(filter='category: ANY("shoes")')),
    ids(filter='price < 50 AND in_stock = "true"'),
    sorted(ids(filter='price: IN(15, 90)')),
    sorted(ids(filter='NOT category: ANY("shoes") OR added >= "2026-02-01"')),
    ids(filter='category: STARTS_WITH("clo")'),
    sorted(ids(filter='added: EXISTS')),
    ids(order_by="price desc"),
    [(f.key, [(v.value, v.count) for v in f.values]) for f in faceted.facets],
    [r.document.struct_data["price"] for r in find(query="blue")],
    ids(query="nothing here"),
    [r.document.name for r in find(query="scarf")][0],
]`)
  assert.deepStrictEqual(out, ['p1', 3, [2, 1], ['p1', 'p2'], ['p3'], ['p2', 'p3'], ['p2', 'p3'], ['p3'], ['p1', 'p2'], ['p1', 'p2', 'p3'],
    [['category', [['shoes', 2], ['clothes', 1]]]], [40.5], [],
    'projects/p/locations/global/dataStores/products/branches/0/documents/p3'])
})

test('what cannot be done is refused by name', async () => {
  const out = await respond(`load()
bad = ["title: ANY(\\"x\\")", "price: ANY(\\"x\\")", "price > 1 AND price < 3 OR price = 9", "category: CONTAINS(\\"a\\")", "nope = 1", "price >"]
found = [error(exceptions.InvalidArgument, lambda f=f: list(find(filter=f))) for f in bad]
found.append(error(exceptions.InvalidArgument, lambda: list(find(order_by="title"))))
summary = discoveryengine.SearchRequest.ContentSearchSpec(summary_spec=discoveryengine.SearchRequest.ContentSearchSpec.SummarySpec(summary_result_count=3))
found.append(error(exceptions.MethodNotImplemented, lambda: list(find(query="red", content_search_spec=summary))))
talk = discoveryengine.ConversationalSearchServiceClient()
for call in (lambda: talk.answer_query(serving_config=CONFIG), lambda: talk.create_session(parent=STORE),
             lambda: discoveryengine.RecommendationServiceClient().recommend(serving_config=CONFIG)):
    try:
        call()
    except exceptions.MethodNotImplemented as e:
        found.append("AI model" in e.message)
found.append(error(exceptions.NotFound, lambda: list(finder.search(serving_config=STORE.replace("products", "other") + "/servingConfigs/x"))))
return found`)
  assert.deepStrictEqual(out, [...new Array(7).fill('InvalidArgument'), 'MethodNotImplemented', true, true, true, 'NotFound'])
})

// ---- documents ----------------------------------------------------------------------------------------------------

test('documents: create, read, update, delete, list, import and purge', async () => {
  const out = await respond(`made = docs.create_document(parent=BRANCH, document=discoveryengine.Document(struct_data={"title": "hat", "price": 5}), document_id="h1")
found = [made.name.endswith("/documents/h1"),
         error(exceptions.AlreadyExists, lambda: docs.create_document(parent=BRANCH, document={"struct_data": {}}, document_id="h1")),
         error(exceptions.InvalidArgument, lambda: docs.create_document(parent=BRANCH, document={"struct_data": {"price": "cheap"}}, document_id="h2"))]
name = docs.document_path("p", "global", "products", "default_branch", "h1")
found.append(docs.get_document(name=name).struct_data["title"])
found.append(ids(query="hat"))                        # not searchable until the index refreshes
time.sleep(2)
found.append(ids(query="hat"))
docs.update_document(document=discoveryengine.Document(name=name, json_data='{"title": "cap"}'))
found.append(docs.get_document(name=name).struct_data)
found.append(error(exceptions.NotFound, lambda: docs.update_document(document={"name": name + "x", "struct_data": {}})))
docs.update_document(request={"document": {"name": name + "x", "struct_data": {"title": "new"}}, "allow_missing": True})
found.append([d.id for d in docs.list_documents(request={"parent": BRANCH, "page_size": 1})])
docs.delete_document(name=name)
found.append(error(exceptions.NotFound, lambda: docs.get_document(name=name)))
load(wait=False)
dry = docs.purge_documents(discoveryengine.PurgeDocumentsRequest(parent=BRANCH, filter="*")).result()
gone = docs.purge_documents(discoveryengine.PurgeDocumentsRequest(parent=BRANCH, filter="*", force=True)).result()
found.append([dry.purge_count, gone.purge_count, list(docs.list_documents(parent=BRANCH))])
return found`)
  assert.deepStrictEqual(out, [true, 'AlreadyExists', 'InvalidArgument', 'hat', [], ['h1'], { title: 'cap' }, 'NotFound', ['h1', 'h1x'], 'NotFound', [4, 4, []]])
})

// ---- completion and user events -----------------------------------------------------------------------------------

test('completion from titles, from searches and from user events', async () => {
  const out = await respond(`load()
def complete(query, model=None):
    return [s.suggestion for s in completion.complete_query(request={"data_store": STORE, "query": query, "query_model": model}).query_suggestions]
found = [complete("red"), complete("red", "search-history"), complete("sho", "user-event")]
for i in range(8):
    list(find(query="red dress", user_pseudo_id=f"u{i % 3}"))
    events.write_user_event(request={"parent": STORE, "user_event": discoveryengine.UserEvent(
        event_type="search", user_pseudo_id=f"u{i % 3}", search_info=discoveryengine.SearchInfo(search_query="shoe rack"))})
events.collect_user_event(request={"parent": STORE, "user_event": '{"eventType": "view-item", "userPseudoId": "u1"}'})
found.append(error(exceptions.InvalidArgument, lambda: events.write_user_event(request={"parent": STORE, "user_event": {"event_type": "click", "user_pseudo_id": "u"}})))
found += [complete("red", "search-history"), complete("sho", "user-event")]
found.append(events.purge_user_events(request={"parent": STORE, "filter": "*", "force": True}).result().purge_count)
found.append(complete("sho", "user-event"))
return found`)
  assert.deepStrictEqual(out, [['red running shoe', 'red scarf'], [], [], 'InvalidArgument', ['red dress'], ['shoe rack'], 9, []])
})

// ---- the same part, faults and the design -------------------------------------------------------------------------

test('the generic client sees what DocumentService wrote, and one request is one call', async () => {
  const code = `${HEAD}
from katta import search

def handle():
    load()
    hits = search("shop_search").search(index="products", body={"query": {"match": {"title": "scarf"}}})
    return [h["_id"] for h in hits["hits"]["hits"]] + ids(query="scarf")
`
  const { trace } = await K.runWorld({ code, parts: parts() })
  assert.deepStrictEqual(trace.response, ['p3', 'p3'], JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.hops.filter((h) => h.part === 'shop_search').map((h) => h.operation), ['index', 'search', 'search'])
})

test('a stopped or slow data store raises what the client raises', async () => {
  const code = `${HEAD}
def handle():
    return [error((exceptions.ServiceUnavailable, exceptions.DeadlineExceeded), lambda: list(find(query="a")))]
`
  for (const [action, args, want] of [['kill', {}, 'ServiceUnavailable'], ['slow', { extra_ms: 200000 }, 'DeadlineExceeded']]) {
    const { trace } = await K.runWorld({ code, parts: parts(), calls: [{ module: 'app', function: 'handle', actions: [{ part: 'shop_search', action, args }] }] })
    assert.deepStrictEqual(trace.response, [want], JSON.stringify(trace.error))
  }
})

const APP = `from katta.gcp import discoveryengine_v1

client = discoveryengine_v1.SearchServiceClient()

def find(query):
    config = client.serving_config_path("p", "global", "products", "default_config")
    return list(client.search(serving_config=config, query=query))
`
const build = (component, code = APP, arrows = ['shop_search']) => buildDesign({
  canvas: {
    parts: [{ id: 'api', kind: 'server' }, { id: 'shop_search', kind: 'search-engine', ...(component && { component }) }],
    arrows: arrows.map((to) => ({ from: 'api', to })),
  },
  files: { 'api.py': code, 'shop_search.yaml': FILE },
  runtime,
  latency: K.loadLatencyTable(),
})

test('the build asks for the arrow to the part that holds the data store, and names another cloud\'s part', async () => {
  for (const code of [APP, APP.replace('client.serving_config_path("p", "global", "products", "default_config")', 'f"projects/p/locations/global/collections/default_collection/engines/products/servingConfigs/default_config"')]) {
    const built = await build('gcp.agent-search', code)
    assert.deepStrictEqual([built.ok, built.errors, built.wiringFound], [true, [], []])
    const noArrow = await build('gcp.agent-search', code, [])
    assert.match(JSON.stringify(noArrow.wiringFound), /shop_search/)
  }
  const other = await build('aws.opensearch-service')
  assert.strictEqual(other.ok, false)
  assert.match(other.errors[0].message, /Google Cloud libraries work only on Google Cloud parts.*search/)
})
