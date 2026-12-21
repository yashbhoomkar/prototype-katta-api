// tests: the object storage part simulator and the reader's `blob` client (plan phase L4b, 24-FORMATS.md section 6):
// boto3's S3 calls with their exact replies, conditional writes, listing with continuation tokens, lifecycle expiry on
// the simulated clock, botocore's errors (HEAD's bare status codes included), faults, the `<name>.yaml` file checks
// and determinism.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, blobPart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

// Why two buckets with a lifecycle rule on one: listing and expiry need a prefix rule, and NoSuchBucket needs a name
// that is not declared.
const FILE = `# media.yaml
buckets:
  images:
    versioning: false
    lifecycle:
      - prefix: tmp/
        expire_after_days: 7
  reports: {}
`
const store = (text = FILE) => blobPart('media', text)
const prelude = `from katta import blob, ClientError, NoSuchKey, NoSuchBucket, ParamValidationError, ReadTimeoutError
b = blob("images")
r = blob("reports")
def code(fn):
    try:
        fn()
        return "ok"
    except ClientError as e:
        return e.response["Error"]["Code"] + ": " + e.response["Error"]["Message"]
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

// ---- the operations ---------------------------------------------------------------------------------------------

// Why: the reply shapes are the contract the reader codes against (24 section 6.3): the ETag is the MD5 of the bytes
// in quotes, LastModified an aware datetime in whole seconds, Body a stream read once, Metadata keys lowercase.
test('put, get, head, delete: exact boto3 replies, quoted MD5 ETag, a stream body, lowercase metadata', async () => {
  const r = await respond(`
def handle():
    out = []
    put = b.put_object(Key="a/1.png", Body=b"hello", ContentType="image/png", Metadata={"Owner": "u1"})
    out.append(put)
    o = b.get_object(Key="a/1.png")
    body = o.pop("Body")
    out.append([body.read().decode(), body.read() == b""])
    o["LastModified"] = [o["LastModified"].isoformat(), o["LastModified"].tzinfo is not None]
    out.append(o)
    h = b.head_object(Key="a/1.png")
    out.append(sorted(h.keys()))
    b.put_object(Key="text.txt", Body="héllo")
    t = b.get_object(Key="text.txt")
    out.append([t["ContentType"], t["ContentLength"], t["Body"].read().decode("utf-8")])
    out.append(b.put_object(Key="empty")["ETag"])
    out.append(b.delete_object(Key="a/1.png"))
    out.append(b.delete_object(Key="never-there"))
    out.append(code(lambda: b.get_object(Key="a/1.png")))
    return out
`)
  assert.deepStrictEqual(r[0], { ETag: '"5d41402abc4b2a76b9719d911017c592"', ResponseMetadata: { HTTPStatusCode: 200, RetryAttempts: 0 } })
  assert.deepStrictEqual(r[1], ['hello', true])
  assert.deepStrictEqual(r[2], {
    AcceptRanges: 'bytes', LastModified: ['2026-01-01T00:00:00+00:00', true], ContentLength: 5,
    ETag: '"5d41402abc4b2a76b9719d911017c592"', ContentType: 'image/png', Metadata: { owner: 'u1' },
    ResponseMetadata: { HTTPStatusCode: 200, RetryAttempts: 0 },
  })
  assert.deepStrictEqual(r[3], ['AcceptRanges', 'ContentLength', 'ContentType', 'ETag', 'LastModified', 'Metadata', 'ResponseMetadata'])
  assert.deepStrictEqual(r[4], ['binary/octet-stream', 6, 'héllo'])
  assert.strictEqual(r[5], '"d41d8cd98f00b204e9800998ecf8427e"')
  assert.deepStrictEqual(r[6], { ResponseMetadata: { HTTPStatusCode: 204, RetryAttempts: 0 } })
  assert.deepStrictEqual(r[7], { ResponseMetadata: { HTTPStatusCode: 204, RetryAttempts: 0 } })
  assert.strictEqual(r[8], 'NoSuchKey: The specified key does not exist.')
})

// Why: a second read() returning b"" is what catches code that reads a body twice; read(n) and iter_lines are how
// readers stream a report.
test('StreamingBody: read once, read in pieces, iter_lines', async () => {
  const r = await respond(`
