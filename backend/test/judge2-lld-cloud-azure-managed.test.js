// tests: `katta.azure` for the managed services: the official lists, and that each Azure client leaves the same state at
// the same cost as katta's own client of the part, with the service's main error. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { coverage } = require('./judge2LldCloudKit')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const drawn = (part, component) => ({ ...part, component })

// Why one function: every service's list is checked the same way; a class that is not exported under its own name is
// reached through EXTRA
function listed(ids, parts, extra = '') {
  coverage(runtime, { cloud: 'azure', library: 'katta.azure', file: 'from katta.azure import SecretClient', parts, finished: ids, prelude: `
EXTRA = {}
${extra}
def find(service, cls):
    return EXTRA.get(cls) or names.get(cls)
def make(service, cls):
    found = find(service, cls)
    return found("https://account.example.net", names["DefaultAzureCredential"]()) if isinstance(found, type) else found
ERROR = names["AzureError"]
` })
}

async function run(code, parts) {
  const { trace, result } = await K.runWorld({ code, parts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return { response: trace.response, trace }
}

// The calls a run made and what they cost, for comparing the two clients
const cost = (trace) => trace.hops.map((h) => [h.part, h.operation, h.latency_us])

// The same handler written with katta's client and with Azure's: same answer, same calls, same times
async function same(part, theirHead, ourHead) {
  const theirs = await run(theirHead, [part()])
  const ours = await run(ourHead, [part()])
  assert.deepStrictEqual(theirs.response, ours.response)
  assert.deepStrictEqual(cost(theirs.trace), cost(ours.trace))
}

const SECRETS = 'secrets:\n  db_password: sample-password\n  app_key: sample-key\n'
const vault = () => drawn(K.secretsPart('vault', SECRETS), 'azure.key-vault')

test('every listed Key Vault operation exists or says where to set it', () => {
  listed(['azure.key-vault'], [vault()])
})

test('SecretClient reads and writes as secrets_manager() does, at the same cost, and a missing secret is a 404', async () => {
  await same(vault,
    `from katta.azure import SecretClient, DefaultAzureCredential\ndef handle():\n    c = SecretClient("https://v.vault.azure.net", DefaultAzureCredential())\n    a = c.get_secret("db_password").value\n    c.set_secret("db_password", "two")\n    return [a, c.get_secret("db_password").value]`,
    `from katta import secrets_manager\ndef handle():\n    c = secrets_manager("vault")\n    a = c.get_secret_value(SecretId="db_password")["SecretString"]\n    c.put_secret_value(SecretId="db_password", SecretString="two")\n    return [a, c.get_secret_value(SecretId="db_password")["SecretString"]]`)
  const out = await run(`from katta.azure import SecretClient, ResourceNotFoundError\ndef handle():\n    try:\n        SecretClient("https://v.vault.azure.net", None).get_secret("nope")\n    except ResourceNotFoundError as e:\n        return [e.status_code, e.error_code]`, [vault()])
  assert.deepStrictEqual(out.response, [404, 'SecretNotFound'])
})

test('a Key Vault key opens only its own ciphertext', async () => {
  const out = await run(`import hashlib
from katta.azure import KeyClient, CryptographyClient, EncryptionAlgorithm, SignatureAlgorithm, HttpResponseError
def handle():
    keys = KeyClient("https://v.vault.azure.net", None)
    c = keys.get_cryptography_client("app_key")
    sealed = c.encrypt(EncryptionAlgorithm.rsa_oaep_256, b"hello").ciphertext
    other = CryptographyClient(keys.get_key("db_password"), None)
    try:
        other.decrypt(EncryptionAlgorithm.rsa_oaep_256, sealed)
        bad = "opened"
    except HttpResponseError as e:
        bad = e.status_code
    digest = hashlib.sha256(b"m").digest()
    signed = c.sign(SignatureAlgorithm.rs256, digest).signature
    return [c.decrypt(EncryptionAlgorithm.rsa_oaep_256, sealed).plaintext.decode(), bad, c.verify(SignatureAlgorithm.rs256, digest, signed).is_valid]`, [vault()])
  assert.deepStrictEqual(out.response, ['hello', 400, true])
})
