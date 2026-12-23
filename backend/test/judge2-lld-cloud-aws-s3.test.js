// tests: `katta.aws` (plan section 13), the foundation and S3: every operation of the official list is there with its
// parameters, management ones say where to set them, the client changes the same part at the same price as blob()
// does, with boto3's errors, paginators, waiters and resources. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { officialList, coverage } = require('./judge2LldCloudKit')
const { buildDesign } = require('../judge2/lld/build/build')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const LIST = officialList('aws')
const BUCKETS = 'buckets:\n  images: {}\n  logs: {versioning: true}\n  vault: {object_lock: true}\n'
const parts = () => [K.blobPart('media', BUCKETS)]
// management in the list, but application code reads or writes data with them, so they are answered
const ANSWERED = ['s3.ListObjectVersions', 's3.GetObjectTagging', 's3.PutObjectTagging', 's3.DeleteObjectTagging',
  's3.GetObjectRetention', 's3.PutObjectRetention', 's3.PutObjectLegalHold', 's3.GetBucketVersioning']
// these cannot be modelled; each says why
const REFUSED = ['s3.CreateSession', 's3.RenameObject', 's3.GetObjectTorrent', 's3.RestoreObject',
  's3.SelectObjectContent', 's3.WriteGetObjectResponse', 's3.GetObjectAnnotation', 's3.ListObjectAnnotations']