def handle():
    r.put_object(Key="day.csv", Body=b"a,1\\nb,2\\nc,3")
    s = r.get_object(Key="day.csv")["Body"]
    first = s.read(4)
    rest = s.read()
    lines = [x.decode() for x in r.get_object(Key="day.csv")["Body"].iter_lines()]
    return [first.decode(), rest.decode(), s.read().decode(), lines]
`)
  assert.deepStrictEqual(r, ['a,1\n', 'b,2\nc,3', '', ['a,1', 'b,2', 'c,3']])
})

// ---- errors -------------------------------------------------------------------------------------------------------

// Why: 24 section 6.4: GET answers NoSuchKey (a modelled class with the key), HEAD answers the bare status "404"
// because it has no body, an undeclared bucket answers NoSuchBucket at its first call; both ways of catching work.
test('errors: NoSuchKey on GET, bare "404" on HEAD, NoSuchBucket lazily, client.exceptions classes', async () => {
  const r = await respond(`
def handle():
    out = []
    try:
        b.get_object(Key="nope")
    except b.exceptions.NoSuchKey as e:
        out.append([type(e).__name__, e.response["Error"], e.response["ResponseMetadata"]["HTTPStatusCode"], str(e)])
    try:
        b.head_object(Key="nope")
    except NoSuchKey:
        out.append("HEAD must not raise NoSuchKey")
    except ClientError as e:
        out.append([e.response["Error"]["Code"], e.response["Error"]["Message"]])
    ghost = blob("ghost")
    try:
        ghost.put_object(Key="k", Body=b"x")
    except NoSuchBucket as e:
        out.append([e.response["Error"]["Code"], e.response["Error"]["BucketName"]])
    out.append(code(lambda: ghost.head_object(Key="k")))
    return out
`)
  assert.deepStrictEqual(r, [
    ['NoSuchKey', { Code: 'NoSuchKey', Message: 'The specified key does not exist.', Key: 'nope' }, 404,
      'An error occurred (NoSuchKey) when calling the GetObject operation: The specified key does not exist.'],
    ['404', 'Not Found'],
    ['NoSuchBucket', 'ghost'],
    '404: Not Found',
  ])
})

// Why: botocore checks parameters before sending, so the reader's mistake is reported with every problem at once;
// refused S3 features name themselves (501 NotImplemented), and S3's own limits answer as the service does.
test('parameter validation: unknown, missing and mistyped parameters; refused features and methods; key limits', async () => {
  const r = await respond(`
def handle():
    out = []
    for fn in (lambda: b.put_object(Key="k", Body=5), lambda: b.get_object(Kee="k"), lambda: b.put_object(Key="", Body=b""),
               lambda: b.list_objects_v2(MaxKeys="10")):
        try:
            fn()
        except ParamValidationError as e:
            out.append(str(e).split("\\n")[1:])
    try:
        b.get_object("k")
    except TypeError as e:
        out.append(str(e))
    out.append(code(lambda: b.get_object(Key="k", Range="bytes=0-9")))
    out.append(code(lambda: b.generate_presigned_url("get_object")))
    out.append(code(lambda: b.list_objects_v2(Delimiter="/")))
    out.append(code(lambda: b.put_object(Key="x" * 1025, Body=b"")))
    out.append(code(lambda: b.put_object(Key="k", Body=b"", IfNoneMatch='"abc"')))
    return out
