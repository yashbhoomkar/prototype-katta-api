// tests: the secret store part and `secrets_manager(name)` (L16b): read, versions, rotation, the request limit, faults,
// wiring and the starting file.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, secretsPart, getPythonRuntime } = require('./judge2LldKit')
const { managedChecks } = require('./judge2LldManagedKit')

before(async () => { await getPythonRuntime() })

const run = (body, text) => runWorld({ code: `from katta import secrets_manager\ns = secrets_manager("keys")\ndef handle():\n${body.map((l) => `    ${l}`).join('\n')}\n`, parts: [secretsPart('keys', text)] })
const FILE = 'secrets:\n  db: sample-one\nrate_limit_per_s: 5\n'

// Why: a rotation must leave the old value readable, or a server with the old one in memory breaks
test('read, rotate, previous version, and a missing name', async () => {
  const out = await run(['a = s.get_secret_value(SecretId="db")', 's.rotate_secret(SecretId="db")', 'b = s.get_secret_value(SecretId="db")',
    'old = s.get_secret_value(SecretId="db", VersionStage="AWSPREVIOUS")["SecretString"]', 'by_id = s.get_secret_value(SecretId="db", VersionId=a["VersionId"])["SecretString"]',
    'try:', '    s.get_secret_value(SecretId="nope")', 'except Exception as e:', '    code = e.response["Error"]["Code"]',
    'return [a["SecretString"], b["SecretString"] != a["SecretString"], old, by_id, code]'], FILE)
  assert.equal(out.trace.error, null, out.trace.error?.message)
  assert.deepEqual(out.trace.response, ['sample-one', true, 'sample-one', 'sample-one', 'ResourceNotFoundException'])
})

// Why: reading on every request is the mistake this part teaches, so the limit must bite
test('more reads in one second than the limit are throttled', async () => {
  const out = await run(['seen = 0', 'for _ in range(30):', '    s.get_secret_value(SecretId="db")', '    seen += 1', 'return seen'], FILE)
  assert.match(out.trace.error.message, /ThrottlingException/)
})

managedChecks({ kind: 'secrets', factory: 'secrets_manager', call: 's.get_secret_value(SecretId="db")', good: 'secrets:\n  db: sample-one\n', bad: 'rate_limit_per_s: 0\n', badWord: /rate_limit_per_s/ })
