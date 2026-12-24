// tests: `katta.gcp` Cloud Storage (plan section 13): the official list's operations are there, the facade changes the
// same parts at the same price as the generic client, with the SDK's preconditions and errors. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { officialList, coverage } = require('./judge2LldCloudKit')
const { buildDesign } = require('../judge2/lld/build/build')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const BUCKETS = 'buckets:\n  images: {}\n  backups: {}\n'
const parts = () => [K.blobPart('media', BUCKETS)]

// one request of reader code; fails the test on a world or request error
async function respond(code, opts = {}) {
  const { trace, result } = await K.runWorld({ code, parts: parts(), ...opts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// Why first in the file: the runtime is shared, so this only means something before any test imports a library
test('a design without a cloud library loads none of the Google modules', async () => {
  await respond('from katta import blob\ndef handle():\n    blob("images").put_object(Key="a", Body=b"1")\n    return 1\n')
  const loaded = runtime.evalTrusted('import sys\nsorted(m for m in sys.modules if m.startswith("katta.cloud.") or m.endswith("_gcs") or m.endswith("_gcp"))')
  assert.deepStrictEqual(loaded, [])
})

// Why these are answered although the list calls them management: they only read, and copied code opens with them
const ELSEWHERE = ['Client.get_bucket', 'Client.lookup_bucket', 'Client.list_buckets', 'Bucket.exists', 'Bucket.reload']

// Why: the official list is what a finished service must offer
test('every listed Cloud Storage operation exists, takes its parameters, or says where to set it', async () => {
  coverage(runtime, { cloud: 'gcp', library: 'katta.gcp', file: 'from katta.gcp import storage', parts: parts(), finished: ['gcp.cloud-storage'], elsewhere: ELSEWHERE, prelude: `
storage = names["storage"]
def find(service, cls):
    return getattr(storage, cls, None)
def make(service, cls):
    client = storage.Client()
    return {"Client": client, "Bucket": client.bucket("images"), "Blob": client.bucket("images").blob("x")}[cls]
ERROR = names["exceptions"].GoogleAPICallError
` })
})

const PRELUDE = `from katta.gcp import storage, exceptions
from katta.gcp.exceptions import NotFound, PreconditionFailed
from datetime import timedelta

class Sink:
    def __init__(self):
        self.data = b""
    def write(self, b):
        self.data += b

def refused(cls, fn):
    try:
        fn()
    except cls as e:
        return e
    raise AssertionError("not refused")

def handle():
    client = storage.Client(project="p")
    bucket = client.bucket("images")
`

// One line for every run-time operation, in an order the state allows
const CALLS = {
  'Bucket.blob': 'b = bucket.blob("a/b.txt"); assert b.generation is None and b.size is None',
  'Client.bucket': 'assert client.bucket("images").name == "images"',
  'Blob.upload_from_string': 'b.upload_from_string("hello world", content_type="text/plain"); assert b.size == 11 and b.generation and b.metageneration == 1',
  'Blob.download_as_bytes': 'assert b.download_as_bytes(start=0, end=4) == b"hello"',
  'Blob.download_as_text': 'assert b.download_as_text() == "hello world"',
  'Blob.download_as_string': 'assert b.download_as_string() == b"hello world"',
  'Blob.download_to_file': 'sink = Sink(); b.download_to_file(sink); assert sink.data == b"hello world"',
  'Client.download_blob_to_file': 'sink = Sink(); client.download_blob_to_file("gs://images/a/b.txt", sink); assert sink.data == b"hello world"',
  'Blob.download_to_filename': 'refused(ValueError, lambda: b.download_to_filename("x"))',
  'Blob.upload_from_filename': 'refused(ValueError, lambda: b.upload_from_filename("x"))',
  'Blob.upload_from_file': 'class Source:\n        def read(self, n=-1):\n            return b"from a file"\n    f = bucket.blob("file"); f.upload_from_file(Source()); assert f.content_type == "application/octet-stream" and f.download_as_bytes() == b"from a file"',
  'Blob.exists': 'assert b.exists() and not bucket.blob("nope").exists()',
  'Blob.reload': 'b.reload(); assert b.content_type == "text/plain" and b.md5_hash and b.crc32c and b.time_created',
  'Bucket.get_blob': 'got = bucket.get_blob("a/b.txt"); assert got.size == 11 and bucket.get_blob("nope") is None',
  'Blob.patch': 'b.metadata = {"k": "v"}; b.cache_control = "no-cache"; b.patch(); assert b.metageneration == 2 and b.metadata == {"k": "v"}',
  'Blob.update': 'b.metadata = {"other": "1"}; b.update(); assert b.metadata == {"other": "1"} and b.cache_control == "no-cache"',
  'Blob.open': 'with bucket.blob("lines").open("w") as w:\n        w.write("one\\ntwo\\n")\n    with bucket.blob("lines").open("r") as r:\n        assert [line for line in r] == ["one\\n", "two\\n"]\n    with bucket.blob("lines").open("rb", chunk_size=3) as r:\n        assert r.read(5) == b"one\\nt" and r.read() == b"wo\\n"',
  'Bucket.list_blobs': 'assert [x.name for x in bucket.list_blobs(prefix="a/")] == ["a/b.txt"]',
  'Client.list_blobs': 'it = client.list_blobs("images", delimiter="/", page_size=2); names = [x.name for x in it]; assert names == ["file", "lines"] and it.prefixes == {"a/"}, names',
  'Blob.create_resumable_upload_session': 'assert b.create_resumable_upload_session().startswith("https://storage.googleapis.com/upload/")',
  'Blob.compose': 'c = bucket.blob("both"); c.content_type = "text/plain"; c.compose([b, bucket.blob("lines")]); assert c.download_as_bytes() == b"hello worldone\\ntwo\\n" and c.component_count == 2',
  'Blob.rewrite': 'r = bucket.blob("rewritten"); token, done, total = r.rewrite(b); assert token is None and done == total == 11',
  'Bucket.copy_blob': 'other = client.bucket("backups"); copy = bucket.copy_blob(b, other, "kept"); assert copy.bucket.name == "backups" and other.blob("kept").download_as_bytes() == b"hello world"',
  'Bucket.rename_blob': 'renamed = bucket.rename_blob(bucket.blob("rewritten"), "renamed"); assert renamed.name == "renamed" and not bucket.blob("rewritten").exists()',
  'Bucket.move_blob': 'moved = bucket.move_blob(renamed, "moved"); assert moved.name == "moved" and not renamed.exists()',
  'Blob.delete': 'gone = moved.generation; moved.delete(); assert not moved.exists()',
  'Bucket.restore_blob': 'soft = bucket.get_blob("moved", generation=gone, soft_deleted=True); assert soft.soft_delete_time and soft.hard_delete_time > soft.soft_delete_time\n    back = bucket.restore_blob("moved", generation=gone); assert back.download_as_bytes() == b"hello world" and back.generation != gone',
  'Bucket.delete_blob': 'bucket.delete_blob("moved")',
  'Bucket.delete_blobs': 'seen = []; bucket.delete_blobs(["file", "never"], on_error=seen.append); assert seen == ["never"]',
  'Client.batch': 'x, y = bucket.blob("lines"), bucket.blob("both")\n    with client.batch():\n        x.delete()\n        y.metadata = {"b": "2"}\n        y.patch()\n    assert not x.exists() and y.metadata == {"b": "2"}',
  'Blob.generate_signed_url': 'url = b.generate_signed_url(version="v4", expiration=timedelta(minutes=15), method="GET"); assert "X-Goog-Expires=900" in url and "X-Goog-Signature=" in url\n    refused(ValueError, lambda: b.generate_signed_url(version="v4", expiration=timedelta(days=8)))',
  'Bucket.generate_signed_url': 'assert "Signature=" in bucket.generate_signed_url(expiration=timedelta(hours=1))',
  'Bucket.generate_upload_policy': 'assert bucket.generate_upload_policy([["starts-with", "$key", ""]])["policy"]',
  'Client.generate_signed_post_policy_v4': 'p = client.generate_signed_post_policy_v4("images", "up", expiration=timedelta(minutes=10)); assert p["fields"]["key"] == "up" and p["url"].endswith("/images/")',
  'Client.get_service_account_email': 'assert client.get_service_account_email().endswith("gserviceaccount.com")',
  'Client.list_hmac_keys': 'assert list(client.list_hmac_keys()) == []',
  'Client.get_hmac_key_metadata': 'refused(NotFound, lambda: client.get_hmac_key_metadata("GOOG1"))',
}

// Why: the signature check cannot see a method that crashes
test('every run-time Cloud Storage operation runs', async () => {
  const wanted = officialList('gcp')['gcp.cloud-storage'].operations.filter((o) => o.use === 'run-time').map((o) => o.name)
  assert.deepStrictEqual(Object.keys(CALLS).sort(), wanted.sort())
  await respond(`${PRELUDE}${Object.values(CALLS).map((line) => `    ${line}\n`).join('')}    return "ok"\n`)
})

// Why: a service added to the library must be added to a coverage test, or its list is never held
test('the finished services are the ones the coverage tests cover', () => {
  assert.deepStrictEqual(runtime.evalTrusted('from katta.cloud import gcp\nsorted(gcp.FINISHED)'),
    ['gcp.agent-search', 'gcp.batch', 'gcp.bigquery', 'gcp.bigtable', 'gcp.cloud-kms', 'gcp.cloud-logging', 'gcp.cloud-monitoring', 'gcp.cloud-run-functions', 'gcp.cloud-scheduler', 'gcp.cloud-storage', 'gcp.cloud-tasks', 'gcp.cloud-trace', 'gcp.eventarc', 'gcp.firebase-authentication', 'gcp.firebase-cloud-messaging', 'gcp.firestore', 'gcp.gemini-enterprise-agent-platform', 'gcp.identity-platform', 'gcp.pubsub', 'gcp.secret-manager', 'gcp.spanner', 'gcp.spanner-graph', 'gcp.vector-search', 'gcp.workflows'])
})

// Why: listing options, a copy across parts, a batch with a failure and the retry decorator have their own paths
test('globs, soft deleted names, copies across parts, batches that fail and the retry decorator', async () => {
  const two = [K.blobPart('media', BUCKETS), K.blobPart('faraway', 'buckets:\n  far: {}\n')]
  const out = await respond(`from katta.gcp import storage, exceptions, retry
def handle():
    client = storage.Client()
    bucket = client.bucket("images")
    for name in ("a/1.csv", "a/x/2.csv", "a/3.txt", "b.csv"):
        bucket.blob(name).upload_from_string("v")
    out = [[x.name for x in bucket.list_blobs(match_glob="a/**.csv")], [x.name for x in bucket.list_blobs(match_glob="*.{csv,txt}")]]
    other = client.bucket("far")
    bucket.copy_blob(bucket.blob("b.csv"), other, "moved.csv")
    out.append(other.blob("moved.csv").download_as_text())
    bucket.blob("b.csv").delete()
    out.append([x.name for x in bucket.list_blobs(soft_deleted=True)])
    try:
        with client.batch():
            bucket.blob("nope").delete()
            bucket.blob("a/3.txt").delete()
    except exceptions.NotFound:
        out.append("batch 404")
    out.append(bucket.blob("a/3.txt").exists())
    calls = []

    @retry.Retry(predicate=retry.if_exception_type(exceptions.NotFound), initial=1, timeout=3)
    def miss():
        calls.append(1)
        bucket.blob("zz").download_as_bytes()
    try:
        miss()
    except exceptions.RetryError:
        out.append(len(calls))
    return out
`, { parts: two })
  assert.deepStrictEqual(out, [['a/1.csv', 'a/x/2.csv'], ['b.csv'], 'v', ['b.csv'], 'batch 404', false, 2])
})

// Why: reader code must not be able to change what every later world of this process builds its messages from
test('the message field tables are read-only', async () => {
  const { trace } = await K.runWorld({ code: 'from katta.gcp import tasks_v2\ndef handle():\n    tasks_v2.Task._fields["x"] = 1\n', parts: parts() })
  assert.match(trace.error.message, /does not support item assignment/)
})

// what a world did: each part's data and each call's part, operation name and simulated time
async function footprint(code, names) {
  const { result, trace } = await K.runWorld({ code, parts: parts(), calls: [{ module: 'app', function: 'handle' }, { actions: names.map((part) => ({ part, action: 'snapshot' })) }] })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return { state: result.action_results.map((a) => a.result), calls: trace.hops.map((h) => `${h.part} ${h.operation} ${h.outcome === 'ok'} ${h.end_ms - h.start_ms}`), answer: trace.response }
}

// Why: a facade that stored or priced differently would make a design pass or fail by the library it chose
test('a scenario leaves the same state, calls and times through blob() and through storage.Client', async () => {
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
  const gcp = await footprint(`from katta.gcp import storage, exceptions
def handle():
    bucket = storage.Client().bucket("images")
    one = bucket.blob("a/1")
    one.metadata = {"owner": "u"}
    one.upload_from_string(b"one", content_type="text/plain", if_generation_match=0)
    bucket.blob("a/2").upload_from_string(b"two", content_type="text/plain")
    try:
        bucket.blob("a/1").upload_from_string(b"lost", content_type="text/plain", if_generation_match=0)
    except exceptions.PreconditionFailed:
        pass
    bucket.blob("a/1").upload_from_string(b"new", content_type="text/plain")
    bucket.blob("a/1").reload()
    bucket.delete_blob("a/2")
    list(bucket.list_blobs(prefix="a/"))
    return bucket.blob("a/1").download_as_bytes().decode()
`, ['media'])
  assert.deepStrictEqual(gcp.state, generic.state)
  assert.deepStrictEqual(gcp.calls, generic.calls)
  assert.strictEqual(gcp.answer, generic.answer)
})

// Why: code from the docs catches these classes and reads their status
test('preconditions, holds and missing things raise the SDK classes with their statuses', async () => {
  await respond(`${PRELUDE}    b = bucket.blob("k")
    b.upload_from_string("1")
    first = b.generation
    assert refused(PreconditionFailed, lambda: b.upload_from_string("2", if_generation_match=0)).code == 412
    b.upload_from_string("2", if_generation_match=first)
    refused(PreconditionFailed, lambda: b.upload_from_string("3", if_generation_match=first))
    refused(exceptions.NotModified, lambda: b.download_as_bytes(if_generation_not_match=b.generation))
    assert refused(NotFound, lambda: bucket.blob("k", generation=first).download_as_bytes()).code == 404
    stale = bucket.get_blob("k")
    bucket.blob("k").upload_from_string("4")
    refused(NotFound, lambda: stale.download_as_bytes())
    refused(NotFound, lambda: bucket.blob("no").delete())
    refused(NotFound, lambda: client.bucket("nope").blob("x").upload_from_string("1"))
    refused(exceptions.Conflict, lambda: client.create_bucket("images"))
    held = bucket.blob("held")
    held.upload_from_string("x")
    held.temporary_hold = True
    held.patch()
    refused(exceptions.Forbidden, lambda: held.delete())
    held.temporary_hold = False
    held.patch()
    held.delete()
    try:
        with bucket.blob("half").open("wb") as w:
            w.write(b"part")
            raise KeyError("stop")
    except KeyError:
        pass
    assert not bucket.blob("half").exists()
    return "ok"
`)
})

// Why under every schedule: a condition is only worth something if no interleaving of two writers loses a write
test('two writers with a generation condition never lose an update', () => {
  const code = `from katta.gcp import storage, exceptions

def setup():
    storage.Client().bucket("images").blob("count").upload_from_string("0")

def add():
    blob = storage.Client().bucket("images").get_blob("count")
    n = int(blob.download_as_text())
    try:
        blob.upload_from_string(str(n + 1), if_generation_match=blob.generation)
    except (exceptions.PreconditionFailed, exceptions.NotFound):
        return 0
    return 1
`
  const out = runtime.runRace({
    seed: 1, files: { 'app.py': code }, parts: parts(), latency: K.loadLatencyTable(),
    setup: [{ module: 'app', function: 'setup' }],
    requests: [{ module: 'app', function: 'add' }, { module: 'app', function: 'add' }],
  })
  assert.ok(out.ok, JSON.stringify(out.violations || out.error))
  assert.ok(out.schedules.length > 2)
  for (const sch of out.schedules) {
    const wins = sch.responses.reduce((a, r) => a + r.response, 0)
    assert.strictEqual(Number(sch.snapshots.media.buckets.images[0].Body), wins, sch.label)
  }
  assert.ok(out.schedules.some((sch) => sch.responses.some((r) => r.response === 0)))
})

// ---- the design -------------------------------------------------------------------------------------------------

const APP = `from katta.gcp import storage
from katta import APIRouter

IMAGES = "images"
router = APIRouter()
client = storage.Client()


@router.get("/x/{code}")
def get_x(code: str):
    client.bucket(IMAGES).blob(code).exists()
    list(client.list_blobs(IMAGES))
    return {}
`
const build = (component, code = APP, arrows = ['media']) => buildDesign({
  canvas: {
    parts: [{ id: 'api', kind: 'server' }, { id: 'media', kind: 'object-storage', ...(component && { component }) }],
    arrows: arrows.map((to) => ({ from: 'api', to })),
  },
  files: { 'api.py': code, 'media.yaml': BUCKETS },
  runtime,
  latency: K.loadLatencyTable(),
})

// Why: the wrong cloud must be told at Submit and Run, and an untold part must not be refused
test('a Google library on another cloud is a build error naming the right one; a Google or untold part builds', async () => {
  for (const component of [undefined, 'gcp.cloud-storage']) {
    const built = await build(component)
    assert.deepStrictEqual([built.ok, built.errors, built.wiringFound], [true, [], []], String(component))
  }
  const built = await build('azure.blob-storage')
  assert.strictEqual(built.ok, false)
  assert.strictEqual(built.errors[0].line, 11)
  assert.match(built.errors[0].message, /bucket 'images' is in media, an Azure part.*from katta import blob/s)
  const { trace } = await K.runWorld({
    code: 'from katta.gcp import storage\ndef handle():\n    storage.Client().bucket("images").blob("x").exists()\n',
    parts: [{ ...K.blobPart('media', BUCKETS), component: 'aws.s3' }],
  })
  assert.match(trace.error.message, /an AWS part.*from katta import blob/s)
})

// Why: otherwise a cloud library would be a way around the drawing's arrows
test('bucket names follow the arrows, in calls and in gs:// URLs, and need to be text', async () => {
  const noArrow = await build('gcp.cloud-storage', APP, [])
  assert.deepStrictEqual(noArrow.wiringFound.map((w) => w.arrow), [{ from: 'api', to: 'media' }, { from: 'api', to: 'media' }])
  const hidden = await build('gcp.cloud-storage', APP.replace('bucket(IMAGES)', 'bucket(code)'))
  assert.match(hidden.wiringFound[0].message, /bucket\(\.\.\.\) must name its bucket with text/)
  const url = await build('gcp.cloud-storage', APP.replace('client.bucket(IMAGES).blob(code).exists()', 'storage.Blob.from_string(f"gs://{IMAGES}/{code}", client).exists()'), [])
  assert.strictEqual(url.wiringFound.length, 2)
  // a method of the reader's own that happens to be called `bucket` is not Cloud Storage's
  const own = await build('gcp.cloud-storage', `${APP}\n\nclass Limiter:\n    def bucket(self, key):\n        return key\n\n    def take(self, key):\n        return self.bucket(key)\n`)
  assert.deepStrictEqual([own.errors, own.wiringFound], [[], []])
})

// Why: copied code starts with the real imports, so that refusal is what most readers see first
test('the real SDK imports and unknown names are refused before anything runs, with what to write', () => {
  const found = runtime.parseFiles({ 'app.py': 'from google.cloud import storage\nimport katta.gcp\nfrom katta.gcp import nope\nfrom katta.gcp.exceptions import NotFound\n' })['app.py'].violations
  assert.deepStrictEqual(found.map((v) => v.line), [1, 2, 3])
  assert.match(found[0].message, /from katta\.gcp import/)
})