`)
  assert.deepStrictEqual(r[0], ["Invalid type for parameter Body, value: 5, type: <class 'int'>, valid types: <class 'bytes'>, <class 'bytearray'>, file-like object"])
  assert.deepStrictEqual(r[1], ['Unknown parameter in input: "Kee", must be one of: Bucket, IfMatch, IfNoneMatch, Key', 'Missing required parameter in input: "Key"'])
  assert.deepStrictEqual(r[2], ['Invalid length for parameter Key, value: 0, valid min length: 1'])
  assert.deepStrictEqual(r[3], ["Invalid type for parameter MaxKeys, value: '10', type: <class 'str'>, valid types: <class 'int'>"])
  assert.strictEqual(r[4], 'get_object() only accepts keyword arguments.')
  assert.strictEqual(r[5], 'NotImplemented: Range (range reads) is not available in the simulated object storage')
  assert.strictEqual(r[6], 'NotImplemented: presigned URLs is not available in the simulated object storage')
  assert.match(r[7], /^NotImplemented: Delimiter/)
  assert.strictEqual(r[8], 'KeyTooLongError: Your key is too long')
  assert.match(r[9], /^NotImplemented: If-None-Match with an ETag/)
})

// ---- conditional writes -------------------------------------------------------------------------------------------

// Why: create-only-if-absent and compare-and-swap on the ETag are how a reader makes an upload idempotent or safe
// against a lost update (24 section 6.2); the loser gets 412 and the object is unchanged.
test('conditional writes: IfNoneMatch="*" creates once, IfMatch swaps only on the current ETag, 404 when absent', async () => {
  const r = await respond(`
def handle():
    out = []
    first = b.put_object(Key="paste/1", Body=b"one", IfNoneMatch="*")["ETag"]
    out.append(code(lambda: b.put_object(Key="paste/1", Body=b"two", IfNoneMatch="*")))
    out.append(b.get_object(Key="paste/1")["Body"].read().decode())
    second = b.put_object(Key="paste/1", Body=b"three", IfMatch=first)["ETag"]
    out.append(code(lambda: b.put_object(Key="paste/1", Body=b"four", IfMatch=first)))
    out.append(b.put_object(Key="paste/1", Body=b"five", IfMatch=second.strip('"'))["ETag"] != second)
    out.append(code(lambda: b.put_object(Key="paste/none", Body=b"x", IfMatch=first)))
    try:
        b.put_object(Key="paste/1", Body=b"x", IfNoneMatch="*")
    except ClientError as e:
        out.append([e.response["Error"].get("Condition"), e.response["ResponseMetadata"]["HTTPStatusCode"]])
    return out
`)
  assert.deepStrictEqual(r, [
    'PreconditionFailed: At least one of the pre-conditions you specified did not hold', 'one',
    'PreconditionFailed: At least one of the pre-conditions you specified did not hold', true,
    'NoSuchKey: The specified key does not exist.', ['If-None-Match', 412],
  ])
})

// Why: two requests racing to create the same key must leave exactly one winner, whatever order they run in.
test('conditional writes: two requests creating one key, exactly one wins and its body stays', async () => {
  const code = prelude + `
def claim(who):
    try:
        b.put_object(Key="alias/abc", Body=who.encode(), IfNoneMatch="*")
        return "won"
    except ClientError as e:
        return e.response["Error"]["Code"]
def holder():
    return b.get_object(Key="alias/abc")["Body"].read().decode()
`
  const { traces } = await runWorld({ code, parts: [store()], calls: [
    { module: 'app', function: 'claim', args: ['alice'] }, { module: 'app', function: 'claim', args: ['bob'] },
    { module: 'app', function: 'holder' }] })
  assert.deepStrictEqual(traces.map((t) => t.response), ['won', 'PreconditionFailed', 'alice'])
})

// Why: conditional reads (a cache revalidating with the ETag) answer 304 as a ClientError with code "304", and a
// failed If-Match 412; on HEAD both are the bare status (24 section 6.4).
test('conditional reads: IfNoneMatch on the current ETag is "304", a stale IfMatch is 412 (bare "412" on HEAD)', async () => {
  const r = await respond(`
def handle():
    etag = b.put_object(Key="logo.png", Body=b"png")["ETag"]
    return [code(lambda: b.get_object(Key="logo.png", IfNoneMatch=etag)),
            code(lambda: b.head_object(Key="logo.png", IfNoneMatch=etag)),
            code(lambda: b.get_object(Key="logo.png", IfMatch='"0000"')),
            code(lambda: b.head_object(Key="logo.png", IfMatch='"0000"')),
            b.get_object(Key="logo.png", IfMatch=etag, IfNoneMatch='"other"')["ContentLength"]]
