// tests: the identity part and `identity(name)` (L16b): sign up and in, check, expiry on the simulated clock, refresh,
// revoke, faults, wiring and the starting file. Why one test per risk: these are what a sign-in design is chosen for.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, identityPart, getPythonRuntime } = require('./judge2LldKit')
const { managedChecks } = require('./judge2LldManagedKit')

before(async () => { await getPythonRuntime() })

const RUN = { module: 'app', function: 'handle' }
const code = (body) => `from katta import identity\npool = identity("users")\ndef handle():\n${body.map((l) => `    ${l}`).join('\n')}\n`
const PASSWORD = 'sample-password'
const signIn = `pool.initiate_auth(AuthFlow="USER_PASSWORD_AUTH", AuthParameters={"USERNAME": "asha", "PASSWORD": "${PASSWORD}"})["AuthenticationResult"]`
const refused = (call) => ['try:', `    ${call}`, '    seen.append("ok")', 'except Exception as e:', '    seen.append(e.response["Error"]["Code"])']

test('sign up, sign in, check, refresh, revoke, and expiry on the clock', async () => {
  const out = await runWorld({ code: `${code([`pool.sign_up(Username="asha", Password="${PASSWORD}", UserAttributes=[{"Name": "email", "Value": "a@example.com"}])`,
    'seen = []', ...refused(`pool.sign_up(Username="asha", Password="${PASSWORD}")`), ...refused('pool.sign_up(Username="b", Password="short")'),
    'import time', `t = ${signIn}`, 'seen.append(pool.get_user(AccessToken=t["AccessToken"])["Username"])', 'for _ in range(6):', '    time.sleep(60)',
    ...refused('pool.get_user(AccessToken=t["AccessToken"])'),
    'new = pool.initiate_auth(AuthFlow="REFRESH_TOKEN_AUTH", AuthParameters={"REFRESH_TOKEN": t["RefreshToken"]})["AuthenticationResult"]',
    ...refused('pool.get_user(AccessToken=new["AccessToken"])'), 'pool.revoke_token(Token=t["RefreshToken"])', ...refused('pool.get_user(AccessToken=new["AccessToken"])'),
    ...refused('pool.initiate_auth(AuthFlow="REFRESH_TOKEN_AUTH", AuthParameters={"REFRESH_TOKEN": t["RefreshToken"]})'), 'return seen'])}`,
  parts: [identityPart('users', 'access_token_seconds: 300\n')] })
  assert.equal(out.result.ok, true, JSON.stringify(out.result.violations))
  assert.equal(out.trace.error, null, out.trace.error?.message)
  assert.deepEqual(out.trace.response, ['UsernameExistsException', 'InvalidPasswordException', 'asha', 'NotAuthorizedException', 'ok', 'NotAuthorizedException', 'NotAuthorizedException'])
})

managedChecks({ kind: 'identity', factory: 'identity', call: 'pool.sign_up(Username="a", Password="sample-password")', bad: 'refresh_token_days: 0\n', badWord: /refresh_token_days/ })

// Why: two pools of the reader's own making hold different users, so the engine must see them as one set of shards
test('two user pools with the same file are twins', () => {
  const { engineDesign } = require('../judge2/lld/engine/design')
  const spec = (name) => ({ name, kind: 'identity', sizes: {}, arrows: [] })
  assert.deepEqual(engineDesign([spec('a'), spec('b')]).twins, [['a', 'b']])
})