// one request of reader code; fails the test on a world or request error
async function respond(code, opts = {}) {
  const { trace, result } = await K.runWorld({ code, parts: parts(), ...opts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// Why first in the file: the runtime is shared, so this only means something before any test imports a library
test('a design without katta.aws loads none of it', async () => {
  await respond('from katta import blob\ndef handle():\n    blob("images").put_object(Key="a", Body=b"1")\n    return 1\n', { parts: [K.blobPart('media', 'buckets:\n  images: {}\n')] })
  const loaded = runtime.evalTrusted('import sys\nsorted(m for m in sys.modules if m.startswith("katta.cloud.") or m.endswith("_s3"))')
  assert.deepStrictEqual(loaded, [])
})

test('every listed S3 operation exists, takes its parameters, or says where to set it', async () => {
  assert.deepStrictEqual(runtime.evalTrusted('from katta.cloud import aws\nlist(aws.FINISHED)'), ['aws.s3'])
  coverage(runtime, { cloud: 'aws', library: 'katta.aws', file: 'from katta.aws import boto3', parts: parts(), finished: ['aws.s3'], elsewhere: ANSWERED, prelude: `
client = names["boto3"].client("s3")
reverse = {wire: method for method, wire in client.meta.method_to_api_mapping.items()}
class ByWireName:
    def __getattr__(self, wire):
        return getattr(client, reverse[wire], None) if wire in reverse else None
def find(service, cls):
    return ByWireName()
def make(service, cls):
    return client
ERROR = names["ClientError"]
` })
})

// One line for every operation the client answers, in an order the state allows: a method that only exists and crashes
// when called would pass the signature check.
const CALLS = {
  PutObject: 'r = s3.put_object(Bucket="images", Key="a/b", Body=b"hello world", ContentType="text/plain", Metadata={"A": "1"}, Tagging="k=v", ChecksumAlgorithm="SHA256"); assert r["ETag"] and r["ChecksumSHA256"]',
  GetObject: 'g = s3.get_object(Bucket="images", Key="a/b", Range="bytes=0-4"); assert (g["Body"].read(), g["ContentRange"], g["Metadata"], g["TagCount"]) == (b"hello", "bytes 0-4/11", {"a": "1"}, 1)',
  HeadObject: 'assert s3.head_object(Bucket="images", Key="a/b", ChecksumMode="ENABLED")["ChecksumSHA256"]',
  GetObjectAttributes: 'assert s3.get_object_attributes(Bucket="images", Key="a/b", ObjectAttributes=["ObjectSize"])["ObjectSize"] == 11',
  CopyObject: 'assert s3.copy_object(Bucket="logs", Key="c", CopySource={"Bucket": "images", "Key": "a/b"})["CopyObjectResult"]["ETag"]',
  GetObjectTagging: 'assert s3.get_object_tagging(Bucket="images", Key="a/b")["TagSet"] == [{"Key": "k", "Value": "v"}]',
  PutObjectTagging: 's3.put_object_tagging(Bucket="images", Key="a/b", Tagging={"TagSet": [{"Key": "x", "Value": "y"}]})',
  DeleteObjectTagging: 's3.delete_object_tagging(Bucket="images", Key="a/b"); assert s3.get_object_tagging(Bucket="images", Key="a/b")["TagSet"] == []',
  ListObjectsV2: 'assert [o["Key"] for o in s3.list_objects_v2(Bucket="images", Prefix="a/")["Contents"]] == ["a/b"]',
  ListObjects: 'assert s3.list_objects(Bucket="images", Delimiter="/")["CommonPrefixes"] == [{"Prefix": "a/"}]',
  ListBuckets: 'assert [b["Name"] for b in s3.list_buckets()["Buckets"]] == ["images", "logs", "vault"]',
  HeadBucket: 'assert s3.head_bucket(Bucket="images")["BucketRegion"] == "us-east-1"',
  GetBucketLocation: 'assert s3.get_bucket_location(Bucket="images")["LocationConstraint"] is None',
  GetBucketVersioning: 'assert s3.get_bucket_versioning(Bucket="logs")["Status"] == "Enabled" and "Status" not in s3.get_bucket_versioning(Bucket="images")',
  DeleteObject: 's3.put_object(Bucket="logs", Key="c", Body=b"two"); assert s3.delete_object(Bucket="logs", Key="c")["DeleteMarker"]',
  ListObjectVersions: 'v = s3.list_object_versions(Bucket="logs"); assert [x["IsLatest"] for x in v["Versions"]] == [False, False]; s3.delete_object(Bucket="logs", Key="c", VersionId=v["DeleteMarkers"][0]["VersionId"]); assert s3.get_object(Bucket="logs", Key="c")["Body"].read() == b"two"',
  DeleteObjects: 'd = s3.delete_objects(Bucket="images", Delete={"Objects": [{"Key": "none"}]}); assert d["Deleted"] == [{"Key": "none"}]',
  CreateMultipartUpload: 'up = s3.create_multipart_upload(Bucket="images", Key="big")["UploadId"]; names = {"Bucket": "images", "Key": "big", "UploadId": up}',
  UploadPart: 'one = s3.upload_part(**names, PartNumber=1, Body=b"x" * (5 << 20))["ETag"]',
  UploadPartCopy: 'two = s3.upload_part_copy(**names, PartNumber=2, CopySource="images/a/b", CopySourceRange="bytes=6-10")["CopyPartResult"]["ETag"]',
  GetPart: 'assert s3.get_part(**names, PartNumber=2)["Body"] == b"world"',
  ListParts: 'assert [p["Size"] for p in s3.list_parts(**names)["Parts"]] == [5 << 20, 5]',
  ListMultipartUploads: 'assert [u["Key"] for u in s3.list_multipart_uploads(Bucket="images")["Uploads"]] == ["big"]',
  CompleteMultipartUpload: 'done = s3.complete_multipart_upload(**names, MultipartUpload={"Parts": [{"PartNumber": 1, "ETag": one}, {"PartNumber": 2, "ETag": two}]}); assert done["ETag"].endswith(\'-2"\') and s3.get_object(Bucket="images", Key="big", PartNumber=2)["Body"].read() == b"world"',
  AbortMultipartUpload: 'gone = s3.create_multipart_upload(Bucket="images", Key="g")["UploadId"]; s3.abort_multipart_upload(Bucket="images", Key="g", UploadId=gone); assert "Uploads" not in s3.list_multipart_uploads(Bucket="images")',
  PutObjectRetention: 's3.put_object(Bucket="vault", Key="w", Body=b"1"); s3.put_object_retention(Bucket="vault", Key="w", Retention={"Mode": "GOVERNANCE", "RetainUntilDate": datetime.datetime(2030, 1, 1)})',
  GetObjectRetention: 'assert s3.get_object_retention(Bucket="vault", Key="w")["Retention"]["Mode"] == "GOVERNANCE"',
  PutObjectLegalHold: 's3.put_object_legal_hold(Bucket="vault", Key="w", LegalHold={"Status": "ON"}); refused(lambda: s3.delete_object(Bucket="vault", Key="w", VersionId=s3.head_object(Bucket="vault", Key="w")["VersionId"], BypassGovernanceRetention=True), "AccessDenied")',
  GetObjectLegalHold: 'assert s3.get_object_legal_hold(Bucket="vault", Key="w")["LegalHold"] == {"Status": "ON"}',
}
const PRELUDE = `import datetime
from katta.aws import boto3, ClientError

def refused(call, code):
    try:
        call()
    except ClientError as e:
        assert e.response["Error"]["Code"] == code, e.response["Error"]
        return
    raise AssertionError("not refused")

def handle():
    s3 = boto3.client("s3")
`

// Why: the signature check cannot see a method that crashes
test('every S3 operation the client answers runs', async () => {
  const listed = LIST['aws.s3'].operations.filter((o) => o.use === 'run-time').map((o) => o.name)
  const wanted = [...listed, ...ANSWERED].filter((n) => !REFUSED.includes(n)).map((n) => n.split('.')[1])
  assert.deepStrictEqual(Object.keys(CALLS).sort(), [...new Set(wanted)].sort())
  await respond(`${PRELUDE}${Object.values(CALLS).map((line) => `    ${line}\n`).join('')}    return "ok"\n`)
})

test('what cannot be modelled says why, and management says where to set it', async () => {
  const r = await respond(`from katta.aws import boto3, ClientError
def handle():
    s3 = boto3.client("s3")
    out = []
    for call in (lambda: s3.create_bucket(Bucket="new"), lambda: s3.restore_object(Bucket="images", Key="k"),
                 lambda: s3.select_object_content(Bucket="images", Key="k", Expression="x", ExpressionType="SQL", InputSerialization={}, OutputSerialization={})):
        try:
            call()
        except ClientError as e:
            out.append(e.response["Error"]["Message"])
    return out
`)
  assert.match(r[0], /management operation.*media\.yaml/)
  assert.match(r[1], /archive restores/)
  assert.match(r[2], /S3 Select is closed/)
})

// ---- boto3's ways -------------------------------------------------------------------------------------------------
test('errors, parameter validation, sessions and exception classes read as in boto3', async () => {
  const r = await respond(`from katta.aws import boto3, botocore, ClientError, ParamValidationError, Config
def handle():
    s3 = boto3.session.Session(region_name="eu-central-1").client("s3", config=Config(retries={"max_attempts": 3}))
    out = [s3.meta.region_name, s3.meta.service_model.service_name]
    try:
        s3.get_object(Bucket="images", Key="nope")
    except s3.exceptions.NoSuchKey as e:
        out.append([e.response["ResponseMetadata"]["HTTPStatusCode"], e.operation_name])
    try:
        s3.head_object(Bucket="images", Key="nope")
    except botocore.exceptions.ClientError as e:
        out.append(e.response["Error"]["Code"])
    try:
        s3.put_object(Bucket="images", Key=5, Boddy=1)
    except ParamValidationError as e:
        text = str(e)
        out.append(["Unknown parameter" in text, "Invalid type for parameter Key" in text])
    try:
        s3.put_object("images")
    except TypeError:
        out.append("keywords only")
    try:
        boto3.client("nothing")
    except botocore.exceptions.UnknownServiceError:
        out.append("unknown service")
    try:
        s3.put_object(Bucket="images", Key="k", Body=b"1", ACL="public-read")
    except ClientError as e:
        out.append(e.response["Error"]["Code"])
    try:
        s3.put_object(Bucket="absent", Key="k")
    except s3.exceptions.NoSuchBucket:
        out.append("no bucket")
    return out
`)
  assert.deepStrictEqual(r, ['eu-central-1', 's3', [404, 'GetObject'], '404', [true, true], 'keywords only', 'unknown service', 'AccessControlListNotSupported', 'no bucket'])
})

test('paginators, waiters, presigned URLs and managed transfers', async () => {
  const r = await respond(`from katta.aws import boto3, TransferConfig
from katta.aws import botocore
class Buf:
    def __init__(self, data=b""):
        self.data = data
    def read(self):
        return self.data
    def write(self, more):
        self.data += more
def handle():
    s3 = boto3.client("s3")
    for i in range(5):
        s3.put_object(Bucket="images", Key="p/%d" % i, Body=b"x")
    pages = s3.get_paginator("list_objects_v2").paginate(Bucket="images", PaginationConfig={"PageSize": 2})
    out = [[len(p["Contents"]) for p in pages]]
    cut = s3.get_paginator("list_objects_v2").paginate(Bucket="images", PaginationConfig={"PageSize": 2, "MaxItems": 3}).build_full_result()
    rest = s3.get_paginator("list_objects_v2").paginate(Bucket="images", PaginationConfig={"StartingToken": cut["NextToken"]}).build_full_result()
    out.append([[o["Key"] for o in cut["Contents"]], [o["Key"] for o in rest["Contents"]]])
    s3.get_waiter("object_exists").wait(Bucket="images", Key="p/0")
    try:
        s3.get_waiter("object_exists").wait(Bucket="images", Key="zz", WaiterConfig={"Delay": 2, "MaxAttempts": 3})
    except botocore.exceptions.WaiterError as e:
        out.append("Max attempts exceeded" in str(e))
    out.append(s3.generate_presigned_url("get_object", Params={"Bucket": "images", "Key": "p/0"}, ExpiresIn=60).split("?")[0])
    post = s3.generate_presigned_post("images", "u/\${filename}")
    out.append([post["url"], post["fields"]["key"]])
    small = TransferConfig(multipart_threshold=6 << 20, multipart_chunksize=5 << 20)
    s3.upload_fileobj(Buf(b"y" * (11 << 20)), "images", "tf", Config=small)
    got = Buf()
    s3.download_fileobj("images", "tf", got, Config=small)
    s3.copy({"Bucket": "images", "Key": "tf"}, "logs", "tf2", Config=small)
    out.append([len(got.data), s3.head_object(Bucket="logs", Key="tf2")["ContentLength"], s3.head_object(Bucket="images", Key="tf")["ETag"].endswith('-3"')])
    return out
`)
  assert.deepStrictEqual(r, [[2, 2, 1], [['p/0', 'p/1', 'p/2'], ['p/3', 'p/4']], true, 'https://images.s3.amazonaws.com/p/0', ['https://images.s3.amazonaws.com/', 'u/${filename}'], [11 << 20, 11 << 20, true]])
})

test('the resource: Bucket, Object, collections and their batch delete', async () => {
  const r = await respond(`from katta.aws import boto3
def handle():
    s3 = boto3.resource("s3")
    bucket = s3.Bucket("images")
    bucket.put_object(Key="a/1", Body="text")
    s3.Object("images", "a/2").put(Body=b"more")
    out = [[o.key for o in bucket.objects.filter(Prefix="a/")], [b.name for b in s3.buckets.all()]]
    o = s3.Object("images", "a/1")
    out.append([o.content_length, o.get()["Body"].read().decode()])
    o.delete()
    bucket.objects.all().delete()
    out.append(list(bucket.objects.all()))
    s3.Bucket("logs").put_object(Key="v", Body=b"1")
    s3.Bucket("logs").put_object(Key="v", Body=b"2")
    out.append(len(list(s3.Bucket("logs").object_versions.all())))
    return out
`)
  assert.deepStrictEqual(r, [['a/1', 'a/2'], ['images', 'logs', 'vault'], [4, 'text'], [], 2])
})

// Why: the generic client writes to the same part, so a versioned bucket must keep its versions too
test('blob() and boto3 see one versioned bucket', async () => {
  const r = await respond(`from katta import blob
from katta.aws import boto3
def handle():
    b, s3 = blob("logs"), boto3.client("s3")
    b.put_object(Key="k", Body=b"1")
    s3.put_object(Bucket="logs", Key="k", Body=b"2")
    b.delete_object(Key="k")
    v = s3.list_object_versions(Bucket="logs")
    return [len(v["Versions"]), len(v["DeleteMarkers"])]
`)
  assert.deepStrictEqual(r, [2, 1])
})

// ---- the same state at the same price as the generic client -------------------------------------------------------
async function footprint(code) {
  const { result, trace } = await K.runWorld({ code, parts: [K.blobPart('media', 'buckets:\n  images: {}\n')], calls: [{ module: 'app', function: 'handle' }, { actions: [{ part: 'media', action: 'snapshot' }] }] })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return { state: result.action_results.map((a) => a.result), calls: trace.hops.map((h) => `${h.part} ${h.operation} ${h.outcome === 'ok'} ${h.end_ms - h.start_ms}`), answer: trace.response }
}

// Why: a facade that stored or priced differently would make a design pass or fail by the client it chose
test('a scenario leaves the same state, calls and times through blob() and through boto3', async () => {
  const scenario = (make, b) => `${make}
def handle():
    s3 = ${b}
    s3.put_object(${'BUCKET'}Key="a/1", Body=b"one", ContentType="text/plain", Metadata={"owner": "u"}, IfNoneMatch="*")
    s3.put_object(${'BUCKET'}Key="a/2", Body=b"two", ContentType="text/plain")
    try:
        s3.put_object(${'BUCKET'}Key="a/1", Body=b"lost", ContentType="text/plain", IfNoneMatch="*")
    except ClientError:
        pass
    s3.head_object(${'BUCKET'}Key="a/1")
    s3.delete_object(${'BUCKET'}Key="a/2")
    s3.list_objects_v2(${'BUCKET'}Prefix="a/")
    return s3.get_object(${'BUCKET'}Key="a/1")["Body"].read().decode()
`
  const generic = await footprint(scenario('from katta import blob, ClientError', 'blob("images")').replaceAll('BUCKET', ''))
  const aws = await footprint(scenario('from katta.aws import boto3, ClientError', 'boto3.client("s3")').replaceAll('BUCKET', 'Bucket="images", '))
  assert.deepStrictEqual(aws.state, generic.state)
  assert.deepStrictEqual(aws.calls, generic.calls)
  assert.strictEqual(aws.answer, generic.answer)
})

// ---- the check before a run ---------------------------------------------------------------------------------------
const APP = 'from katta.aws import boto3\ndef handle(request):\n    boto3.client("s3").put_object(Bucket="images", Key="k", Body=b"1")\n    return {"statusCode": 200}\n'
const build = (component, code = APP, arrows = ['media']) => buildDesign({
  canvas: {
    parts: [{ id: 'api', kind: 'server' }, { id: 'media', kind: 'object-storage', ...(component && { component }) }],
    arrows: arrows.map((to) => ({ from: 'api', to })),
  },
  files: { 'api.py': code, 'media.yaml': 'buckets:\n  images: {}\n' },
  runtime,
  latency: K.loadLatencyTable(),
})

test('a boto3 call needs its arrow, an AWS part and, for the resource and the transfers, a written name', async () => {
  const findings = async (...args) => {
    const built = await build(...args)
    return JSON.stringify([...built.errors, ...built.wiringFound])
  }
  assert.strictEqual(await findings('aws.s3'), '[]')
  assert.match(await findings('aws.s3', APP, []), /arrow/)
  assert.match(await findings('gcp.cloud-storage'), /AWS libraries work only on AWS parts/)
  for (const line of ['boto3.resource("s3").Bucket("images").put_object(Key="k")', 'boto3.client("s3").copy({"Bucket": "images", "Key": "k"}, "images", "c")', 'boto3.client("s3").generate_presigned_url("get_object", Params={"Bucket": "images", "Key": "k"})']) {
    assert.match(await findings('aws.s3', APP.replace('boto3.client("s3").put_object(Bucket="images", Key="k", Body=b"1")', line), []), /arrow/, line)
  }
})

test('import boto3 itself says what to write instead', async () => {
  const { result } = await K.runWorld({ code: 'import boto3\ndef handle():\n    return 1\n', parts: parts() })
  assert.match(JSON.stringify(result.violations), /from katta\.aws import/)
})