`)
  assert.deepStrictEqual(r, ['304: Not Modified', '304: Not Modified',
    'PreconditionFailed: At least one of the pre-conditions you specified did not hold', '412: Precondition Failed', 3])
})

// ---- listing ------------------------------------------------------------------------------------------------------

// Why: a reader pages a listing by NextContinuationToken until IsTruncated is false; keys come in byte order, only
// those under the prefix, KeyCount counts the page, and an empty listing has NO Contents key (a classic KeyError).
test('list_objects_v2: prefix, MaxKeys pages with continuation tokens, StartAfter, byte order, no Contents when empty', async () => {
  const r = await respond(`
def handle():
    for k in ["a/3", "a/1", "a/10", "a/2", "a/é", "a/Z", "b/1", "a"]:
        b.put_object(Key=k, Body=k.encode())
    pages, token = [], None
    while True:
        kw = {"Prefix": "a/", "MaxKeys": 2}
        if token:
            kw["ContinuationToken"] = token
        resp = b.list_objects_v2(**kw)
        pages.append([resp["KeyCount"], resp["IsTruncated"], [c["Key"] for c in resp["Contents"]], "NextContinuationToken" in resp,
                      resp.get("ContinuationToken") == token])
        if not resp["IsTruncated"]:
            break
        token = resp["NextContinuationToken"]
    after = [c["Key"] for c in b.list_objects_v2(Prefix="a/", StartAfter="a/2")["Contents"]]
    empty = b.list_objects_v2(Prefix="zzz/")
    item = b.list_objects_v2(Prefix="b/")["Contents"][0]
    capped = b.list_objects_v2(MaxKeys=5000)["MaxKeys"]
    return [pages, after, sorted(empty.keys()), empty["KeyCount"], sorted(item.keys()), item["Size"], capped,
            code(lambda: b.list_objects_v2(ContinuationToken="not-a-token"))]
`)
  assert.deepStrictEqual(r[0], [
    [2, true, ['a/1', 'a/10'], true, true], [2, true, ['a/2', 'a/3'], true, true], [2, false, ['a/Z', 'a/é'], false, true]])
  assert.deepStrictEqual(r[1], ['a/3', 'a/Z', 'a/é'])
  assert.deepStrictEqual(r[2], ['IsTruncated', 'KeyCount', 'MaxKeys', 'Name', 'Prefix', 'ResponseMetadata'])
  assert.strictEqual(r[3], 0)
  assert.deepStrictEqual(r[4], ['ETag', 'Key', 'LastModified', 'Size', 'StorageClass'])
  assert.strictEqual(r[5], 3)
  assert.strictEqual(r[6], 1000)
  assert.strictEqual(r[7], 'InvalidArgument: The continuation token provided is incorrect')
})

// ---- lifecycle ----------------------------------------------------------------------------------------------------

// Why: a lifecycle rule removes objects under its prefix at their age on the simulated clock (24 Decision 5: gone at
// expiry); an overwrite resets the age, and other prefixes are untouched.
test('lifecycle: tmp/ objects are gone 7 days after their last write; an overwrite resets the age', async () => {
  const DAY = 86400000
  const code = prelude + `
def put(k):
    b.put_object(Key=k, Body=b"x")
def keys():
    return [c["Key"] for c in b.list_objects_v2().get("Contents", [])]
def stat():
    return code(lambda: b.head_object(Key="tmp/a"))
`
  const { traces, result } = await runWorld({ code, parts: [store()], calls: [
    { module: 'app', function: 'put', args: ['tmp/a'] }, { module: 'app', function: 'put', args: ['tmp/b'] },
    { module: 'app', function: 'put', args: ['keep/c'] },
    { module: 'app', function: 'put', args: ['tmp/b'], advance_ms: 3 * DAY },
    { module: 'app', function: 'keys', advance_ms: 4 * DAY - 1000 },
    { module: 'app', function: 'keys', advance_ms: 1000 },
    { module: 'app', function: 'stat' },
    { module: 'app', function: 'keys', advance_ms: 3 * DAY }] })
  assert.deepStrictEqual(traces[4].response, ['keep/c', 'tmp/a', 'tmp/b'])
  assert.deepStrictEqual(traces[5].response, ['keep/c', 'tmp/b'])
  assert.strictEqual(traces[6].response, '404: Not Found')
  assert.deepStrictEqual(traces[7].response, ['keep/c'])
  assert.strictEqual(result.part_stats.media.expired_objects, 2)
})

// ---- faults -------------------------------------------------------------------------------------------------------

// Why: a killed store answers 503 ServiceUnavailable at once ("503" on HEAD), data survives a restart; a slow one past
// botocore's 60 s read timeout raises ReadTimeoutError and the write does not happen.
test('faults: kill gives ServiceUnavailable 503, restart keeps data; slow past 60 s gives ReadTimeoutError, not applied', async () => {
  const code = prelude + `
