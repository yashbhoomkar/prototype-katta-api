// tests: AUTH_DISABLED=renovate, the per-deployment switch that runs signed-in-only routes as one fixed test user
// the point of the first two tests is the other side of the switch: without the exact value, Google sign-in is still required
const { test, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { useDatabase, serveApp, signIn, ORIGIN } = require('./helpers')
const { resolveAuthDisabled } = require('../config')
const { ensureTestUser } = require('../services/testUser')
const { createHldSubmit } = require('../judge2/hld/submit')
const { createNodeStore } = require('../judge2/hld/load/nodeStore')
const { parseYaml } = require('../judge2/hld/load')
const HldSubmission = require('../judge2/hld/submit/model')
const { HldPassed } = require('../gates/hldPassed')
const User = require('../models/User')
const Session = require('../models/Session')

const servers = useDatabase()
beforeEach(async () => { await Promise.all([HldSubmission.deleteMany({}), HldPassed.deleteMany({})]) })

const SLUG = 'url-shortener'
const DESIGN_FILE = path.join(__dirname, '..', '..', 'content', 'problems2', SLUG, 'hld', 'designs', 'correct', 'cdn-sql-cache.yaml')
const design = () => {
  const doc = parseYaml(fs.readFileSync(DESIGN_FILE, 'utf8'), 'cdn-sql-cache')
  return { parts: doc.parts, arrows: doc.arrows }
}

// builds the app the way server.js does: the environment goes through the real switch, and the test user exists only when it says on
const serveFor = async (env, options = {}) => {
  const testUser = resolveAuthDisabled(env) ? await ensureTestUser() : null
  const hldSubmit = createHldSubmit({ store: createNodeStore(), now: Date.now })
  return serveApp(servers, { hldSubmit, testUser, ...options })
}
const submit = (url, cookie) => fetch(`${url}/v1/me/problems/${SLUG}/hld/submissions`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...(cookie && { Cookie: cookie }) },
  body: JSON.stringify({ design: design() }),
})

test('the switch accepts only the exact value renovate', () => {
  assert.equal(resolveAuthDisabled({ AUTH_DISABLED: 'renovate' }), true)
  for (const v of [undefined, '', '1', 'true', 'yes', 'Renovate', 'RENOVATE', ' renovate', 'renovate ', 'prototype', 'production', 'renovat']) {
    assert.equal(resolveAuthDisabled({ AUTH_DISABLED: v }), false, String(v))
  }
})

// Intent: production (and the prototype) never set the flag, so every signed-in-only route must still need a Google session
test('flag unset: Submit for HLD, /auth/me and /me are still 401 without a Google session, and no test user exists', async () => {
  const url = await serveFor({})
  assert.equal((await submit(url, null)).status, 401)
  assert.equal((await fetch(`${url}/v1/auth/me`)).status, 401)
  assert.equal((await fetch(`${url}/v1/me/progress`)).status, 401)
  assert.equal(await HldSubmission.countDocuments(), 0)
  assert.equal(await User.countDocuments({ test: true }), 0)
  // a real Google sign-in still works as before
  const cookie = await signIn(url, 'good-a')
  assert.equal((await submit(url, cookie)).status, 200)
})

test('flag set to any other value: still 401', async () => {
  for (const v of ['true', '1', 'Renovate', 'prototype', 'renovate ']) {
    const url = await serveFor({ AUTH_DISABLED: v })
    assert.equal((await submit(url, null)).status, 401, v)
    assert.equal((await fetch(`${url}/v1/auth/me`)).status, 401, v)
  }
  assert.equal(await User.countDocuments({ test: true }), 0)
})

test('flag = renovate: /auth/me reports the test user, and Submit for HLD works as it, stored with its id', async () => {
  const url = await serveFor({ AUTH_DISABLED: 'renovate' })
  const me = await fetch(`${url}/v1/auth/me`)
  assert.equal(me.status, 200)
  const { user } = await me.json()
  assert.equal(user.name, 'katta-test')

  // no cookie, no Google: the Submit is judged and stored
  const res = await submit(url, null)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.result.verdict, 'design_accepted')
  const rows = await HldSubmission.find().lean()
  assert.equal(rows.length, 1)
  assert.equal(String(rows[0].userId), user.id)

  // the one test row is marked test, created once (a second request and a second startup add no user, and no session is made)
  assert.equal((await submit(url, null)).status, 200)
  await ensureTestUser()
  const users = await User.find({}).lean()
  assert.equal(users.length, 1)
  assert.equal(users[0].test, true)
  assert.equal(String(users[0]._id), user.id)
  assert.equal(await Session.countDocuments(), 0)
})

test('flag = renovate: a real Google session still wins, and the shared test account cannot be deleted', async () => {
  const url = await serveFor({ AUTH_DISABLED: 'renovate' })
  const cookie = await signIn(url, 'good-a')
  const me = await (await fetch(`${url}/v1/auth/me`, { headers: { Cookie: cookie } })).json()
  assert.equal(me.user.name, 'good-a')
  // a real reader's own account is deleted as ever; the test account is refused and stays
  const del = (c) => fetch(`${url}/v1/me`, { method: 'DELETE', headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...(c && { Cookie: c }) }, body: JSON.stringify({ confirm: 'delete my account' }) })
  assert.equal((await del(null)).status, 403)
  assert.equal(await User.countDocuments({ test: true }), 1)
  assert.equal((await del(cookie)).status, 204)
  assert.equal((await fetch(`${url}/v1/auth/me`)).status, 200)
})
