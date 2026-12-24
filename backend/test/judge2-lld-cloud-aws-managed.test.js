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