def put(v):
    try:
        b.put_object(Key="k", Body=v.encode())
        return "ok"
    except ClientError as e:
        return [e.response["Error"]["Code"], e.response["ResponseMetadata"]["HTTPStatusCode"], code(lambda: b.head_object(Key="k"))]
    except ReadTimeoutError as e:
        return ["timeout", str(e)]
def read():
    return b.get_object(Key="k")["Body"].read().decode()
`
  const { traces } = await runWorld({ code, parts: [store()], calls: [
    { module: 'app', function: 'put', args: ['one'] },
    { module: 'app', function: 'put', args: ['two'], actions: [{ part: 'media', action: 'kill' }] },
    { module: 'app', function: 'read', actions: [{ part: 'media', action: 'restart' }] },
    { module: 'app', function: 'put', args: ['three'], actions: [{ part: 'media', action: 'slow', args: { extra_ms: 60000 } }] },
    { module: 'app', function: 'read', actions: [{ part: 'media', action: 'slow', args: { extra_ms: 0 } }] }] })
  assert.deepStrictEqual(traces[1].response, ['ServiceUnavailable', 503, '503: Service Unavailable'])
  assert.strictEqual(traces[1].hops[1].end_ms - traces[1].hops[1].start_ms, 1)
  assert.strictEqual(traces[2].response, 'one')
  assert.deepStrictEqual(traces[3].response, ['timeout', 'Read timeout on endpoint URL: "https://images.s3.amazonaws.com/k"'])
  assert.strictEqual(traces[3].hops[1].end_ms - traces[3].hops[1].start_ms, 60000)
  assert.strictEqual(traces[4].response, 'one')
})

// Why: flush is the "store emptied" fault and snapshot how a test sees contents: plain JSON, keys in order, a UTF-8
// body as text and binary as base64; buckets and their rules stay.
test('Stateful: snapshot lists every bucket in key order as plain JSON; flush empties them and keeps the buckets', async () => {
  const code = prelude + `
def fill():
    b.put_object(Key="z.txt", Body="zed", ContentType="text/plain")
    b.put_object(Key="a.bin", Body=b"\\xff\\x00")
def after():
    b.put_object(Key="new", Body=b"1")
    return b.list_objects_v2()["KeyCount"]
