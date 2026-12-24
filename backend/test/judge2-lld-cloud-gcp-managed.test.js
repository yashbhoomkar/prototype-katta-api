// tests: `katta.gcp` for the managed services: the official lists, and that each Google client leaves the same state at
// the same cost as katta's own client of the part, with the service's main error. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { coverage } = require('./judge2LldCloudKit')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const drawn = (part, component) => ({ ...part, component })

// Why one function: every service's list is checked the same way; `extra` says how to reach what is not a class made
// with no arguments
function listed(ids, parts, extra = '') {
  coverage(runtime, { cloud: 'gcp', library: 'katta.gcp', file: 'from katta.gcp import exceptions', parts, finished: ids, prelude: `
EXTRA = {}
def find(service, cls):
    if cls in EXTRA:
        return EXTRA[cls]
    return next((m.__dict__[cls] for m in names.values() if hasattr(m, "__dict__") and cls in m.__dict__), None)
def make(service, cls):
    found = find(service, cls)
    return found() if isinstance(found, type) else found
${extra}
ERROR = names["exceptions"].GoogleAPICallError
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

// The same handler written with katta's client and with Google's: same answer, same calls, same times
async function same(part, theirHead, ourHead) {
  const theirs = await run(theirHead, [part()])
  const ours = await run(ourHead, [part()])
  assert.deepStrictEqual(theirs.response, ours.response)
  assert.deepStrictEqual(cost(theirs.trace), cost(ours.trace))
}

const SECRETS = 'secrets:\n  db_password: sample-password\n  app_key: sample-key\n'
const vault = () => drawn(K.secretsPart('vault', SECRETS), 'gcp.secret-manager')

test('every listed Secret Manager operation exists or says where to set it', () => {
  listed(['gcp.secret-manager'], [vault()])
})

test('Secret Manager reads and adds versions as secrets_manager() does, at the same cost; a missing one is NotFound', async () => {
  await same(vault,
    `from katta.gcp import secretmanager\ndef handle():\n    c = secretmanager.SecretManagerServiceClient()\n    latest = c.secret_version_path("p", "db_password", "latest")\n    a = c.access_secret_version(name=latest).payload.data.decode()\n    c.add_secret_version(request={"parent": c.secret_path("p", "db_password"), "payload": {"data": b"two"}})\n    return [a, c.access_secret_version(request={"name": latest}).payload.data.decode()]`,
    `from katta import secrets_manager\ndef handle():\n    c = secrets_manager("vault")\n    a = c.get_secret_value(SecretId="db_password")["SecretString"]\n    c.put_secret_value(SecretId="db_password", SecretString="two")\n    return [a, c.get_secret_value(SecretId="db_password")["SecretString"]]`)
  const out = await run(`from katta.gcp import secretmanager, exceptions
def handle():
    c = secretmanager.SecretManagerServiceClient()
    base = "projects/p/secrets/app_key"
    made = c.add_secret_version(parent=base, payload=secretmanager.SecretPayload(data=b"next")).name
    first = c.access_secret_version(name=base + "/versions/1").payload.data.decode()
    listed = [v.name[-1] for v in c.list_secret_versions(parent=base)]
    names = [s.name.split("/")[-1] for s in c.list_secrets(parent="projects/p")]
    try:
        c.access_secret_version(name="projects/p/secrets/nope/versions/latest")
    except exceptions.NotFound as e:
        return [made[-1], first, listed, names, e.code]`, [vault()])
  assert.deepStrictEqual(out.response, ['2', 'sample-key', ['2', '1'], ['app_key', 'db_password'], 404])
})
