// tests: `katta.gcp` Bigtable (plan section 13): the official list's operations are there and run on the wide-column part,
// with families from its .cql file, versions, garbage collection and filters. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { officialList, coverage } = require('./judge2LldCloudKit')
const { buildDesign } = require('../judge2/lld/build/build')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const CQL = "CREATE TABLE events (row_key text PRIMARY KEY, stats text, log text) WITH families = 'stats:maxversions=1,log:maxage=7d';\n"
const part = (component = 'gcp.bigtable', text = CQL, name = 'events_db') => ({ ...K.cqlPart(name, text), component })
const parts = () => [part()]

// one request of reader code; fails the test on a world or request error
async function respond(code, opts = {}) {
  const { trace, result } = await K.runWorld({ code, parts: parts(), ...opts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// ---- the official list --------------------------------------------------------------------------------------------

// Why answered although the list calls them management: they make a handle, or copied set-up code asks before creating
const ELSEWHERE = ['BigtableDataClient.get_table', 'Client.instance', 'Instance.table', 'Instance.exists', 'Table.exists', 'Table.list_column_families']

// Why: the official list is what a finished service must offer
test('every listed Bigtable operation exists, takes its parameters, or says where to set it', () => {
  coverage(runtime, { cloud: 'gcp', library: 'katta.gcp', file: 'from katta.gcp import bigtable', parts: parts(), finished: ['gcp.bigtable'], elsewhere: ELSEWHERE, prelude: `
bigtable, data = names["bigtable"], names["data"]
classes = {"AppendRow": bigtable.row.AppendRow, "ConditionalRow": bigtable.row.ConditionalRow, "DirectRow": bigtable.row.DirectRow,
           "BigtableDataClient": data.BigtableDataClient, "Table[data]": data.Table, "Client": bigtable.Client, "Instance": bigtable.Instance}
class Both:
    def __getattr__(self, name):
        return getattr(bigtable.Table, name, None) or getattr(data.Table, name, None)
def find(service, cls):
    return Both() if cls == "Table" else classes.get(cls)
def make(service, cls):
    instance = bigtable.Client().instance("i")
    return {"Client": bigtable.Client(), "Instance": instance, "Table": instance.table("events")}[cls]
ERROR = names["exceptions"].GoogleAPICallError
` })
})

const PRELUDE = `from katta.gcp import bigtable, row_filters, exceptions
from katta.gcp.data import BigtableDataClient, SetCell, RowMutationEntry, ReadRowsQuery, RowRange, IncrementRule, AppendValueRule

def refused(cls, fn):
    try:
        fn()
    except cls as e:
        return e
    raise AssertionError("not refused")

def handle():
    table = bigtable.Client(project="p").instance("events-db").table("events")
    data = BigtableDataClient().get_table("events-db", "events")
    for key in ("a#1", "a#2", "b#1"):
        data.mutate_row(key, SetCell("stats", "n", 1))
`

// One line for every run-time operation, in an order the state allows
const CALLS = {
  'Table.direct_row': 'd = table.direct_row("d")',
  'DirectRow.set_cell': 'd.set_cell("log", "x", "1"); d.set_cell("log", "y", "2"); d.set_cell("stats", b"n", 7)',
  'DirectRow.get_mutations_size': 'assert d.get_mutations_size() > 0',
  'DirectRow.commit': 'assert d.commit().code == 0',
  'DirectRow.delete_cell': 'd.delete_cell("log", "x"); d.commit(); assert b"x" not in table.read_row("d").cells["log"]',
  'DirectRow.delete_cells': 'd.delete_cells("log", d.ALL_COLUMNS); d.commit(); assert "log" not in table.read_row("d").cells',
  'DirectRow.clear': 'd.set_cell("log", "z", "1"); d.clear(); assert d.get_mutations_size() == 0',
  'DirectRow.delete': 'd.delete(); d.commit(); assert table.read_row("d") is None',
  'Table.row': 'assert type(table.row("r")) is type(d)',
  'Table.conditional_row': 'c = table.conditional_row("a#1", row_filters.PassAllFilter(True))',
  'ConditionalRow.set_cell': 'c.set_cell("log", "yes", "1"); c.set_cell("log", "no", "1", state=False)',
  'ConditionalRow.commit': 'assert c.commit() is True and b"yes" in table.read_row("a#1").cells["log"]',
  'ConditionalRow.delete_cell': 'c.delete_cell("log", "yes"); c.commit(); assert "log" not in table.read_row("a#1").cells',
  'ConditionalRow.delete_cells': 'c.delete_cells("log", ["yes"]); assert c.commit() is True',
  'ConditionalRow.clear': 'c.delete(); c.clear(); assert c.commit() is None',
  'ConditionalRow.delete': 'e = table.conditional_row("gone", row_filters.PassAllFilter(True)); e.delete(state=False); assert e.commit() is False',
  'Table.append_row': 'a = table.append_row("a#1")',
  'AppendRow.append_cell_value': 'a.append_cell_value("log", "text", b"hi")',
  'AppendRow.increment_cell_value': 'a.increment_cell_value("stats", "n", 4)',
  'AppendRow.commit': 'made = a.commit(); assert made["log"][b"text"][0][0] == b"hi" and made["stats"][b"n"][0][0][-1] == 5',
  'AppendRow.clear': 'a.append_cell_value("log", "text", b"!"); a.clear(); assert a.commit() == {}',
  'Table.read_row': 'assert table.read_row("a#1").cell_value("log", b"text") == b"hi"',
  'Table.read_rows': 'assert [r.row_key for r in table.read_rows(start_key=b"a#", end_key=b"b")] == [b"a#1", b"a#2"]',
  'Table.yield_rows': 'assert len(list(table.yield_rows(limit=1))) == 1',
  'Table.mutate_rows': 'm = table.direct_row("m"); m.set_cell("stats", "n", 1); assert [s.code for s in table.mutate_rows([m])] == [0]',
  'Table.mutations_batcher': 'with table.mutations_batcher(flush_count=10, max_row_bytes=1000) as w:\n        m = table.direct_row("w"); m.set_cell("stats", "n", 1); w.mutate(m)\n    assert table.read_row("w") is not None',
  'Table.drop_by_prefix': 'table.drop_by_prefix("w"); assert table.read_row("w") is None',
  'Table.sample_row_keys': 'assert [s.row_key for s in table.sample_row_keys()] == [b""]',
  'Table.check_and_mutate_row': 'assert data.check_and_mutate_row("a#1", None, false_case_mutations=SetCell("log", "f", "1")) is True',
  'Table.mutate_row': 'data.mutate_row("e", [SetCell("stats", "n", 2)])',
  'Table.bulk_mutate_rows': 'data.bulk_mutate_rows([RowMutationEntry("f", SetCell("stats", "n", 3))]); g = refused(Exception, lambda: data.bulk_mutate_rows([RowMutationEntry("f", SetCell("nope", "n", 3))])); assert len(g.exceptions) == 1',
  'Table.read_modify_write_row': 'assert int(data.read_modify_write_row("f", IncrementRule("stats", "n", 2)).cells[0]) == 5',
  'Table.read_rows_stream': 'assert len(list(data.read_rows_stream(ReadRowsQuery(row_keys=["e", "f", "none"])))) == 2',
  'Table.read_rows_sharded': 'assert len(data.read_rows_sharded(ReadRowsQuery(row_ranges=RowRange("a#", "b")).shard(data.sample_row_keys()))) == 2',
  'Table.row_exists': 'assert data.row_exists("e") and not data.row_exists("none")',
  'Table[data].read_row': 'assert data.read_row("e").get_cells("stats", "n")[0].value[-1] == 2',
  'Table[data].read_rows': 'assert [r.row_key for r in data.read_rows(ReadRowsQuery(limit=2))] == [b"a#1", b"a#2"]',
  'Table[data].sample_row_keys': 'assert data.sample_row_keys()[0][0] == b""',
  'Table[data].mutations_batcher': 'with data.mutations_batcher(flush_interval=1) as w:\n        w.append(RowMutationEntry("z", SetCell("stats", "n", 1)))\n    assert data.row_exists("z")',
  'BigtableDataClient.execute_query': 'refused(exceptions.MethodNotImplemented, lambda: BigtableDataClient().execute_query("select 1", "i"))',
  'BigtableDataClient.get_authorized_view': 'refused(exceptions.MethodNotImplemented, lambda: BigtableDataClient().get_authorized_view("i", "events", "v"))',
  'BigtableDataClient.get_materialized_view': 'refused(exceptions.MethodNotImplemented, lambda: BigtableDataClient().get_materialized_view("i", "v"))',
}

// Why: the signature check cannot see a method that crashes
test('every run-time Bigtable operation runs', async () => {
  const wanted = officialList('gcp')['gcp.bigtable'].operations.filter((o) => o.use === 'run-time').map((o) => o.name)
  assert.deepStrictEqual(Object.keys(CALLS).sort(), wanted.sort())
  await respond(`${PRELUDE}${Object.values(CALLS).map((line) => `    ${line}\n`).join('')}    return "ok"\n`)
})

// ---- the service's rules ------------------------------------------------------------------------------------------

// Why: filters and versions are what a Bigtable schema is designed around
test('filters pick cells, versions are newest first, and old ones stay until garbage collection gets to them', async () => {
  const code = `from katta.gcp import bigtable, row_filters
from katta.gcp.data import BigtableDataClient, SetCell
import time

def handle():
    data = BigtableDataClient().get_table("events-db", "events")
    base = int(time.time()) * 1000000
    for i in range(3):
        data.mutate_row("v", SetCell("stats", "n", i, timestamp_micros=base - (3 - i) * 1000000))
    data.mutate_row("v", [SetCell("log", "a", "x"), SetCell("log", "b", "y")])
    table = bigtable.Client().instance("events-db").table("events")
    newest = table.read_row("v", filter_=row_filters.CellsColumnLimitFilter(1))
    chain = row_filters.RowFilterChain([row_filters.FamilyNameRegexFilter("log"), row_filters.ColumnRangeFilter("log", start_column="b")])
    either = row_filters.RowFilterUnion([row_filters.ValueRegexFilter("x"), row_filters.ValueRegexFilter("y")])
    cond = row_filters.ConditionalRowFilter(row_filters.ValueRegexFilter("x"), true_filter=row_filters.CellsRowLimitFilter(1))
    return [len(data.read_row("v").get_cells("stats")), newest.cells["stats"][b"n"][0].value[-1],
            list(table.read_row("v", filter_=chain).to_dict()).__repr__(), len(table.read_row("v", filter_=either).cells["log"]),
            len(table.read_row("v", filter_=cond).to_dict()), table.read_row("v", filter_=row_filters.RowKeyRegexFilter("w.*"))]

def later():
    data = BigtableDataClient().get_table("events-db", "events")
    row = data.read_row("v")
    return 0 if row is None else len(row.get_cells("stats"))
`
  const { result, traces } = await K.runWorld({ code, parts: parts(), calls: [{ module: 'app', function: 'handle' }, { advance_ms: 8 * 24 * 3600 * 1000 }, { module: 'app', function: 'later' }] })
  assert.ok(result.ok && !traces[0].error, JSON.stringify(traces[0].error || result.violations))
  assert.deepStrictEqual(traces[0].response, [3, 2, "[b'log:b']", 2, 1, null])
  assert.strictEqual(traces[traces.length - 1].response, 1)
})

// Why: what the real service refuses must not pass here
test('unknown families, wrong timestamps, bad increments and a mixed table are refused', async () => {
  const out = await respond(`from katta import cql
from katta.gcp import exceptions
from katta.gcp.data import BigtableDataClient, SetCell, IncrementRule

def handle():
    data = BigtableDataClient().get_table("events_db", "events")
    said = []
    for fn in (lambda: data.mutate_row("k", SetCell("nope", "n", 1)),
               lambda: data.mutate_row("k", SetCell("stats", "n", 1, timestamp_micros=1234)),
               lambda: data.mutate_row("", SetCell("stats", "n", 1)),
               lambda: BigtableDataClient().get_table("events_db", "missing").read_row("k")):
        try:
            fn()
        except exceptions.GoogleAPICallError as e:
            said.append(type(e).__name__ + ": " + e.message)
    data.mutate_row("k", SetCell("stats", "t", "text"))
    try:
        data.read_modify_write_row("k", IncrementRule("stats", "t"))
    except exceptions.InvalidArgument as e:
        said.append(e.message)
    try:
        cql("events_db").execute("SELECT * FROM events WHERE row_key = %s", ("k",))
    except Exception as e:
        said.append(str(e))
    return said
`)
  assert.match(out[0], /InvalidArgument: unknown column family 'nope'/)
  assert.match(out[1], /granularity/)
  assert.match(out[2], /non-empty/)
  assert.match(out[3], /NotFound: Table not found/)
  assert.match(out[4], /non 64-bit/)
  assert.match(out[5], /Bigtable client/)
})

// Why: a batcher that is never closed still sends what it holds, as the SDK's background flush does
test('a batch left open is sent when its interval passes', async () => {
  const code = `from katta.gcp.data import BigtableDataClient, SetCell, RowMutationEntry

def handle():
    data = BigtableDataClient().get_table("events_db", "events")
    data.mutations_batcher().append(RowMutationEntry("later", SetCell("stats", "n", 1)))
    return data.row_exists("later")

def check():
    return BigtableDataClient().get_table("events_db", "events").row_exists("later")
`
  const { result, traces } = await K.runWorld({ code, parts: parts(), calls: [{ module: 'app', function: 'handle' }, { advance_ms: 6000 }, { module: 'app', function: 'check' }] })
  assert.ok(result.ok && !traces[0].error, JSON.stringify(traces[0].error || result.violations))
  assert.strictEqual(traces[0].response, false)
  assert.strictEqual(traces[traces.length - 1].response, true)
})

// Why: a batch sent with no causes is billed as background work, which would not grow with traffic
test('a batch is billed to the request that queued its rows, whenever it is sent', async () => {
  const code = `from katta import APIRouter
from katta.gcp import bigtable
from katta.gcp.data import BigtableDataClient, SetCell, RowMutationEntry
router = APIRouter()

@router.post("/x/{key}")
def x(key: str):
    table = bigtable.Client().instance("main").table("events")
    def row(prefix):
        made = table.direct_row(prefix + key)
        made.set_cell("stats", "n", 1)
        return made
    with table.mutations_batcher() as closed:
        closed.mutate(row("a"))
    table.mutations_batcher().mutate(row("b"))
    BigtableDataClient().get_table("main", "events").mutations_batcher().append(RowMutationEntry("c" + key, SetCell("stats", "n", 1)))
    return {}
`
  const send = (key) => ({ send: { method: 'POST', path: `/x/${key}` } })
  const out = runtime.runTest({
    seed: 1, latency: K.loadLatencyTable(), meter: true, files: { 'app.py': code },
    parts: [{ name: 'app', kind: 'server', file: 'app.py', copies: 1, arrows: ['events_db'] }, part()],
    frontdoor: { endpoints: [{ title: 'X', method: 'POST', path: '/x/{key}', called_by: ['c'], response: { status: 200 } }], callers: { c: { enter: 'app' } }, caller_names: {} },
    steps: [send('1'), send('2'), { advance_ms: 6000 }],
  })
  assert.ok(out.ok && !out.stopped, JSON.stringify(out.violations || out.stopped))
  const [first, second, later] = out.steps
  const hops = [first.trace, second.trace, ...later.deliveries].flatMap((t) => t.hops).filter((h) => h.part === 'events_db')
  // three batches a request, each billed to one of the two and none to nobody
  const bills = hops.map((h) => h.detail.meter.causes.join()).sort()
  assert.deepStrictEqual(bills, ['r1', 'r1', 'r1', 'r2', 'r2', 'r2'])
})

// Why: one row's read-modify-write and check-and-mutate are atomic, which is what a design relies on
test('two increments both count and only one check-and-mutate claims a row', () => {
  const code = `from katta.gcp.data import BigtableDataClient, SetCell, IncrementRule
from katta.gcp import row_filters

def table():
    return BigtableDataClient().get_table("events_db", "events")

def add():
    table().read_modify_write_row("c", IncrementRule("stats", "n"))
    return 1

def claim():
    return 0 if table().check_and_mutate_row("seat", None, false_case_mutations=SetCell("stats", "owner", "me")) else 1
`
  for (const [fn, want] of [['add', 2], ['claim', 1]]) {
    const out = runtime.runRace({
      seed: 1, files: { 'app.py': code }, parts: parts(), latency: K.loadLatencyTable(),
      requests: [{ module: 'app', function: fn }, { module: 'app', function: fn }],
    })
    assert.ok(out.ok, JSON.stringify(out.violations || out.error))
    for (const s of out.schedules) {
      assert.strictEqual(s.responses.reduce((a, r) => a + r.response, 0), want, `${fn} ${s.label} ${JSON.stringify(s.responses)}`)
    }
  }
})

// ---- the same price, the design ------------------------------------------------------------------------------------

// Why: a Bigtable request must cost what a CQL one costs on the same part
test('a read and a write take the same calls and time as CQL\'s', async () => {
  const run = async (code) => {
    const { trace } = await K.runWorld({ code, parts: parts() })
    assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
    return trace.hops.filter((h) => h.part === 'events_db').map((h) => `${h.operation} ${h.end_ms - h.start_ms}`)
  }
  const generic = await run('from katta import cql\ndef handle():\n    s = cql("events_db")\n    s.execute("INSERT INTO events (row_key, stats) VALUES (%s, %s)", ("k", "1"))\n    s.execute("SELECT stats FROM events WHERE row_key = %s", ("k",))\n')
  const facade = await run('from katta.gcp.data import BigtableDataClient, SetCell\ndef handle():\n    t = BigtableDataClient().get_table("events_db", "events")\n    t.mutate_row("k", SetCell("stats", "n", "1"))\n    t.read_row("k")\n')
  assert.deepStrictEqual(facade.map((h) => h.split(' ')[1]), generic.map((h) => h.split(' ')[1]))
  assert.deepStrictEqual(facade.map((h) => h.split(' ')[0]), ['UPDATE', 'SELECT'])
})

const APP = `from katta.gcp import bigtable
from katta import APIRouter

router = APIRouter()
table = bigtable.Client().instance("main").table("events")


@router.get("/x/{code}")
def get_x(code: str):
    table.read_row(code)
    return {}
`
const build = (component, code = APP, arrows = ['events_db']) => buildDesign({
  canvas: {
    parts: [{ id: 'api', kind: 'server' }, { id: 'events_db', kind: 'wide-column-database', component }],
    arrows: arrows.map((to) => ({ from: 'api', to })),
  },
  files: { 'api.py': code, 'events_db.cql': CQL },
  runtime,
  latency: K.loadLatencyTable(),
})

// Why: a missing arrow and a wrong cloud must be found before anything runs
test('the build asks for the arrow to the part that holds a table, and names another cloud\'s part', async () => {
  const fine = await build('gcp.bigtable')
  assert.deepStrictEqual([fine.ok, fine.errors, fine.wiringFound], [true, [], []])
  assert.deepStrictEqual((await build('gcp.bigtable', APP, [])).wiringFound.map((w) => w.arrow), [{ from: 'api', to: 'events_db' }])
  const data = APP.replace('from katta.gcp import bigtable', 'from katta.gcp.data import BigtableDataClient').replace('bigtable.Client().instance("main").table("events")', 'BigtableDataClient().get_table("main", "events")')
  assert.deepStrictEqual((await build('gcp.bigtable', data, [])).wiringFound.map((w) => w.arrow), [{ from: 'api', to: 'events_db' }])
})
