// tests: `katta.azure` (plan section 13): every operation of the official lists for the finished services is there
// with its parameters, management ones say where to set them, and the facades change the same parts, at the same
// price, as the generic clients do, with the SDK's errors. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const K = require('./judge2LldKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { canvasFromDrawing } = require('../judge2/lld/submit/drawing')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

// the official list is the truth about what a finished service must offer
const LIST = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'judge2', 'lld', 'cloud', 'ops', 'azure.json'), 'utf8')).services
// one bucket and one Azure Tables shaped table, the smallest design both libraries can work on
const BUCKETS = 'buckets:\n  images: {}\n'
const TABLES = 'tables:\n  people:\n    partition_key: {name: PartitionKey, type: S}\n    sort_key: {name: RowKey, type: S}\n'
const parts = () => [K.blobPart('media', BUCKETS), K.kvPart('store', TABLES)]
// Why one of each kind the messaging libraries work on: a queue with sessions and topics, a hub of 4 partitions, and
// an Event Grid topic with a pull subscription
const MESSAGING = () => [
  K.queuePart('bus', 'queues:\n  jobs: {}\n  orders: {sessions: true}\ntopics:\n  events:\n    subscriptions:\n      billing: {}\n      audit: {filter: {kind: paid}}\n  steps:\n    subscriptions:\n      all: {sessions: true}\n'),
  K.streamPart('hub', 'topics:\n  clicks: {}\n', 4),
  K.topicPart('grid', 'topics:\n  shop:\n    subscriptions:\n      - pull: reader\n'),
]

// every service whose library is done; the Python side holds the same list (azure.FINISHED), plus azure.functions,
// whose list is decorators rather than calls: judge2-lld-cloud-azure-functions.test.js holds it
const FINISHED = ['azure.blob-storage', 'azure.table-storage', 'azure.queue-storage', 'azure.service-bus', 'azure.event-hubs', 'azure.event-grid', 'azure.cosmos-db', 'azure.ai-search']
// these have a test file of their own that runs each of their operations
const RUN_ELSEWHERE = new Set(['azure.cosmos-db', 'azure.ai-search'])

