// tests: `katta.aws` for the managed services: the official lists, and that each boto3 client leaves the same state at
// the same cost as katta's own client of the part, with the service's main error. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { coverage } = require('./judge2LldCloudKit')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const drawn = (part, component) => ({ ...part, component })

// One client per boto3 name, each operation looked up by its wire name
function listed(ids, parts, elsewhere = []) {
  coverage(runtime, { cloud: 'aws', library: 'katta.aws', file: 'from katta.aws import boto3', parts, finished: ids, elsewhere, prelude: `
class ByWireName:
    def __init__(self, name):
        self.client = names["boto3"].client(name)
        self.reverse = {wire: m for m, wire in self.client.meta.method_to_api_mapping.items()}
    def __getattr__(self, wire):
        return getattr(self.client, self.reverse[wire], None) if wire in self.reverse else None
made = {}
def find(service, cls):
    if cls not in made:
        made[cls] = ByWireName(cls)
    return made[cls]
def make(service, cls):
    return find(service, cls).client
ERROR = names["ClientError"]
` })
}

async function run(code, parts) {
  const { trace, result, traces } = await K.runWorld({ code: `import json\nfrom katta.aws import boto3, ClientError\n${code}`, parts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return { response: trace.response, trace, traces }
}

// The calls a run made and what they cost, for comparing the two clients
const cost = (trace) => trace.hops.map((h) => [h.part, h.operation, h.latency_us])

const SECRETS = 'secrets:\n  db_password: sample-password\n  api_token: sample-token\n  app_key: sample-key\n'
const vault = (component) => drawn(K.secretsPart('vault', SECRETS), component)

test('every listed Secrets Manager and KMS operation exists or says where to set it', () => {
  listed(['aws.secrets-manager', 'aws.kms'], [vault('aws.secrets-manager')])
})

test('boto3 reads, writes and rotates a secret as secrets_manager() does, at the same cost', async () => {
  const body = `
    first = s.get_secret_value(SecretId="db_password")
    s.put_secret_value(SecretId="db_password", SecretString="two")
    s.rotate_secret(SecretId="db_password")
    previous = s.get_secret_value(SecretId="db_password", VersionStage="AWSPREVIOUS")["SecretString"]
    return [first["SecretString"], first["VersionId"], previous, s.get_secret_value(SecretId="db_password")["SecretString"]]`
  const theirs = await run(`def handle():\n    s = boto3.client("secretsmanager")${body}`, [vault('aws.secrets-manager')])
  const ours = await run(`from katta import secrets_manager\ndef handle():\n    s = secrets_manager("vault")${body}`, [vault('aws.secrets-manager')])
  assert.deepStrictEqual(theirs.response, ours.response)
  assert.deepStrictEqual(cost(theirs.trace), cost(ours.trace))
})

test('a secret is found by name or ARN, batched, listed and described; a missing one raises ResourceNotFoundException', async () => {
  const { response, trace } = await run(`def handle():
    s = boto3.client("secretsmanager")
    arn = s.get_secret_value(SecretId="api_token")["ARN"]
    got = s.batch_get_secret_value(SecretIdList=[arn, "db_password", "nope"])
    token = "0" * 32
    one = s.put_secret_value(SecretId="api_token", SecretString="v", ClientRequestToken=token)["VersionId"]
    again = s.put_secret_value(SecretId="api_token", SecretString="v", ClientRequestToken=token)["VersionId"]
    stages = s.describe_secret(SecretId="api_token")["VersionIdsToStages"]
    pages = [p["SecretList"][0]["Name"] for p in s.get_paginator("list_secrets").paginate(PaginationConfig={"PageSize": 1})]
    try:
        s.get_secret_value(SecretId="nope")
    except s.exceptions.ResourceNotFoundException as e:
        missing = e.response["Error"]["Code"]
    return [sorted(x["SecretString"] for x in got["SecretValues"]), [e["SecretId"] for e in got["Errors"]], one == again == token,
            sorted(stages.values()), pages, missing, len(s.get_random_password(PasswordLength=12)["RandomPassword"])]`, [vault('aws.secrets-manager')])
  assert.deepStrictEqual(response, [['sample-password', 'sample-token'], ['nope'], true, [['AWSCURRENT'], ['AWSPREVIOUS']],
    ['api_token', 'app_key', 'db_password'], 'ResourceNotFoundException', 12])
  assert.strictEqual(trace.hops.filter((h) => h.operation === 'get_batch').length, 1)
})

test('the KMS stand-ins open only their own unchanged ciphertext and signature, also after the key rotates', async () => {
  const { response } = await run(`def handle():
    k = boto3.client("kms")
    s = boto3.client("secretsmanager")
    box = k.encrypt(KeyId="alias/app_key", Plaintext=b"card 4242", EncryptionContext={"user": "a1"})["CiphertextBlob"]
    data = k.generate_data_key(KeyId="app_key", KeySpec="AES_256")
    sig = k.sign(KeyId="app_key", Message=b"order 1", SigningAlgorithm="RSASSA_PSS_SHA_256")["Signature"]
    s.rotate_secret(SecretId="app_key")
    opened = k.decrypt(CiphertextBlob=box, EncryptionContext={"user": "a1"})["Plaintext"].decode()
    same = k.decrypt(CiphertextBlob=data["CiphertextBlob"])["Plaintext"] == data["Plaintext"]
    good = k.verify(KeyId="app_key", Message=b"order 1", Signature=sig, SigningAlgorithm="RSASSA_PSS_SHA_256")["SignatureValid"]
    refused = []
    for call in (lambda: k.decrypt(CiphertextBlob=box, EncryptionContext={"user": "b2"}),
                 lambda: k.decrypt(CiphertextBlob=box[:-1] + b"x", EncryptionContext={"user": "a1"}),
                 lambda: k.decrypt(CiphertextBlob=box, KeyId="api_token", EncryptionContext={"user": "a1"}),
                 lambda: k.verify(KeyId="app_key", Message=b"order 2", Signature=sig, SigningAlgorithm="RSASSA_PSS_SHA_256"),
                 lambda: k.encrypt(KeyId="nope", Plaintext=b"x")):
        try:
            call()
        except ClientError as e:
            refused.append(e.response["Error"]["Code"])
    return [opened, b"card" in box, len(data["Plaintext"]), same, good, refused]`, [vault('aws.kms')])
  assert.deepStrictEqual(response, ['card 4242', false, 32, true, true,
    ['InvalidCiphertextException', 'InvalidCiphertextException', 'IncorrectKeyException', 'KMSInvalidSignatureException', 'NotFoundException']])
})

const pool = () => drawn(K.identityPart('users'), 'aws.cognito')

test('every listed Cognito operation exists or says where to set it', () => {
  listed(['aws.cognito'], [pool()])
})

test('boto3 signs up and in as identity() does, at the same cost', async () => {
  const body = `
    made = p.sign_up(ClientId="users", Username="asha", Password="sample-password")["UserConfirmed"]
    t = p.initiate_auth(ClientId="users", AuthFlow="USER_PASSWORD_AUTH", AuthParameters={"USERNAME": "asha", "PASSWORD": "sample-password"})["AuthenticationResult"]
    name = p.get_user(AccessToken=t["AccessToken"])["Username"]
    p.global_sign_out(AccessToken=t["AccessToken"])
    return [made, name, sorted(t)]`
  const theirs = await run(`def handle():\n    p = boto3.client("cognito-idp")${body}`, [pool()])
  const ours = await run(`from katta import identity\ndef handle():\n    p = identity("users")${body}`, [pool()])
  assert.deepStrictEqual(theirs.response, ours.response)
  assert.deepStrictEqual(cost(theirs.trace), cost(ours.trace))
})

test('users are changed and removed through boto3; a wrong password raises NotAuthorizedException', async () => {
  const { response } = await run(`def handle():
    p = boto3.client("cognito-idp")
    pool = "us-east-1_AbCd12345"
    p.sign_up(ClientId="3n4b5urk1ft4fl3mg5e62d9ado", Username="asha", Password="sample-password", UserAttributes=[{"Name": "email", "Value": "a@example.com"}])
    auth = {"USERNAME": "asha", "PASSWORD": "wrong-password"}
    try:
        p.admin_initiate_auth(UserPoolId=pool, ClientId="x", AuthFlow="ADMIN_USER_PASSWORD_AUTH", AuthParameters=auth)
    except p.exceptions.NotAuthorizedException as e:
        refused = e.response["Error"]["Code"]
    p.admin_set_user_password(UserPoolId=pool, Username="asha", Password="wrong-password", Permanent=True)
    t = p.initiate_auth(ClientId="x", AuthFlow="USER_PASSWORD_AUTH", AuthParameters=auth)["AuthenticationResult"]
    p.update_user_attributes(AccessToken=t["AccessToken"], UserAttributes=[{"Name": "city", "Value": "Pune"}])
    got = p.admin_get_user(UserPoolId=pool, Username="asha")["UserAttributes"]
    names = [u["Username"] for u in p.list_users(UserPoolId=pool)["Users"]]
    p.delete_user(AccessToken=t["AccessToken"])
    try:
        p.admin_get_user(UserPoolId=pool, Username="asha")
    except p.exceptions.UserNotFoundException:
        gone = True
    try:
        p.forgot_password(ClientId="x", Username="asha")
    except ClientError as e:
        unsimulated = e.response["Error"]["Code"]
    return [refused, [a["Value"] for a in got], names, gone, unsimulated]`, [pool()])
  assert.deepStrictEqual(response, ['NotAuthorizedException', ['a@example.com', 'Pune'], ['asha'], true, 'NotImplemented'])
})

const MODEL = 'answers:\n  - {contains: refund, text: Refunds take five days.}\npredictions:\n  - {input: {age: 30}, output: 0.2}\n'
const model = (component) => drawn(K.mlPart('brain', MODEL), component)

test('every listed Bedrock and SageMaker operation exists or says where to set it', () => {
  listed(['aws.bedrock', 'aws.sagemaker-ai'], [model('aws.bedrock')])
})

test('converse and invoke_endpoint answer as ml_model() does, at the same cost', async () => {
  const theirs = await run(`def handle():
    b = boto3.client("bedrock-runtime")
    r = b.converse(modelId="anthropic.claude-3-haiku-20240307-v1:0", messages=[{"role": "user", "content": [{"text": "How long do refunds take?"}]}])
    s = boto3.client("sagemaker-runtime").invoke_endpoint(EndpointName="brain", ContentType="application/json", Body=json.dumps({"instances": [{"age": 30}]}))
    return [r["output"]["message"]["content"][0]["text"], r["usage"], json.loads(s["Body"].read())["predictions"]]`, [model('aws.bedrock')])
  const ours = await run(`from katta import ml_model
def handle():
    m = ml_model("brain")
    r = m.generate("How long do refunds take?")
    return [r["text"], r["usage"], m.predict([{"age": 30}])["predictions"]]`, [model('aws.bedrock')])
  assert.deepStrictEqual(theirs.response, ours.response)
  assert.deepStrictEqual(theirs.trace.hops.map((h) => h.latency_us), ours.trace.hops.map((h) => h.latency_us))
})

test('the last message chooses the answer; invoke_model speaks each family\'s body; a bad request is refused', async () => {
  const { response } = await run(`def handle():
    b = boto3.client("bedrock-runtime")
    turns = [{"role": "user", "content": [{"text": "refund?"}]}, {"role": "assistant", "content": [{"text": "Five days."}]}, {"role": "user", "content": [{"text": "thanks"}]}]
    later = b.converse(modelId="brain", system=[{"text": "Be short."}], messages=turns, inferenceConfig={"maxTokens": 1})
    ask = [{"role": "user", "content": [{"type": "text", "text": "refund"}]}]
    claude = json.loads(b.invoke_model(modelId="brain", body=json.dumps({"anthropic_version": "bedrock-2023-05-31", "max_tokens": 50, "messages": ask}))["body"].read())
    titan = json.loads(b.invoke_model(modelId="brain", body=json.dumps({"inputText": "refund"}))["body"].read())
    codes = []
    for call in (lambda: b.converse(modelId="brain", messages=[]), lambda: b.invoke_model(modelId="brain", body="x"),
                 lambda: b.converse_stream(modelId="brain", messages=turns)):
        try:
            call()
        except ClientError as e:
            codes.append(e.response["Error"]["Code"])
    return [later["stopReason"], later["usage"]["outputTokens"], claude["content"][0]["text"], titan["results"][0]["outputText"], codes]`, [model('aws.bedrock')])
  assert.deepStrictEqual(response, ['end_turn', 1, 'Refunds take five days.', 'Refunds take five days.', ['ValidationException', 'ValidationException', 'NotImplemented']])
})

const MONITOR = 'alarms:\n  too_many_errors: {metric: errors, stat: sum, above: 2, period_seconds: 60}\n'
const monitor = (component) => drawn(K.monitoringPart('watch', MONITOR), component)

test('every listed CloudWatch, Logs and X-Ray operation exists or says where to set it', () => {
  listed(['aws.cloudwatch', 'aws.x-ray'], [monitor('aws.cloudwatch')], ['cloudwatch.DescribeAlarms'])
})

test('one value put with boto3 is a count of monitoring(), at the same cost, and raises the same alarm', async () => {
  const theirs = await run(`def handle():
    c = boto3.client("cloudwatch")
    c.put_metric_data(Namespace="app", MetricData=[{"MetricName": "errors", "Value": 3}])
    return c.describe_alarms(AlarmNames=["too_many_errors"])["MetricAlarms"][0]["StateValue"]`, [monitor('aws.cloudwatch')])
  const ours = await run(`from katta import monitoring
def handle():
    m = monitoring("watch")
    m.increment("errors", 3)
    return m.alarm_state("too_many_errors")`, [monitor('aws.cloudwatch')])
  assert.deepStrictEqual([theirs.response, ours.response], ['ALARM', 'ALARM'])
  assert.deepStrictEqual(cost(theirs.trace)[0], cost(ours.trace)[0])
})

test('metrics and log lines are read back; a stream made twice raises ResourceAlreadyExistsException', async () => {
  const { response } = await run(`import datetime, time
def handle():
    c, logs = boto3.client("cloudwatch"), boto3.client("logs")
    c.put_metric_data(Namespace="app", MetricData=[{"MetricName": "ms", "Values": [2, 4], "Counts": [1, 2]}])
    now = datetime.datetime.now(datetime.timezone.utc)
    window = {"StartTime": now - datetime.timedelta(minutes=5), "EndTime": now + datetime.timedelta(minutes=5)}
    stats = c.get_metric_statistics(Namespace="app", MetricName="ms", Period=3600, Statistics=["Sum", "SampleCount"], **window)["Datapoints"]
    data = c.get_metric_data(MetricDataQueries=[{"Id": "m", "MetricStat": {"Metric": {"Namespace": "app", "MetricName": "ms"}, "Period": 3600, "Stat": "Maximum"}}], **window)
    logs.create_log_stream(logGroupName="/app/watch", logStreamName="s1")
    try:
        logs.create_log_stream(logGroupName="watch", logStreamName="s1")
    except logs.exceptions.ResourceAlreadyExistsException:
        twice = True
    logs.put_log_events(logGroupName="watch", logStreamName="s1", logEvents=[{"timestamp": int(time.time() * 1000), "message": "order a1 failed"}, {"timestamp": int(time.time() * 1000), "message": "order a2 ok"}])
    found = [e["message"] for e in logs.filter_log_events(logGroupName="watch", filterPattern="failed")["events"]]
    sent = boto3.client("xray").put_trace_segments(TraceSegmentDocuments=['{"id": "1", "name": "a", "trace_id": "1-x", "start_time": 1}', "no"])
    return [stats[0]["Sum"], stats[0]["SampleCount"], data["MetricDataResults"][0]["Values"], twice, found, len(sent["UnprocessedTraceSegments"])]`, [monitor('aws.cloudwatch')])
  assert.deepStrictEqual(response, [10, 3, [4], true, ['order a1 failed'], 1])
})

const sender = (component) => drawn(K.notificationPart('mail', 'rate_limit_per_s: {sms: 1}\n'), component)

test('every listed SES and End User Messaging operation exists or says where to set it', () => {
  listed(['aws.ses', 'aws.end-user-messaging'], [sender('aws.ses')])
})

test('one SES email is the send of notify(), at the same cost', async () => {
  const theirs = await run(`def handle():
    return boto3.client("sesv2").send_email(FromEmailAddress="shop@example.com", Destination={"ToAddresses": ["a@example.com"]}, Content={"Simple": {"Subject": {"Data": "Hi"}, "Body": {"Text": {"Data": "Paid"}}}})["MessageId"]`, [sender('aws.ses')])
  const ours = await run(`from katta import notify\ndef handle():\n    return notify("mail").send_email("a@example.com", "Hi", "Paid")["MessageId"]`, [sender('aws.ses')])
  assert.strictEqual(theirs.response, ours.response)
  assert.deepStrictEqual(cost(theirs.trace), cost(ours.trace))
})

test('a mail to several is one request; a bad address and the rate raise the service\'s errors', async () => {
  const { response, trace } = await run(`def handle():
    m = boto3.client("sesv2")
    body = {"Simple": {"Subject": {"Data": "Hi"}, "Body": {"Html": {"Data": "<p>x</p>"}}}}
    m.send_email(Destination={"ToAddresses": ["a@example.com"], "BccAddresses": ["b@example.com"]}, Content=body)
    codes = []
    try:
        m.send_email(Destination={"ToAddresses": ["a@example.com", "nope"]}, Content=body)
    except m.exceptions.BadRequestException as e:
        codes.append(e.response["Error"]["Code"])
    t = boto3.client("pinpoint-sms-voice-v2")
    t.send_text_message(DestinationPhoneNumber="+14155550100", MessageBody="code 1")
    try:
        t.send_text_message(DestinationPhoneNumber="+14155550100", MessageBody="code 2")
    except t.exceptions.ThrottlingException as e:
        codes.append(e.response["Error"]["Code"])
    return codes`, [sender('aws.ses')])
  assert.deepStrictEqual(response, ['BadRequestException', 'ThrottlingException'])
  assert.strictEqual(trace.hops.filter((h) => h.operation === 'send_mail').length, 2)
})

const vectors = () => drawn(K.vectorPart('store', 'collections:\n  articles: {dimension: 2, metric: cosine}\n'), 'aws.s3-vectors')
const series = () => drawn(K.timeseriesPart('metrics', 'buckets:\n  cpu_table: {}\n'), 'aws.timestream')

test('every listed S3 Vectors and Firehose operation exists or says where to set it', () => {
  listed(['aws.s3-vectors', 'aws.data-firehose'], [vectors()])
})

test('boto3 puts and queries vectors as vector() does, at the same cost; an unknown index raises NotFoundException', async () => {
  const theirs = await run(`def handle():
    s = boto3.client("s3vectors")
    at = {"vectorBucketName": "store", "indexName": "articles"}
    s.put_vectors(vectors=[{"key": "a", "data": {"float32": [1.0, 0.0]}, "metadata": {"lang": "en"}}], **at)
    r = s.query_vectors(topK=1, queryVector={"float32": [1.0, 0.0]}, returnDistance=True, returnMetadata=True, **at)
    return [r["vectors"], r["distanceMetric"]]`, [vectors()])
  const ours = await run(`from katta import vector
def handle():
    v = vector("store").Index("articles")
    v.upsert([{"id": "a", "values": [1.0, 0.0], "metadata": {"lang": "en"}}])
    return v.query(vector=[1.0, 0.0], top_k=1, include_metadata=True)["matches"][0]["metadata"]`, [vectors()])
  assert.deepStrictEqual(theirs.response, [[{ key: 'a', distance: 0, metadata: { lang: 'en' } }], 'cosine'])
  assert.deepStrictEqual(ours.response, { lang: 'en' })
  assert.deepStrictEqual(cost(theirs.trace), cost(ours.trace))
  const more = await run(`def handle():
    s = boto3.client("s3vectors")
    s.put_vectors(indexName="articles", vectors=[{"key": "b", "data": {"float32": [0.0, 1.0]}}])
    names = [v["key"] for v in s.list_vectors(indexName="articles")["vectors"]]
    try:
        s.get_vectors(indexName="nope", keys=["a"])
    except s.exceptions.NotFoundException:
        return names`, [vectors()])
  assert.deepStrictEqual(more.response, ['b'])
})

test('a Timestream record is a point of timeseries(), at the same cost; a query says where to read', async () => {
  const theirs = await run(`def handle():
    boto3.client("timestream-write").write_records(DatabaseName="app", TableName="cpu_table", CommonAttributes={"Dimensions": [{"Name": "host", "Value": "a"}]}, Records=[{"MeasureName": "cpu", "MeasureValue": "0.5"}])
    try:
        boto3.client("timestream-query").query(QueryString="SELECT 1")
    except ClientError as e:
        return "timeseries" in str(e)`, [series()])
  const ours = await run(`from katta import timeseries, Point
def handle():
    timeseries("metrics").write("cpu_table", Point("cpu").tag("host", "a").field("value", 0.5))`, [series()])
  assert.strictEqual(theirs.response, true)
  assert.deepStrictEqual(cost(theirs.trace), cost(ours.trace))
})

const store = (component) => drawn(K.warehousePart('dwh', 'CREATE TABLE events (name text, user_id text);'), component)
const LOAD = 'warehouse("dwh").load_rows("events", [{"name": "view", "user_id": "u1"}, {"name": "view", "user_id": "u2"}])'

test('every listed Athena and Redshift operation exists or says where to set it', () => {
  listed(['aws.athena', 'aws.redshift'], [store('aws.athena')])
})

test('Athena and the Redshift Data API start a SELECT, then read the rows warehouse() reads', async () => {
  const { response, trace } = await run(`import time
from katta import warehouse
def handle():
    ${LOAD}
    a = boto3.client("athena")
    one = a.start_query_execution(QueryString="SELECT name, user_id FROM events WHERE user_id = ?", ExecutionParameters=["'u2'"])["QueryExecutionId"]
    time.sleep(1)
    state = a.get_query_execution(QueryExecutionId=one)["QueryExecution"]["Status"]["State"]
    rows = [[d.get("VarCharValue") for d in r["Data"]] for r in a.get_query_results(QueryExecutionId=one)["ResultSet"]["Rows"]]
    bad = a.start_query_execution(QueryString="DELETE FROM events")["QueryExecutionId"]
    time.sleep(1)
    failed = a.get_query_execution(QueryExecutionId=bad)["QueryExecution"]["Status"]["State"]
    r = boto3.client("redshift-data")
    two = r.execute_statement(WorkgroupName="dwh", Database="dev", Sql="SELECT count(*) AS n FROM events WHERE name = :name", Parameters=[{"name": "name", "value": "view"}])["Id"]
    time.sleep(1)
    try:
        r.describe_statement(Id="nope")
    except r.exceptions.ResourceNotFoundException:
        gone = True
    return [state, rows, failed, r.describe_statement(Id=two)["Status"], r.get_statement_result(Id=two)["Records"], gone]`, [store('aws.athena')])
  assert.deepStrictEqual(response, ['SUCCEEDED', [['name', 'user_id'], ['view', 'u2']], 'FAILED', 'FINISHED', [[{ longValue: 2 }]], true])
  assert.ok(trace.hops.some((h) => h.operation === 'query_start'))
})