`
  const { result, traces } = await runWorld({ code, parts: [store()], calls: [{ module: 'app', function: 'fill' },
    { actions: [{ part: 'media', action: 'snapshot' }, { part: 'media', action: 'flush' }, { part: 'media', action: 'snapshot' }] },
    { module: 'app', function: 'after' }] })
  const [snap, , emptied] = result.action_results.map((a) => a.result)
  assert.deepStrictEqual(snap.buckets.images.map((o) => [o.Key, o.Body, o.ContentType, o.Size]),
    [['a.bin', { $base64: '/wA=' }, 'binary/octet-stream', 2], ['z.txt', 'zed', 'text/plain', 3]])
  assert.strictEqual(snap.buckets.images[0].LastModified, '2026-01-01T00:00:00+00:00')
  assert.deepStrictEqual(emptied, { buckets: { images: [], reports: [] } })
  assert.strictEqual(traces[1].response, 1)
  assert.deepStrictEqual(result.part_stats.media.objects, { images: 1, reports: 0 })
})

// ---- the file -----------------------------------------------------------------------------------------------------

// Why: a broken `<name>.yaml` must stop the world with the line of the mistake (21 section 4.1), each rule its message.
const BAD_FILES = [
  ['a bad bucket name', 'buckets:\n  Images_1: {}\n', 2, /bucket name 'Images_1'/],
  ['versioning on (refused at first)', 'buckets:\n  imgs:\n    versioning: true\n', 3, /versioning is not available yet/],
  ['an unknown bucket field', 'buckets:\n  imgs:\n    acl: private\n', 3, /unknown field 'acl'/],
  ['a lifecycle rule without whole days', 'buckets:\n  imgs:\n    lifecycle:\n      - prefix: tmp/\n        expire_after_days: 0.5\n', 5, /expire_after_days must be a whole number/],
  ['an unknown lifecycle field', 'buckets:\n  imgs:\n    lifecycle:\n      - prefix: tmp/\n        transition: glacier\n', 5, /unknown lifecycle field 'transition'/],
  ['an unknown top-level setting', 'buckets: {}\nregion: eu\n', 2, /unknown setting 'region'/],
]
for (const [label, text, line, message] of BAD_FILES) {
  test(`file: ${label} is refused with its line`, async () => {
    const v = await fileRefusal(text)
    assert.strictEqual(v.file, 'media.yaml')
    assert.strictEqual(v.line, line)
    assert.match(v.message, message)
  })
}

// Why: the default of 24 section 6.5 is one bucket; with a comments-only file it is named after the part.
test('file: an empty file (comments only) gives one bucket named after the part', async () => {
  const { trace } = await runWorld({ code: 'from katta import blob\ndef handle():\n    blob("media").put_object(Key="k", Body=b"x")\n    return blob("media").list_objects_v2()["KeyCount"]\n', parts: [store('# media.yaml\n')] })
  assert.strictEqual(trace.error, null)
  assert.strictEqual(trace.response, 1)
})

// ---- latency, determinism, sandbox --------------------------------------------------------------------------------

// Why: the hop costs come from capacity.yaml (small-object median, 30 ms), never from numbers in Python.
test('latency: every call costs the capacity.yaml small-object median', async () => {
  const table = loadLatencyTable()
  assert.deepStrictEqual([table['object-storage'].read_ms, table['object-storage'].write_ms], [30, 30])
  const { trace } = await runWorld({ code: prelude + 'def handle():\n    b.put_object(Key="k", Body=b"x")\n    b.get_object(Key="k")\n    b.list_objects_v2()\n', parts: [store()] })
  const hops = trace.hops.filter((h) => h.part === 'media')
  assert.deepStrictEqual(hops.map((h) => [h.operation, h.end_ms - h.start_ms]), [['PutObject', 30], ['GetObject', 30], ['ListObjectsV2', 30]])
})

// Why: same seed, same trace; ETags, dates and tokens may depend on nothing but the workload and the seeded clock.
test('determinism: the same seed gives identical traces for writes, conditions, listings and expiry', async () => {
  const code = prelude + `
import random
def handle():
    out = []
    for i in range(30):
        k = "tmp/%d" % random.randint(0, 9) if i % 2 else "keep/%d" % i
        out.append(code(lambda: b.put_object(Key=k, Body=str(i).encode(), IfNoneMatch="*")))
    resp = b.list_objects_v2(MaxKeys=4)
    return [out, [c["ETag"] for c in resp["Contents"]], resp.get("NextContinuationToken")]
`
  const run = () => runWorld({ code, parts: [store()], seed: 7, calls: [{ module: 'app', function: 'handle' }, { module: 'app', function: 'handle', advance_ms: 8 * 86400000 }] })
  const [a, b] = [await run(), await run()]
  assert.strictEqual(JSON.stringify(a.result), JSON.stringify(b.result))
  assert.ok(a.result.part_stats.media.precondition_failed > 0)
})

// Why: the client object must give no path to the part or the world.
test('sandbox: the S3 client offers no path to the part or the world', async () => {
  const { result } = await runWorld({ code: prelude + 'def handle():\n    return b._send.__closure__\n', parts: [store()] })
  assert.strictEqual(result.ok, false)
  assert.ok(result.violations.some((v) => v.rule === 'attribute' && /__closure__/.test(v.message)))
})