// one request of reader code; fails the test on a world or request error
async function respond(code, opts = {}) {
  const { trace, result } = await K.runWorld({ code, parts: parts(), ...opts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// Why first in the file: the runtime is shared, so this only means something before any test imports a library
test('a design without a cloud library loads none of it', async () => {
  await respond('from katta import blob\ndef handle():\n    blob("images").put_object(Key="a", Body=b"1")\n    return 1\n')
  const loaded = runtime.evalTrusted('import sys\nsorted(m for m in sys.modules if m.startswith("katta.cloud.") or m.endswith("_native"))')
  assert.deepStrictEqual(loaded, [])
})

// Why in the runtime: names, signatures and refusals are Python's to answer
test('every listed operation of a finished service exists, takes its parameters, or says where to set it', async () => {
  const specs = JSON.stringify(parts())
  const answer = runtime.evalTrusted(`
import inspect, json
from katta.world import World
w = World(1, {"a.py": "from katta.azure import BlobClient"}, parts=json.loads(${JSON.stringify(specs)}),
          latency=json.loads(${JSON.stringify(JSON.stringify(K.loadLatencyTable()))}))
from katta.cloud import azure
from katta.sandbox.rules import CLOUD_MODULES
names = w.sandbox._facades["katta.azure"].__dict__
services = json.loads(${JSON.stringify(JSON.stringify(Object.fromEntries(Object.entries(LIST).map(([id, s]) => [id, s.operations]))))})
url = "https://katta.blob.core.windows.net"
made = {"BlobServiceClient": (url,), "ContainerClient": (url, "images"), "BlobClient": (url, "images", "x"),
        "TableClient": (url, "people"), "TableServiceClient": (url,), "QueueClient": (url, "jobs"),
        "QueueServiceClient": (url,), "ServiceBusAdministrationClient": ("ns", None), "CosmosClient": (url, "key"),
        "DatabaseProxy": ("shop",), "ContainerProxy": ("orders",), "ScriptsProxy": ("orders",), "UserProxy": ("u",),
        "SearchClient": (url, "hotels"), "SearchIndexClient": (url, "key"), "SearchIndexerClient": (url, "key")}
wrong, counts = [], {"run-time": 0, "management": 0}
for service in azure.FINISHED:
    if service == "azure.functions":
        continue
    for op in services[service]:
        cls, method = op["name"].split(".")
        counts[op["use"]] += 1
        fn = getattr(names.get(cls), method, None)
        if fn is None:
            wrong.append(op["name"] + " is missing")
        elif op["use"] == "run-time":
            have = inspect.signature(fn).parameters
            for wanted in op.get("in", {}):
                p = have.get(wanted.lstrip("*"))
                if p is None or (wanted.startswith("*")) != (p.kind == p.VAR_POSITIONAL):
                    wrong.append(op["name"] + " does not take " + wanted)
        else:
            try:
                fn(names[cls](*made[cls]))
                wrong.append(op["name"] + " did not refuse")
            except names["HttpResponseError"] as e:
                if "management operation" not in str(e) or ".yaml" not in str(e):
                    wrong.append(op["name"] + ": " + str(e))
declared = CLOUD_MODULES["katta.azure"]
[wrong, counts, sorted(declared ^ {n for n in names if not n.startswith("__")})]
`)
  assert.deepStrictEqual(answer[0], [])
  // the check before running and the module itself hold one list of names
  assert.deepStrictEqual(answer[2], [])
  const ops = FINISHED.flatMap((id) => LIST[id].operations)
  assert.deepStrictEqual(answer[1], { 'run-time': ops.filter((o) => o.use === 'run-time').length, management: ops.filter((o) => o.use === 'management').length })
})

// One line for every run-time operation, in an order the state allows: a method that only exists and crashes when
// called would pass the signature check.
const CALLS = {
  'BlobServiceClient.get_container_client': 'c = svc.get_container_client("images")',
  'BlobServiceClient.get_blob_client': 'b = svc.get_blob_client("images", "a/b.csv")',
  'ContainerClient.get_blob_client': 'log = c.get_blob_client("log"); pg = c.get_blob_client("page"); bl = c.get_blob_client("blocks")',
  'BlobClient.upload_blob': 'b.upload_blob("q,n\\nx,1\\ny,7", tags={"k": "v"})',
  'ContainerClient.upload_blob': 'c.upload_blob("other", b"123")',
  'BlobClient.download_blob': 'assert b.download_blob(offset=0, length=3).readall() == b"q,n"',
  'ContainerClient.download_blob': 'assert c.download_blob("other").readall() == b"123"',
  'BlobClient.exists': 'assert b.exists()',
  'ContainerClient.exists': 'assert c.exists()',
  'BlobClient.get_blob_properties': 'assert b.get_blob_properties().size == 11',
  'ContainerClient.get_container_properties': 'assert c.get_container_properties().name == "images"',
  'BlobClient.set_blob_metadata': 'b.set_blob_metadata({"m": "1"})',
  'BlobClient.set_http_headers': 'b.set_http_headers(ContentSettings("text/csv"))',
  'BlobClient.set_blob_tags': 'b.set_blob_tags({"kind": "csv"})',
  'BlobClient.get_blob_tags': 'assert b.get_blob_tags() == {"kind": "csv"}',
  'BlobServiceClient.find_blobs_by_tags': 'assert [f.name for f in svc.find_blobs_by_tags("\\"kind\\"=\'csv\'")] == ["a/b.csv"]',
  'ContainerClient.find_blobs_by_tags': 'assert [f.name for f in c.find_blobs_by_tags("\\"kind\\"=\'csv\'")] == ["a/b.csv"]',
  'ContainerClient.list_blobs': 'assert [p.name for p in c.list_blobs(name_starts_with="a/")] == ["a/b.csv"]',
  'ContainerClient.list_blob_names': 'assert list(c.list_blob_names(results_per_page=1)) == ["a/b.csv", "other"]',
  'ContainerClient.walk_blobs': 'walked = list(c.walk_blobs()); assert [w.name for w in walked] == ["a/", "other"] and [x.name for x in walked[0]] == ["a/b.csv"]',
  'BlobClient.query_blob': 'assert b.query_blob("SELECT q FROM BlobStorage WHERE CAST(n AS INT) > 5", blob_format=DelimitedTextDialect(has_header=True)).readall() == b"y\\n"',
  'BlobClient.acquire_lease': 'lease = b.acquire_lease(30)',
  'BlobLeaseClient.renew': 'lease.renew()',
  'BlobLeaseClient.change': 'lease.change("new-id")',
  'BlobLeaseClient.release': 'lease.release()',
  'BlobLeaseClient.acquire': 'lease.acquire()',
  'BlobLeaseClient.break_lease': 'assert lease.break_lease() == 0',
  'ContainerClient.acquire_lease': 'assert c.acquire_lease(15).id',
  'BlobClient.create_snapshot': 'snap = b.create_snapshot()',
  'BlobClient.create_append_blob': 'log.create_append_blob()',
  'BlobClient.append_block': 'log.append_block("abc")',
  'BlobClient.append_block_from_url': 'log.append_block_from_url(c.get_blob_client("other").url)',
  'BlobClient.seal_append_blob': 'log.seal_append_blob(); assert log.get_blob_properties().is_append_blob_sealed',
  'BlobClient.stage_block': 'bl.stage_block("001", b"ab")',
  'BlobClient.stage_block_from_url': 'bl.stage_block_from_url("002", c.get_blob_client("other").url)',
  'BlobClient.commit_block_list': 'bl.commit_block_list([BlobBlock("002"), BlobBlock("001")]); assert bl.download_blob().readall() == b"123ab"',
  'BlobClient.get_block_list': 'assert [x.id for x in bl.get_block_list()[0]] == ["002", "001"]',
  'BlobClient.create_page_blob': 'pg.create_page_blob(1024)',
  'BlobClient.upload_page': 'pg.upload_page(b"z" * 512, 0, 512); psnap = pg.create_snapshot()',
  'BlobClient.upload_pages_from_url': 'pg.upload_pages_from_url(pg.url, 512, 512, 0)',
  'BlobClient.get_page_ranges': 'assert pg.get_page_ranges()[0] == [{"start": 0, "end": 1023}]',
  'BlobClient.list_page_ranges': 'assert [(r.start, r.end, r.cleared) for r in pg.list_page_ranges(previous_snapshot=psnap)] == [(512, 1023, False)]',
  'BlobClient.get_page_range_diff_for_managed_disk': 'assert pg.get_page_range_diff_for_managed_disk(pg.url + "?snapshot=" + psnap["snapshot"])[0] == [{"start": 512, "end": 1023}]',
  'BlobClient.clear_page': 'pg.clear_page(0, 512); assert pg.get_page_ranges()[0] == [{"start": 512, "end": 1023}]',
  'BlobClient.resize_blob': 'pg.resize_blob(512); assert pg.get_blob_properties().size == 512',
  'BlobClient.start_copy_from_url': 'cp = c.get_blob_client("copy"); assert cp.start_copy_from_url(b.url)["copy_status"] == "success"',
  'BlobClient.abort_copy': 'refused(lambda: cp.abort_copy("x"), "NoPendingCopyOperation")',
  'BlobClient.upload_blob_from_url': 'cp.upload_blob_from_url(bl.url, overwrite=True); assert cp.download_blob().readall() == b"123ab"',
  'BlobClient.undelete_blob': 'cp.undelete_blob()',
  'ContainerClient.set_standard_blob_tier_blobs': 'assert [r.status_code for r in c.set_standard_blob_tier_blobs("Cool", "copy")] == [202]',
  'ContainerClient.set_premium_page_blob_tier_blobs': 'assert [r.status_code for r in c.set_premium_page_blob_tier_blobs("P4", "page")] == [202]',
  'BlobClient.delete_blob': 'cp.delete_blob()',
  'ContainerClient.delete_blob': 'c.delete_blob("page", delete_snapshots="include")',
  'ContainerClient.delete_blobs': 'assert [r.status_code for r in c.delete_blobs("log", "none", raise_on_any_failure=False)] == [202, 404]',
  'BlobServiceClient.get_account_information': 'assert svc.get_account_information()["sku_name"]',
  'ContainerClient.get_account_information': 'assert c.get_account_information()["account_kind"]',
  'BlobClient.get_account_information': 'assert b.get_account_information()["account_kind"]',
  'BlobServiceClient.get_service_properties': 'assert svc.get_service_properties()["cors"] == []',
  'BlobServiceClient.get_service_stats': 'assert svc.get_service_stats()["geo_replication"]',
  'BlobServiceClient.get_user_delegation_key': 'assert svc.get_user_delegation_key(datetime.datetime(2026, 1, 1), datetime.datetime(2026, 1, 2)).value',
  'TableServiceClient.get_table_client': 'tables = TableServiceClient(); t = tables.get_table_client("people")',
  'TableServiceClient.query_tables': 'assert [x.name for x in tables.query_tables("TableName eq \'people\'")] == ["people"]',
  'TableServiceClient.get_service_properties': 'assert tables.get_service_properties()["cors"] == []',
  'TableServiceClient.get_service_stats': 'assert tables.get_service_stats()["geo_replication"]',
  'TableClient.create_entity': 't.create_entity({"PartitionKey": "p", "RowKey": "1", "n": 1})',
  'TableClient.upsert_entity': 't.upsert_entity({"PartitionKey": "p", "RowKey": "2", "n": 2})',
  'TableClient.update_entity': 't.update_entity({"PartitionKey": "p", "RowKey": "1", "m": 3})',
  'TableClient.get_entity': 'assert dict(t.get_entity("p", "1", select="m")) == {"m": 3}',
  'TableClient.list_entities': 'assert len(list(t.list_entities())) == 2',
  'TableClient.query_entities': 'assert [e["RowKey"] for e in t.query_entities("PartitionKey eq \'p\' and n gt @n", parameters={"n": 1})] == ["2"]',
  'TableClient.submit_transaction': 'assert len(t.submit_transaction([("delete", {"PartitionKey": "p", "RowKey": "2"}), (TransactionOperation.CREATE, {"PartitionKey": "p", "RowKey": "3"})])) == 2',
  'TableClient.delete_entity': 't.delete_entity(partition_key="p", row_key="1")',
  'QueueServiceClient.get_queue_client': 'qsvc = QueueServiceClient("u"); q = qsvc.get_queue_client("jobs")',
  'QueueClient.send_message': 'q.send_message("one"); q.send_message("two")',
  'QueueClient.peek_messages': 'assert [m.content for m in q.peek_messages(max_messages=5)] == ["one", "two"]',
  'QueueClient.receive_message': 'got = q.receive_message(visibility_timeout=5); assert (got.content, got.dequeue_count) == ("one", 1)',
  'QueueClient.update_message': 'up = q.update_message(got, content="changed", visibility_timeout=0); assert up.pop_receipt != got.pop_receipt',
  'QueueClient.delete_message': 'q.delete_message(got.id, up.pop_receipt)',
  'QueueClient.receive_messages': 'assert [m.content for m in q.receive_messages(messages_per_page=5)] == ["two"]',
  'QueueClient.get_queue_properties': 'assert q.get_queue_properties().approximate_message_count == 1',
  'QueueClient.clear_messages': 'q.clear_messages(); assert q.receive_message() is None',
  'QueueServiceClient.get_service_properties': 'assert qsvc.get_service_properties()["cors"] == []',
  'QueueServiceClient.get_service_stats': 'assert qsvc.get_service_stats()["geo_replication"]',
  'QueueServiceClient.get_user_delegation_key': 'assert qsvc.get_user_delegation_key(expiry=datetime.datetime(2026, 1, 2)).value',
  'ServiceBusClient.get_queue_sender': 'bus = ServiceBusClient.from_connection_string("x"); sender = bus.get_queue_sender("jobs")',
  'ServiceBusClient.get_queue_receiver': 'receiver = bus.get_queue_receiver("jobs", max_wait_time=5)',
  'ServiceBusSender.send_messages': 'sender.send_messages([ServiceBusMessage("a", application_properties={"n": 1}), ServiceBusMessage("b"), ServiceBusMessage("c"), ServiceBusMessage("d")])',
  'ServiceBusSender.create_message_batch': 'batch = sender.create_message_batch(); batch.add_message(ServiceBusMessage("e")); sender.send_messages(batch)',
  'ServiceBusReceiver.peek_messages': 'assert [str(m) for m in receiver.peek_messages(max_message_count=10)] == ["a", "b", "c", "d", "e"]',
  'ServiceBusReceiver.receive_messages': 'a, b, c, d = receiver.receive_messages(max_message_count=4); assert a.application_properties == {b"n": 1} and b"".join(a.body) == b"a"',
  'ServiceBusReceiver.renew_message_lock': 'assert receiver.renew_message_lock(a) > a.enqueued_time_utc',
  'ServiceBusReceiver.complete_message': 'receiver.complete_message(a)',
  'ServiceBusReceiver.dead_letter_message': 'receiver.dead_letter_message(b, reason="bad", error_description="no")',
  'ServiceBusReceiver.defer_message': 'receiver.defer_message(c)',
  'ServiceBusReceiver.abandon_message': 'receiver.abandon_message(d)',
  'ServiceBusReceiver.receive_deferred_messages': 'back = receiver.receive_deferred_messages(c.sequence_number); receiver.complete_message(back[0]); assert str(back[0]) == "c"',
  'ServiceBusReceiver.next': 'first = receiver.next(); receiver.complete_message(first); assert (str(first), first.delivery_count) == ("d", 1)',
  'ServiceBusSender.schedule_messages': 'seqs = sender.schedule_messages(ServiceBusMessage("later"), datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=5))',
  'ServiceBusSender.cancel_scheduled_messages': 'sender.cancel_scheduled_messages(seqs)',
  'ServiceBusClient.get_topic_sender': 'bus.get_topic_sender("events").send_messages(ServiceBusMessage("t", application_properties={"kind": "paid"}))',
  'ServiceBusClient.get_subscription_receiver': 'assert [str(m) for m in bus.get_subscription_receiver("events", "audit", receive_mode="receiveanddelete").receive_messages()] == ["t"]',
  'ServiceBusSession.set_state': 'bus.get_queue_sender("orders").send_messages(ServiceBusMessage("s", session_id="u1")); held = bus.get_queue_receiver("orders", session_id="u1"); held.session.set_state("step 1")',
  'ServiceBusSession.get_state': 'assert held.session.get_state() == b"step 1"',
  'ServiceBusSession.renew_lock': 'assert held.session.renew_lock()',
  'ServiceBusClient.list_queue_sessions': 'assert bus.list_queue_sessions("orders") == ["u1"]',
  'ServiceBusClient.list_subscription_sessions': 'bus.get_topic_sender("steps").send_messages(ServiceBusMessage("x", session_id="z")); assert bus.list_subscription_sessions("steps", "all") == ["z"]',
  'EventHubProducerClient.get_partition_ids': 'prod = EventHubProducerClient.from_connection_string("x", eventhub_name="clicks"); assert prod.get_partition_ids() == ["0", "1", "2", "3"]',
  'EventHubProducerClient.get_eventhub_properties': 'assert prod.get_eventhub_properties()["eventhub_name"] == "clicks"',
  'EventHubProducerClient.get_partition_properties': 'assert prod.get_partition_properties("0")["is_empty"]',
  'EventHubProducerClient.create_batch': 'eb = prod.create_batch(partition_key="u1"); eb.add(EventData("1")); eb.add(EventData("2"))',
  'EventHubProducerClient.send_batch': 'prod.send_batch(eb)',
  'EventHubProducerClient.send_event': 'prod.send_event(EventData("3"), partition_id="0")',
  'EventHubProducerClient.get_buffered_event_count': 'bp = EventHubProducerClient.from_connection_string("x", eventhub_name="clicks", buffered_mode=True, on_success=lambda e, p: None, on_error=lambda e, p, x: None); bp.send_event(EventData("4"), partition_id="1"); assert bp.get_buffered_event_count("1") == 1',
  'EventHubProducerClient.flush': 'bp.flush(); assert bp.get_buffered_event_count("1") == 0',
  'EventHubConsumerClient.get_partition_ids': 'cons = EventHubConsumerClient.from_connection_string("x", "$Default", eventhub_name="clicks"); assert len(cons.get_partition_ids()) == 4',
  'EventHubConsumerClient.get_eventhub_properties': 'assert cons.get_eventhub_properties()["partition_ids"]',
  'EventHubConsumerClient.get_partition_properties': 'assert cons.get_partition_properties("0")["last_enqueued_sequence_number"] >= 0',
  'EventHubConsumerClient.receive': 'assert drain(cons) == ["1", "2", "3", "4"]',
  'EventHubConsumerClient.receive_batch': 'assert drain_batches(EventHubConsumerClient("ns", "clicks", "$Default", None)) == ["1", "2", "3", "4"]',
  'EventGridPublisherClient.send': 'pub = EventGridPublisherClient("u", AzureKeyCredential("k"), namespace_topic="shop"); pub.send([CloudEvent(source="s", type="t", data={"n": 1}), CloudEvent(source="s", type="t", data={"n": 2})])',
  'EventGridConsumerClient.receive': 'cg = EventGridConsumerClient("u", AzureKeyCredential("k"), namespace_topic="shop", subscription="reader"); one, two = cg.receive(max_events=2); assert one.event.data == {"n": 1}',
  'EventGridConsumerClient.renew_locks': 'assert cg.renew_locks(lock_tokens=[one.broker_properties.lock_token]).failed_lock_tokens == []',
  'EventGridConsumerClient.release': 'assert cg.release(lock_tokens=[one.broker_properties.lock_token]).succeeded_lock_tokens',
  'EventGridConsumerClient.acknowledge': 'assert cg.acknowledge(lock_tokens=[two.broker_properties.lock_token]).succeeded_lock_tokens',
  'EventGridConsumerClient.reject': 'again = cg.receive()[0]; assert again.broker_properties.delivery_count == 2; assert cg.reject(lock_tokens=[again.broker_properties.lock_token]).succeeded_lock_tokens',
}
// what the lines of CALLS stand in: their imports and a helper for a refusal that is expected
const PRELUDE = `import datetime
from katta.azure import (BlobServiceClient, TableServiceClient, ContentSettings, DelimitedTextDialect, BlobBlock,
    TransactionOperation, HttpResponseError, QueueServiceClient, ServiceBusClient, ServiceBusMessage,
    EventHubProducerClient, EventHubConsumerClient, EventData, EventGridPublisherClient, EventGridConsumerClient,
    CloudEvent, AzureKeyCredential)

# the SDK's receive ends only when the client is closed: here once it has waited and found nothing more
def drain(client):
    got = []
    def on_event(context, event):
        if event is None:
            client.close()
        else:
            got.append(event.body_as_str())
    client.receive(on_event=on_event, starting_position="-1", max_wait_time=1)
    return sorted(got)

def drain_batches(client):
    got = []
    def on_event_batch(context, events):
        got.extend(e.body_as_str() for e in events)
        if not events:
            client.close()
    client.receive_batch(on_event_batch, starting_position="-1", max_wait_time=1)
    return sorted(got)

def refused(call, code):
    try:
        call()
    except HttpResponseError as e:
        assert e.error_code == code, e.error_code
        return
    raise AssertionError("not refused")

def handle():
    svc = BlobServiceClient()
`

// Why: the signature check cannot see a method that crashes
test('every run-time operation of the finished services runs', async () => {
  const wanted = FINISHED.filter((id) => !RUN_ELSEWHERE.has(id)).flatMap((id) => LIST[id].operations).filter((o) => o.use === 'run-time').map((o) => o.name)
  assert.deepStrictEqual(Object.keys(CALLS).sort(), wanted.sort())
  await respond(`${PRELUDE}${Object.values(CALLS).map((line) => `    ${line}\n`).join('')}    return "ok"\n`, { parts: [...parts(), ...MESSAGING()] })
})

// ---- the same state at the same price as the generic clients ------------------------------------------------------

// what a world did: each part's data and each call's part, operation name and simulated time
async function footprint(code, names) {
  const { result, trace } = await K.runWorld({ code, parts: parts(), calls: [{ module: 'app', function: 'handle' }, { actions: names.map((part) => ({ part, action: 'snapshot' })) }] })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return { state: result.action_results.map((a) => a.result), calls: trace.hops.map((h) => `${h.part} ${h.operation} ${h.outcome === 'ok'} ${h.end_ms - h.start_ms}`), answer: trace.response }
}

// Why: a facade that stored or priced differently would make a design pass or fail by the library it chose
test('a blob scenario leaves the same state, calls and times through blob() and through katta.azure', async () => {
  const generic = await footprint(`from katta import blob, ClientError
def handle():
    b = blob("images")
    b.put_object(Key="a/1", Body=b"one", ContentType="text/plain", Metadata={"owner": "u"}, IfNoneMatch="*")
    b.put_object(Key="a/2", Body=b"two", ContentType="text/plain")
    try:
        b.put_object(Key="a/1", Body=b"lost", ContentType="text/plain", IfNoneMatch="*")
    except ClientError:
        pass
    b.put_object(Key="a/1", Body=b"new", ContentType="text/plain")
    b.head_object(Key="a/1")
    b.delete_object(Key="a/2")
    b.list_objects_v2(Prefix="a/")
    return b.get_object(Key="a/1")["Body"].read().decode()
`, ['media'])
  const azure = await footprint(`from katta.azure import BlobServiceClient, ContentSettings, ResourceExistsError
def handle():
    c = BlobServiceClient.from_connection_string("unused").get_container_client("images")
    text = ContentSettings(content_type="text/plain")
    c.upload_blob("a/1", b"one", metadata={"owner": "u"}, content_settings=text)
    c.upload_blob("a/2", b"two", overwrite=True, content_settings=text)
    try:
        c.upload_blob("a/1", b"lost", content_settings=text)
    except ResourceExistsError:
        pass
    c.upload_blob("a/1", b"new", overwrite=True, content_settings=text)
    c.get_blob_client("a/1").get_blob_properties()
    c.delete_blob("a/2")
    list(c.list_blobs(name_starts_with="a/"))
    return c.download_blob("a/1").readall().decode()
`, ['media'])
  assert.deepStrictEqual(azure.state, generic.state)
  assert.deepStrictEqual(azure.calls, generic.calls)
  assert.strictEqual(azure.answer, generic.answer)
})

// Why: the same, for entities: the generic client must see the very items Azure's calls write
test('a table scenario leaves the same state, calls and times through kv() and through katta.azure', async () => {
  const generic = await footprint(`from katta import kv, Key
def handle():
    t = kv("people")
    t.put_item(Item={"PartitionKey": "p", "RowKey": "1", "n": 1, "ok": True})
    t.put_item(Item={"PartitionKey": "p", "RowKey": "2", "n": 2})
    t.update_item(Key={"PartitionKey": "p", "RowKey": "1"}, UpdateExpression="SET n = :n", ExpressionAttributeValues={":n": 5})
    t.get_item(Key={"PartitionKey": "p", "RowKey": "1"})
    t.query(KeyConditionExpression=Key("PartitionKey").eq("p"))
    t.delete_item(Key={"PartitionKey": "p", "RowKey": "2"})
    return 1
`, ['store'])
  const azure = await footprint(`from katta.azure import TableClient
def handle():
    t = TableClient.from_connection_string("unused", table_name="people")
    t.create_entity({"PartitionKey": "p", "RowKey": "1", "n": 1, "ok": True})
    t.upsert_entity({"PartitionKey": "p", "RowKey": "2", "n": 2}, mode="replace")
    t.update_entity({"PartitionKey": "p", "RowKey": "1", "n": 5})
    t.get_entity("p", "1")
    list(t.query_entities("PartitionKey eq 'p'"))
    t.delete_entity("p", "2")
    return 1
`, ['store'])
  assert.deepStrictEqual(azure.state, generic.state)
  assert.deepStrictEqual(azure.calls, generic.calls)
})

// Why: EDM types are kept beside the item, so a lost type would hand the reader a Decimal or a string
test('entity types come back as they went in, filters compare them, pages continue', async () => {
  const r = await respond(`import datetime, uuid
from katta.azure import TableClient, EntityProperty, EdmType
def handle():
    t = TableClient(None, "people")
    when, who = datetime.datetime(2026, 3, 1, tzinfo=datetime.timezone.utc), uuid.UUID(int=7)
    for i in range(5):
        t.create_entity({"PartitionKey": "p%d" % (i % 2), "RowKey": str(i), "i": i, "f": i + 0.0,
                         "big": EntityProperty(1 << 40, EdmType.INT64), "when": when, "who": who, "raw": b"\\x01", "none": None})
    e = t.get_entity("p0", "2")
    types = [type(e[k]).__name__ for k in ("i", "f", "big", "when", "who", "raw")]
    found = [x["RowKey"] for x in t.query_entities("(f ge 3.0 or i eq 1) and not PartitionKey eq 'p9'")]
    dated = len(list(t.query_entities("when eq datetime'2026-03-01T00:00:00Z' and who eq guid'00000000-0000-0000-0000-000000000007'")))
    pages = t.list_entities(results_per_page=2).by_page()
    sizes = []
    for page in pages:
        sizes.append([x["RowKey"] for x in page])
    return [types, "none" in e, e["when"] == when, found, dated, sizes]
`)
  assert.deepStrictEqual(r, [['int', 'float', 'EntityProperty', 'datetime', 'UUID', 'bytes'], false, true, ['4', '1', '3'], 5, [['0', '2'], ['4', '1'], ['3']]])
})

// ---- errors ------------------------------------------------------------------------------------------------------

// Why: readers' except clauses and status checks are written against exactly these
test('each failure raises the SDK class, status and error code', async () => {
  const r = await respond(`from katta.azure import (BlobServiceClient, TableClient, MatchConditions, AzureError, HttpResponseError,
    ResourceExistsError, ResourceNotFoundError, ResourceModifiedError, ResourceNotModifiedError)
def of(call):
    try:
        call()
    except AzureError as e:
        return [type(e).__name__, e.status_code, e.error_code]
    return "ok"

def handle():
    c = BlobServiceClient().get_container_client("images")
    b = c.get_blob_client("x")
    missing = of(b.download_blob)
    etag = b.upload_blob(b"1")["etag"]
    t = TableClient(None, "people")
    t.create_entity({"PartitionKey": "p", "RowKey": "1"})
    b.set_blob_metadata({"a": "b"})
    out = [missing,
           of(lambda: b.upload_blob(b"2")),
           of(lambda: b.upload_blob(b"2", overwrite=True, etag=etag, match_condition=MatchConditions.IfNotModified)),
           of(lambda: b.download_blob(etag=b.get_blob_properties().etag, match_condition=MatchConditions.IfModified)),
           of(lambda: BlobServiceClient().get_blob_client("nope", "x").download_blob()),
           of(lambda: t.create_entity({"PartitionKey": "p", "RowKey": "1"})),
           of(lambda: t.get_entity("p", "2")),
           of(lambda: t.update_entity({"PartitionKey": "p", "RowKey": "1"}, etag="W/old", match_condition=MatchConditions.IfNotModified)),
           of(lambda: TableClient(None, "nope").get_entity("p", "2"))]
    b.acquire_lease(15)
    out.append(of(lambda: b.upload_blob(b"3", overwrite=True)))
    out.append(of(lambda: b.acquire_lease(15)))
    try:
        b.upload_blob(b"2", etag=etag)
    except ValueError as e:
        out.append(str(e))
    try:
        c.upload_blob("y", b"", overwite=True)
    except TypeError as e:
        out.append(str(e))
    return out
`)
  assert.deepStrictEqual(r, [
    ['ResourceNotFoundError', 404, 'BlobNotFound'],
    ['ResourceExistsError', 409, 'BlobAlreadyExists'],
    ['ResourceModifiedError', 412, 'ConditionNotMet'],
    ['ResourceNotModifiedError', 304, 'ConditionNotMet'],
    ['ResourceNotFoundError', 404, 'ContainerNotFound'],
    ['ResourceExistsError', 409, 'EntityAlreadyExists'],
    ['ResourceNotFoundError', 404, 'ResourceNotFound'],
    ['ResourceModifiedError', 412, 'UpdateConditionNotSatisfied'],
    ['ResourceNotFoundError', 404, 'TableNotFound'],
    ['HttpResponseError', 412, 'LeaseIdMissing'],
    ['ResourceExistsError', 409, 'LeaseAlreadyPresent'],
    "'etag' specified without 'match_condition'.",
    "upload_blob() got an unexpected keyword argument 'overwite'",
  ])
})

// Why: the judge's fault tests must reach a design that uses the library just as one that does not
test('the faults of a part reach the reader as the SDK would report them, and a lease ends by the clock', async () => {
  const code = `import time
from katta.azure import BlobClient, TableClient, HttpResponseError, ServiceResponseTimeoutError
def read():
    try:
        BlobClient("u", "images", "x").exists()
        TableClient("u", "people").create_entity({"PartitionKey": "p", "RowKey": "1"})
    except HttpResponseError as e:
        return [e.status_code, e.error_code]
    except ServiceResponseTimeoutError:
        return "timeout"
    return "ok"

def lease():
    b = BlobClient("u", "images", "leased")
    b.upload_blob(b"1")
    b.acquire_lease(15)
    time.sleep(16)
    b.upload_blob(b"2", overwrite=True)
    return b.get_blob_properties().lease.state
`
  const call = (fn, actions = []) => ({ module: 'app', function: fn, actions })
  const { result, traces } = await K.runWorld({
    code,
    parts: parts(),
    calls: [
      call('read', [{ part: 'media', action: 'kill' }]),
      call('read', [{ part: 'media', action: 'restart' }, { part: 'store', action: 'fail_next' }]),
      call('read', [{ part: 'media', action: 'slow', args: { extra_ms: 100000 } }]),
      call('lease', [{ part: 'media', action: 'slow', args: { extra_ms: 0 } }]),
    ],
  })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.deepStrictEqual(traces.map((t) => t.error || t.response), [[503, 'ServerBusy'], [503, 'ServerBusy'], 'timeout', 'available'])
})

// Why under every schedule: an ETag condition is only worth something if no interleaving of two writers loses a write
test('two writers with ETag conditions never lose an update, blob or entity', async () => {
  const code = `from katta.azure import BlobClient, TableClient, MatchConditions, ResourceModifiedError

def setup():
    BlobClient("u", "images", "count").upload_blob(b"0")
    TableClient("u", "people").create_entity({"PartitionKey": "p", "RowKey": "1", "n": 0})

def add_blob():
    b = BlobClient("u", "images", "count")
    d = b.download_blob()
    try:
        b.upload_blob(str(int(d.readall()) + 1), overwrite=True, etag=d.properties.etag, match_condition=MatchConditions.IfNotModified)
    except ResourceModifiedError:
        return 0
    return 1

def add_row():
    t = TableClient("u", "people")
    e = t.get_entity("p", "1")
    e["n"] += 1
    try:
        t.update_entity(e, etag=e.metadata["etag"], match_condition=MatchConditions.IfNotModified)
    except ResourceModifiedError:
        return 0
    return 1
`
  for (const [fn, read] of [['add_blob', (snaps) => Number(snaps.media.buckets.images[0].Body)], ['add_row', (snaps) => snaps.store.tables.people[0].n]]) {
    const out = runtime.runRace({
      seed: 1, files: { 'app.py': code }, parts: parts(), latency: K.loadLatencyTable(),
      setup: [{ module: 'app', function: 'setup' }],
      requests: [{ module: 'app', function: fn }, { module: 'app', function: fn }],
    })
    assert.ok(out.ok, JSON.stringify(out.violations || out.error))
    assert.ok(out.schedules.length > 2)
    for (const s of out.schedules) {
      const wins = s.responses.reduce((a, r) => a + r.response, 0)
      assert.strictEqual(read(s.snapshots), wins, `${fn} ${s.label}`)
    }
    // at least one schedule made them collide, or the test proved nothing
    assert.ok(out.schedules.some((s) => s.responses.some((r) => r.response === 0)), fn)
  }
})

// ---- the design -------------------------------------------------------------------------------------------------

// a server file that names one container and one table, so the build checks have both to find
const APP = `from katta.azure import BlobServiceClient, TableClient
from katta import APIRouter

IMAGES = "images"
router = APIRouter()
svc = BlobServiceClient()


@router.get("/x/{code}")
def get_x(code: str):
    svc.get_container_client(IMAGES).get_blob_client(code).exists()
    TableClient.from_connection_string("unused", table_name="people")
    return {}
`
// Why `component` apart: it is the one thing that says which cloud the storage part is
const build = (component, code = APP, arrows = ['media', 'store']) => buildDesign({
  canvas: {
    parts: [{ id: 'api', kind: 'server' }, { id: 'media', kind: 'object-storage', ...(component && { component }) }, { id: 'store', kind: 'key-value-store' }],
    arrows: arrows.map((to) => ({ from: 'api', to })),
  },
  files: { 'api.py': code, 'media.yaml': BUCKETS, 'store.yaml': TABLES },
  runtime,
  latency: K.loadLatencyTable(),
})

// Why: the wrong cloud must be told at Submit and Run, and an untold part must not be refused until the web sends it
test('an Azure library on another cloud is a build error naming the right one; an Azure or untold part builds', async () => {
  for (const component of [undefined, 'azure.blob-storage']) {
    const built = await build(component)
    assert.deepStrictEqual([built.ok, built.errors, built.wiringFound], [true, [], []], String(component))
  }
  for (const [component, words] of [['aws.s3', 'an AWS part'], ['gcp.cloud-storage', 'a Google Cloud part'], ['object-storage', 'a generic (no cloud) part']]) {
    const built = await build(component)
    assert.strictEqual(built.ok, false, component)
    assert.strictEqual(built.errors.length, 1)
    assert.strictEqual(built.errors[0].line, 11)
    assert.ok(built.errors[0].message.includes(words) && built.errors[0].message.includes('from katta import blob'), built.errors[0].message)
  }
  // a name only known at run time is refused by the client with the same words
  const { trace } = await K.runWorld({
    code: 'from katta.azure import BlobClient\ndef handle():\n    BlobClient("u", "images", "x").exists()\n',
    parts: [{ ...K.blobPart('media', BUCKETS), component: 'aws.s3' }],
  })
  assert.match(trace.error.message, /an AWS part.*from katta import blob/s)
})

// Why: otherwise a cloud library would be a way around the drawing's arrows
test('cloud client calls follow the arrows like blob() and kv(), and need their names as text', async () => {
  const noArrow = await build('azure.blob-storage', APP, ['media'])
  assert.deepStrictEqual(noArrow.wiringFound.map((w) => w.arrow), [{ from: 'api', to: 'store' }])
  const hidden = await build('azure.blob-storage', APP.replace('get_container_client(IMAGES)', 'get_container_client(code)'))
  assert.match(hidden.wiringFound[0].message, /get_container_client\(\.\.\.\) must name its container with text/)
})

// Why a canvas with two storage parts and no arrows drawn: each way of choosing a part then shows the arrow it needs
const WIDE = {
  media: ['object-storage', 'buckets:\n  images: {}\n'],
  cold: ['object-storage', 'buckets:\n  archive: {}\n'],
  store: ['key-value-store', TABLES],
  bus: ['queue', 'queues:\n  jobs: {}\n'],
  find: ['search-engine', 'indexes:\n  hotels:\n    fields:\n      id: {type: keyword}\n'],
  db: ['document-database', 'collections:\n  orders:\n    partition_key: [/id]\n'],
}
const wide = (files, arrows = []) => buildDesign({
  canvas: {
    parts: [{ id: 'api', kind: 'server' }, ...Object.entries(WIDE).map(([id, [kind]]) => ({ id, kind }))],
    arrows: arrows.map((to) => ({ from: 'api', to })),
  },
  files: { ...Object.fromEntries(Object.entries(WIDE).map(([id, [, yaml]]) => [`${id}.yaml`, yaml])), ...files },
  runtime,
  latency: K.loadLatencyTable(),
})
const route = (imports, body) => `from katta import APIRouter\n${imports}\nrouter = APIRouter()\n\n@router.get("/x/{code}")\ndef get_x(code: str):\n${body.split('\n').map((l) => `    ${l}`).join('\n')}\n    return {}\n`
const URL = 'https://a.blob.core.windows.net'
// the lines of one route, and the parts its calls need arrows to
const CHOICES = [
  ['from_blob_url', 'BlobClient', `BlobClient.from_blob_url("${URL}/images/a.txt")`, ['media']],
  ['from_container_url', 'ContainerClient', `ContainerClient.from_container_url(container_url="${URL}/archive")`, ['cold']],
  ['a URL in a local name', 'BlobClient', `base = "${URL}/archive"\nBlobClient.from_blob_url(f"{base}/{code}")`, ['cold']],
  ['from_table_url', 'TableClient', 'TableClient.from_table_url("https://a.table.core.windows.net/people")', ['store']],
  ['from_queue_url', 'QueueClient', 'QueueClient.from_queue_url(queue_url="https://a.queue.core.windows.net/jobs?sv=1")', ['bus']],
  ['a star import', '*', 'BlobClient("u", "images", code)\nTableClient("u", "people")\nContainerClient.from_connection_string("x", "archive")', ['media', 'store', 'cold']],
  ['copy from another container', 'BlobClient', `b = BlobClient("u", "images", "x")\nb.start_copy_from_url("${URL}/archive/x")`, ['media', 'cold']],
  ['the other copies', 'BlobClient', `b = BlobClient("u", "images", "x")\nb.upload_blob_from_url(source_url="${URL}/archive/x")\nb.stage_block_from_url("1", f"${URL}/archive/{code}")\nb.append_block_from_url("${URL}/archive/x")\nb.upload_pages_from_url("${URL}/archive/x", 0, 512, 0)`, ['media', 'cold']],
  ['the url of a client made here', 'BlobClient, BlobServiceClient', 'svc = BlobServiceClient("u")\nsrc = svc.get_blob_client("archive", code)\nlink = f"{src.url}?{code}"\nBlobClient("u", "images", "x").start_copy_from_url(link)\nBlobClient.from_blob_url(src.url)', ['cold', 'media']],
  ['a container proxy made directly', 'ContainerProxy', 'ContainerProxy("orders")', ['db']],
  ['analyze_text', 'SearchIndexClient', 'SearchIndexClient("u", None).analyze_text("hotels", {})', ['find']],
  ['an account-wide search', 'BlobServiceClient, TableServiceClient', 'BlobServiceClient("u").find_blobs_by_tags("x")\nTableServiceClient("u").query_tables("")', ['media', 'cold', 'store']],
  ['an account fact', 'QueueServiceClient', 'QueueServiceClient("u").get_service_properties()', ['bus']],
  ['every Cosmos DB database', 'CosmosClient', 'CosmosClient("u", "k").query_databases()', ['db']],
]

// Why: each of these reaches a part at run time, so each must ask for the arrow that call follows
test('every way a cloud library chooses a part needs that part\'s arrow', async () => {
  for (const [name, imports, body, wanted] of CHOICES) {
    const built = await wide({ 'api.py': route(`from katta.azure import ${imports}`, body) })
    assert.deepStrictEqual(built.errors, [], name)
    assert.deepStrictEqual([...new Set(built.wiringFound.map((w) => w.arrow && w.arrow.to))].sort(), [...wanted].sort(), `${name}: ${JSON.stringify(built.wiringFound)}`)
    const drawn = await wide({ 'api.py': route(`from katta.azure import ${imports}`, body) }, wanted)
    assert.deepStrictEqual(drawn.wiringFound, [], name)
  }
})

// Why: a shared module that makes the client leaves the caller with no cloud import of its own
test('a client taken from a helper module is checked where it is used', async () => {
  const built = await wide({
    'shared.py': 'from katta.azure import BlobServiceClient\nservice = BlobServiceClient("u")\n',
    'api.py': route('from shared import service', 'service.get_container_client("images").exists()'),
  })
  assert.deepStrictEqual(built.wiringFound.map((w) => w.arrow), [{ from: 'api', to: 'media' }])
})

// Why: a URL made while running could name any container or table, so no arrow could be checked
test('a URL that is not constant text is a finding', async () => {
  for (const [imports, body] of [
    ['BlobClient', 'BlobClient.from_blob_url(code)'],
    ['BlobClient', `BlobClient.from_blob_url(f"${URL}/{code}/a")`],
    ['BlobClient', `BlobClient.from_blob_url("${URL}/images" + code)`],
    ['ContainerClient', 'ContainerClient.from_container_url(code)'],
    ['TableClient', 'TableClient.from_table_url(f"https://a.table.core.windows.net/{code}")'],
    ['BlobClient', 'BlobClient("u", "images", "x").start_copy_from_url(code)'],
    ['BlobClient, BlobServiceClient', 'BlobClient("u", "images", "x").start_copy_from_url(BlobServiceClient("u").url + code)'],
  ]) {
    const built = await wide({ 'api.py': route(`from katta.azure import ${imports}`, body) }, Object.keys(WIDE))
    assert.strictEqual(built.wiringFound.length, 1, `${body}: ${JSON.stringify(built.wiringFound)}`)
    assert.match(built.wiringFound[0].message, /needs a URL with its (container|table) written out/, body)
  }
})

// Why: copied code starts with the real imports, so that refusal is what most readers see first
test('the real SDK imports and unknown names are refused before anything runs, with what to write', () => {
  const found = runtime.parseFiles({ 'app.py': 'from azure.storage.blob import BlobClient\nimport katta.azure\nfrom katta.azure import Nope\n' })['app.py'].violations
  assert.deepStrictEqual(found.map((v) => v.line), [1, 2, 3])
  assert.match(found[0].message, /from katta\.azure import/)
})

// Why: without it the server could never refuse the wrong cloud
test('Submit tells the judge each part\'s component, which is where the cloud comes from', () => {
  const drawing = { parts: [{ id: '1', kind: 'azure.blob-storage' }], arrows: [] }
  const { canvas } = canvasFromDrawing({ drawing, names: { 1: 'media' }, blockOf: () => 'object-storage' })
  assert.strictEqual(canvas.parts[0].component, 'azure.blob-storage')
})

// Why: a quoted delimiter is part of the value, and the service reads it so
test('query_blob reads quoted and escaped CSV, and writes what it can read back', async () => {
  const r = await respond(`from katta.azure import BlobClient, DelimitedTextDialect
def handle():
    b = BlobClient("u", "images", "c.csv")
    b.upload_blob('name,note\\n"Doe, J","said ""hi""\\nthen left"\\nRoe,ok\\n', overwrite=True)
    out = [b.query_blob("SELECT * FROM BlobStorage", blob_format=DelimitedTextDialect(has_header=True)).readall().decode()]
    b.upload_blob("'a;b';c\\\\;d\\n", overwrite=True)
    semi = DelimitedTextDialect(delimiter=";", quotechar="'", escapechar="\\\\")
    out.append(b.query_blob("SELECT _2, _1 FROM BlobStorage", blob_format=semi).readall().decode())
    out.append(b.query_blob("SELECT _1 FROM BlobStorage", blob_format=semi, output_format=DelimitedTextDialect()).readall().decode())
    try:
        b.query_blob("SELECT * FROM BlobStorage", blob_format=DelimitedTextDialect(lineterminator="|"))
    except Exception as e:
        out.append("record separator" in str(e))
    return out
`)
  assert.deepStrictEqual(r, ['"Doe, J","said ""hi""\nthen left"\nRoe,ok\n', "'c;d';'a;b'\n", 'a;b\n', true])
})

// Why: a batch over leased blobs works only if each blob's own lease goes with its operation
test('a batch passes each blob its lease_id', async () => {
  const r = await respond(`from katta.azure import ContainerClient
def handle():
    c = ContainerClient("u", "images")
    c.upload_blob("a", b"1")
    c.upload_blob("b", b"2")
    one, two = (c.get_blob_client(n).acquire_lease() for n in ("a", "b"))
    tiered = c.set_standard_blob_tier_blobs("Cool", {"name": "a", "lease_id": one}, {"name": "b", "lease_id": two.id})
    out = [[x.status_code for x in tiered]]
    refused = c.delete_blobs("a", raise_on_any_failure=False)
    out.append([x.status_code for x in refused])
    out.append([x.status_code for x in c.delete_blobs({"name": "a", "lease_id": one.id}, {"name": "b", "lease_id": two})])
    return out
`)
  assert.deepStrictEqual(r, [[202, 202], [412], [202, 202]])
})

// Why: a copy asked not to take the source's properties must not carry them, in one part or across two
test('upload_blob_from_url without the source properties copies the bytes only', async () => {
  const two = [...parts(), K.blobPart('cold', 'buckets:\n  archive: {}\n')]
  const r = await respond(`from katta.azure import BlobClient, ContentSettings
def handle():
    src = BlobClient("u", "images", "src")
    src.upload_blob("x", metadata={"k": "v"}, content_settings=ContentSettings("text/csv", cache_control="no-store"))
    def facts(b):
        p = b.get_blob_properties()
        return [p.metadata, p.content_settings.content_type, p.content_settings.cache_control, b.download_blob().readall().decode()]
    out = []
    for container in ("images", "archive"):
        kept, bare, named = (BlobClient("u", container, n) for n in ("kept", "bare", "named"))
        kept.upload_blob_from_url(src.url)
        bare.upload_blob_from_url(src.url, include_source_blob_properties=False)
        named.upload_blob_from_url(src.url, include_source_blob_properties=False, metadata={"own": "1"})
        out.append([facts(kept), facts(bare), facts(named)])
    return out
`, { parts: two })
  const each = [[{ k: 'v' }, 'text/csv', 'no-store', 'x'], [{}, 'application/octet-stream', null, 'x'], [{ own: '1' }, 'application/octet-stream', null, 'x']]
  assert.deepStrictEqual(r, [each, each])
})
