'use strict'
// Why this file exists: the routes are where the problems must stay secret before the start and where the public ranking must hold names and
// results only. The clock is moved by the test; contests are made up here, so no file in content/ is read.
const { test, before, beforeEach, mock } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const mongoose = require('mongoose')
const { ORIGIN, problemStore, useDatabase, serveApp, signIn } = require('./helpers')
const { createContests } = require('../contest')
const { contestPool, judgedIn } = require('../contest/files')
const { createRanking } = require('../contest/ranking')
const repo = require('../contest/repo')
const { ContestDraw, ContestEntry, ContestSubmit } = require('../contest/model')
const { HOLD_MS, RANKING_CACHE_MS } = require('../contest/limits')
const { resolveContests } = require('../config')
const { deleteAccount } = require('../services/accountDeletion')
const User = require('../models/User')

const servers = useDatabase()
before(() => Promise.all([ContestDraw.init(), ContestEntry.init(), ContestSubmit.init()]))

const START = Date.parse('2027-01-01T10:00:00Z')
const END = START + 2 * 60 * 60 * 1000
const AFTER = END + HOLD_MS
let t = START
beforeEach(async () => {
  t = START - 60000
  mock.restoreAll()
  await Promise.all([ContestDraw.deleteMany({}), ContestEntry.deleteMany({}), ContestSubmit.deleteMany({})])
})

const pool = contestPool(problemStore, judgedIn(path.join(__dirname, '..', '..', 'content', 'problems2')))
const round = { id: 'round-one', title: 'Round one', start: START, end: END, pick: [{ difficulty: pool[0].difficulty, hld: 100, lld: 200 }, { difficulty: pool[0].difficulty, hld: 300, lld: 400 }] }
const contests = { list: [round], byId: { [round.id]: round } }
const serve = () => serveApp(servers, { contests: createContests({ contests, pool, now: () => t }) })

const get = async (url, route = '', cookie) => {
  const res = await fetch(`${url}/v1/contests${route}`, { headers: { ...(cookie && { Cookie: cookie }) } })
  return { status: res.status, headers: res.headers, body: await res.json() }
}
const post = async (url, route, { cookie, name, origin = ORIGIN } = {}) => {
  const res = await fetch(`${url}/v1/contests/round-one/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, ...(cookie && { Cookie: cookie }) },
    body: JSON.stringify({ name }),
  })
  return { status: res.status, headers: res.headers, body: await res.json() }
}
const userOf = async (credential) => (await User.findOne({ googleSub: `g-${credential}` }))._id
const newId = () => new mongoose.Types.ObjectId()

// a live entry written straight to the database, for readers who never make a request
const addEntry = (name, userId = newId(), fields) => repo.insertEntry({
  contest: round.id, userId, name, nameKey: name.toLowerCase().replace(/ /g, ''), kind: 'live', startedAt: new Date(START), endsAt: new Date(END), joinedAt: new Date(START), ...fields,
})
// one Submit of the drawn problem number i
const addSubmit = async (entry, i, half, state, at) => {
  const draw = await repo.findDraw(round.id)
  return repo.insertSubmit({ entry: entry._id, contest: round.id, userId: entry.userId, kind: entry.kind, problem: draw.problems[i].slug, half, receivedAt: new Date(at), state, submissionId: newId() })
}
const entryOf = async (credential, kind = 'live') => {
  const userId = await userOf(credential)
  // the repo's read leaves userId out, and addSubmit needs it
  return { ...(await repo.findEntries(round.id, userId)).find((e) => e.kind === kind), userId }
}

// Intent: hidden until the owner's go: only the exact flag builds contests, and an app without them has no such route
test('flag and no routes without it', async () => {
  assert.equal(resolveContests({ CONTESTS: '1' }), true)
  for (const value of [undefined, '', '0', 'true', ' 1']) assert.equal(resolveContests({ CONTESTS: value }), false)
  const url = await serveApp(servers)
  for (const route of ['', '/round-one', '/round-one/ranking']) assert.equal((await fetch(`${url}/v1/contests${route}`)).status, 404)
  for (const route of ['join', 'virtual']) assert.equal((await post(url, route, { name: 'Ada' })).status, 404)
})

// Intent: the list and the states follow the server's clock at the first and last instant, and every answer says the time and is not cached
test('list and states', async () => {
  const url = await serve()
  for (const [at, state] of [[START - 1, 'before'], [START, 'running'], [END - 1, 'running'], [END, 'ended']]) {
    t = at
    const res = await get(url)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.deepEqual(res.body, {
      now: new Date(at).toISOString(),
      contests: [{ id: 'round-one', title: 'Round one', start: new Date(START).toISOString(), end: new Date(END).toISOString(), state, count: 2, difficulties: round.pick.map((p) => p.difficulty) }],
    })
  }
  const missing = await get(url, '/constructor')
  assert.equal(missing.status, 404)
  assert.ok(missing.body.now)
})

// Intent: no contest route names a problem before the start, in body or headers, and nothing is drawn
test('nothing about the problems before the start', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  t = START - 1
  const answers = [
    await get(url), await get(url, '', cookie), await get(url, '/round-one'), await get(url, '/round-one/ranking'),
    await get(url, '/round-one/ranking?page=2', cookie), await post(url, 'join', { cookie, name: 'Ada' }), await post(url, 'join', { cookie, name: 'Ada' }),
    await post(url, 'join', { cookie, name: '!' }), await post(url, 'virtual', { cookie, name: 'Ada' }), await post(url, 'join', { name: 'Ada' }),
    await get(url, '/round-one', cookie),
  ]
  for (const { body, headers } of answers) {
    const text = JSON.stringify([body, [...headers]])
    for (const { slug, title } of pool) assert.ok(!text.includes(slug) && !text.includes(title), 'a problem leaked')
    assert.ok(!('problems' in body))
  }
  assert.deepEqual(answers[3].body, { now: new Date(t).toISOString(), provisional: true, total: 0, page: 1, pages: 0, rows: [], own: null })
  assert.equal(await ContestDraw.countDocuments(), 0)
})

// Intent: the first read after the start draws once; another server (or a restart) shows the same set, with the reader's own halves
test('draw at the first read, then the same', async () => {
  const [a, b] = [await serve(), await serve()]
  t = START
  const first = (await get(a, '/round-one')).body
  assert.equal(first.problems.length, 2)
  assert.equal(first.signedIn, false)
  assert.equal(first.penaltySeconds, 300)
  assert.deepEqual(first.problems[0].own, { live: null, virtual: null })
  assert.ok(first.problems.every((p) => p.title && p.title !== p.slug))
  assert.deepEqual((await get(b, '/round-one')).body.problems, first.problems)
  assert.equal(await ContestDraw.countDocuments(), 1)
})

// Intent: joining takes the same guards as other writes, names are checked and unique, and joining again changes nothing
test('join', async () => {
  const url = await serve()
  const [one, two] = [await signIn(url, 'good-1'), await signIn(url, 'good-2')]
  assert.equal((await post(url, 'join', { name: 'Ada' })).status, 401)
  const forged = await post(url, 'join', { cookie: one, name: 'Ada', origin: 'https://evil.example' })
  assert.deepEqual([forged.status, forged.body.error, !!forged.body.now], [403, 'bad_origin', true])
  for (const name of ['ab', 'x'.repeat(21), 'a@b.c', undefined]) assert.equal((await post(url, 'join', { cookie: one, name })).body.error, 'bad_name')
  const joined = await post(url, 'join', { cookie: one, name: ' Ada  L ' })
  assert.deepEqual([joined.status, joined.body.entry, joined.headers.get('cache-control')], [201, { name: 'Ada L' }, 'no-store'])
  const again = await post(url, 'join', { cookie: one, name: 'Other' })
  assert.deepEqual([again.status, again.body.entry.name], [200, 'Ada L'])
  const taken = await post(url, 'join', { cookie: two, name: 'aDaL' })
  assert.deepEqual([taken.status, taken.body.error], [409, 'name_taken'])
  t = END
  assert.equal((await post(url, 'join', { cookie: two, name: 'Bob' })).body.error, 'contest_over')
  assert.equal(await ContestEntry.countDocuments(), 1)
})

// Intent: presses that arrive together give one entry per reader and one holder per name
test('join races', async () => {
  const url = await serve()
  const [one, two, three] = [await signIn(url, 'good-1'), await signIn(url, 'good-2'), await signIn(url, 'good-3')]
  const twice = await Promise.all([post(url, 'join', { cookie: one, name: 'Ada' }), post(url, 'join', { cookie: one, name: 'Ada' })])
  assert.deepEqual(twice.map((r) => r.status).sort(), [200, 201])
  const same = await Promise.all([post(url, 'join', { cookie: two, name: 'Bob' }), post(url, 'join', { cookie: three, name: 'bob' })])
  assert.deepEqual(same.map((r) => r.status).sort(), [201, 409])
  assert.equal(await ContestEntry.countDocuments(), 2)
})

// Intent: a late joiner's time is counted from the contest's start, and the own state shows per half
test('late joiner and own state', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  t = START + 3600000
  await post(url, 'join', { cookie, name: 'Late' })
  await get(url, '/round-one')
  const entry = await entryOf('good')
  await addSubmit(entry, 0, 'hld', 'wrong', t + 1000)
  await addSubmit(entry, 0, 'hld', 'right', t + 2000)
  await addSubmit(entry, 0, 'lld', 'pending', t + 3000)
  const res = (await get(url, '/round-one', cookie)).body
  assert.deepEqual(res.entry, { name: 'Late', points: 100, seconds: 3602 + 300 })
  assert.deepEqual(res.problems[0].own.live, { hld: { state: 'solved', wrong: 1, solvedAt: 3602 }, lld: { state: 'pending', wrong: 0, solvedAt: null } })
  assert.equal(res.problems[1].own.live.hld.state, 'open')
  assert.equal((await get(url, '/round-one/ranking', cookie)).body.own.seconds, 3902)
})

// Intent: a virtual run starts only after the end, has its own clock, replaces the old one, and gets a place without entering the ranking
test('virtual run', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  t = END - 1
  assert.equal((await post(url, 'virtual', { cookie, name: 'Ada' })).body.error, 'contest_not_over')
  await get(url, '/round-one')
  t = END + 1000
  assert.equal((await post(url, 'virtual', { cookie, name: '?' })).status, 400)
  const top = await addEntry('Top')
  await addSubmit(top, 0, 'hld', 'right', START + 10000)
  await addSubmit(top, 1, 'hld', 'right', START + 20000)
  const made = await post(url, 'virtual', { cookie, name: 'Top' })
  assert.equal(made.status, 201)
  assert.deepEqual(made.body.virtual, { name: 'Top', startedAt: new Date(t).toISOString(), endsAt: new Date(t + END - START).toISOString(), state: 'running' })
  const first = await entryOf('good', 'virtual')
  await addSubmit(first, 0, 'hld', 'right', t + 5000)
  const res = (await get(url, '/round-one', cookie)).body
  assert.deepEqual([res.virtual.points, res.virtual.seconds, res.virtual.place, res.entry], [100, 5, 2, null])
  assert.equal(res.problems[0].own.virtual.hld.state, 'solved')
  assert.equal((await get(url, '/round-one/ranking', cookie)).body.total, 1)

  await post(url, 'virtual', { cookie, name: 'Again' })
  assert.equal(await ContestSubmit.countDocuments({ entry: first._id }), 0)
  assert.equal(await ContestEntry.countDocuments({ kind: 'virtual' }), 1)
  t += END - START
  assert.equal((await get(url, '/round-one', cookie)).body.virtual.state, 'ended')
})

// Intent: two starts at once leave exactly one run
test('virtual race', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  t = END
  const both = await Promise.all([post(url, 'virtual', { cookie, name: 'Ada' }), post(url, 'virtual', { cookie, name: 'Ada' })])
  assert.ok(both.every((r) => r.status === 200 || r.status === 201))
  assert.equal(await ContestEntry.countDocuments({ kind: 'virtual' }), 1)
})

// Intent: ties share a rank, pages hold 50, the reader's row comes with every page, and no id of anybody leaves the server
test('ranking: ties, pages, own row, no ids', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  t = START
  await get(url, '/round-one')
  await post(url, 'join', { cookie, name: 'Mine' })
  const others = await Promise.all([...Array(51)].map((_, i) => addEntry(`Reader ${i}`)))
  // two with the best time share rank 1, the rest follow one by one
  for (const [i, entry] of others.entries()) await addSubmit(entry, 0, 'hld', 'right', START + Math.max(1, i) * 1000)
  t = AFTER
  const one = (await get(url, '/round-one/ranking', cookie)).body
  assert.deepEqual([one.total, one.pages, one.page, one.rows.length, one.provisional], [52, 2, 1, 50, false])
  assert.deepEqual(one.rows.slice(0, 3).map((r) => r.rank), [1, 1, 3])
  assert.deepEqual(Object.keys(one.rows[0]), ['rank', 'name', 'points', 'seconds', 'halves'])
  assert.deepEqual([one.own.name, one.own.rank, one.own.seconds, one.own.page], ['Mine', null, null, 2])
  const two = (await get(url, '/round-one/ranking?page=2')).body
  assert.deepEqual([two.rows.length, two.rows[1].name, two.own], [2, 'Mine', null])
  assert.deepEqual((await get(url, '/round-one/ranking?page=9')).body.rows, [])
  for (const page of ['0', '-1', '1.5', 'x', '', '1&page=2']) assert.equal((await get(url, `/round-one/ranking?page=${page}`)).status, 400)
  const ids = [...others.flatMap((e) => [String(e._id), String(e.userId)]), String(await userOf('good'))]
  const text = JSON.stringify([one, two])
  assert.ok(ids.every((id) => !text.includes(id)))
})

// Intent: a start whose rival's run was removed by a third start makes its own run instead of failing
test('virtual start after the winner is gone', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  t = END
  const insert = repo.insertEntry
  const taken = mock.method(repo, 'insertEntry', (fields) => (taken.mock.callCount() ? insert(fields) : Promise.reject(Object.assign(new Error('taken'), { code: 11000 }))))
  assert.equal((await post(url, 'virtual', { cookie, name: 'Ada' })).status, 201)
  assert.equal(await ContestEntry.countDocuments({ kind: 'virtual' }), 1)
})

// Intent: joins, which crowd at the start, show at once in the ranking without a new read of it
test('a join is added to the cached ranking', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  t = START
  await get(url, '/round-one')
  const reads = mock.method(repo, 'liveEntries')
  await get(url, '/round-one/ranking')
  await post(url, 'join', { cookie, name: 'Mine' })
  const { body } = await get(url, '/round-one/ranking', cookie)
  assert.deepEqual([body.total, body.rows[0].name, body.own.name, body.own.rank, body.own.points], [1, 'Mine', 'Mine', null, 0])
  t += RANKING_CACHE_MS
  assert.deepEqual((await get(url, '/round-one/ranking', cookie)).body.rows, body.rows)
  assert.equal(reads.mock.callCount(), 2)
})

// Intent: the ranking costs one read for any number of requests, is refreshed after its time, and once final is kept
test('ranking cache and single flight', async () => {
  const url = await serve()
  t = START
  await get(url, '/round-one')
  const reads = mock.method(repo, 'liveEntries')
  const ask = () => get(url, '/round-one/ranking')
  await Promise.all([...Array(10)].map(ask))
  assert.equal(reads.mock.callCount(), 1)
  t += RANKING_CACHE_MS - 1
  await ask()
  assert.equal(reads.mock.callCount(), 1)
  t += 1
  assert.equal((await ask()).body.provisional, true)
  assert.equal(reads.mock.callCount(), 2)
  const slow = await addEntry('Slow')
  await addSubmit(slow, 0, 'hld', 'pending', END - 1)
  t = AFTER
  assert.equal((await ask()).body.provisional, true)
  await ContestSubmit.updateMany({}, { $set: { state: 'right' } })
  t += RANKING_CACHE_MS
  assert.equal((await ask()).body.provisional, false)
  t += 24 * 60 * 60 * 1000
  await ask()
  assert.equal(reads.mock.callCount(), 4)
})

// Intent: a deleted account leaves the entries, the Submits and even a final ranking already in memory
test('account deletion clears a final ranking', async () => {
  const url = await serve()
  const cookie = await signIn(url)
  t = START
  await get(url, '/round-one')
  await post(url, 'join', { cookie, name: 'Gone' })
  await addSubmit(await entryOf('good'), 0, 'hld', 'right', START + 1000)
  t = AFTER
  assert.equal((await get(url, '/round-one/ranking')).body.total, 1)
  const userId = await userOf('good')
  await deleteAccount(userId)
  assert.equal(await ContestEntry.countDocuments() + await ContestSubmit.countDocuments(), 0)
  assert.deepEqual((await get(url, '/round-one/ranking')).body.rows, [])
})

// Intent: when one delete fails, the cache is cleared only after the other is done, and the failure is still told
test('a half failed deletion clears the cache last', async () => {
  const order = []
  mock.method(ContestSubmit, 'deleteMany', async () => { throw new Error('down') })
  mock.method(ContestEntry, 'deleteMany', async () => {
    await new Promise(setImmediate)
    order.push('entries')
  })
  repo.onDeleted(() => order.push('cleared'))
  await assert.rejects(repo.deleteForUsers(['x']), /down/)
  assert.deepEqual(order, ['entries', 'cleared'])
})

// Intent: a ranking that was being worked out while an account was deleted is not kept
test('a computation from before a deletion is not stored', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let deleted
  const ranking = createRanking({ now: () => AFTER, onDeleted: (fn) => { deleted = fn } })
  const reads = mock.method(repo, 'liveEntries', async () => {
    await gate
    return []
  })
  const old = ranking.get(round, [])
  deleted()
  release()
  await old
  await ranking.get(round, [])
  await ranking.get(round, [])
  assert.equal(reads.mock.callCount(), 2)
})

// a second contest a day later, so "mine" has more than one to list; `shown` lets a test take a contest's file away
const later = { ...round, id: 'round-two', title: 'Round two', start: START + 86400000, end: END + 86400000 }
const serveTwo = (shown = [round, later]) => serveApp(servers, { contests: createContests({ contests: { list: shown, byId: Object.fromEntries(shown.map((c) => [c.id, c])) }, pool, now: () => t }) })
// one Submit in any contest, for a problem of its stored draw
const addSubmitOf = async (entry, i, half, state, at) => {
  const draw = await repo.findDraw(entry.contest)
  return repo.insertSubmit({ entry: entry._id, contest: entry.contest, userId: entry.userId, kind: entry.kind, problem: draw.problems[i].slug, half, receivedAt: new Date(at), state, submissionId: newId() })
}

// Intent: a signed-out reader gets an ordinary, uncached answer with nothing in it
test('mine: signed out', async () => {
  const url = await serveTwo()
  const res = await get(url, '/mine')
  assert.deepEqual([res.status, res.headers.get('cache-control')], [200, 'no-store'])
  assert.deepEqual(res.body, { now: new Date(t).toISOString(), signedIn: false, runs: [] })
})

// Intent: before the start a joined run shows zeros, and neither a draw is made or read nor a problem counted
test('mine: before the start', async () => {
  const url = await serveTwo()
  const cookie = await signIn(url)
  await post(url, 'join', { cookie, name: 'Ada' })
  const reads = mock.method(repo, 'findDraws')
  const submits = mock.method(repo, 'submitsOfEntries')
  const { body } = await get(url, '/mine', cookie)
  assert.deepEqual(body.runs, [{ id: 'round-one', kind: 'live', points: 0, seconds: null, solved: 0, halves: null }])
  assert.deepEqual([reads.mock.callCount(), submits.mock.callCount(), await ContestDraw.countDocuments()], [0, 0, 0])
})

// Intent: after the start a missing draw is left missing: the list only reads
test('mine: never draws', async () => {
  const url = await serveTwo()
  const cookie = await signIn(url)
  await post(url, 'join', { cookie, name: 'Ada' })
  t = END
  assert.deepEqual((await get(url, '/mine', cookie)).body.runs, [{ id: 'round-one', kind: 'live', points: 0, seconds: null, solved: 0, halves: null }])
  assert.equal(await ContestDraw.countDocuments(), 0)
})

// Intent: live and virtual runs of two contests are scored from their own starts with three queries in all, and no id or name is sent
test('mine: live and virtual scores, bounded queries', async () => {
  const setup = await serveTwo()
  const cookie = await signIn(setup)
  const userId = await userOf('good')
  t = later.start
  await get(setup, '/round-one')
  await get(setup, '/round-two')
  const one = await addEntry('Secretname', userId)
  const virtual = await addEntry('Secretname', userId, { kind: 'virtual', startedAt: new Date(END + 1000), endsAt: new Date(2 * END - START + 1000) })
  const two = await addEntry('Secretname', userId, { contest: later.id, startedAt: new Date(later.start), endsAt: new Date(later.end) })
  await addSubmitOf(one, 0, 'hld', 'right', START + 10000)
  await addSubmitOf(one, 0, 'lld', 'right', START + 20000)
  await addSubmitOf(virtual, 1, 'hld', 'right', END + 6000)
  await addSubmitOf(two, 0, 'hld', 'wrong', later.start + 1000)
  await addSubmitOf(two, 0, 'hld', 'right', later.start + 2000)
  // somebody else's run must not show
  await addSubmitOf(await addEntry('Other'), 0, 'hld', 'right', START + 1000)
  t = later.start + 5000
  // a second server, so no draw is in memory yet
  const url = await serveTwo()
  const queries = []
  mongoose.set('debug', (collection, method) => { if (collection.startsWith('contest_')) queries.push(`${collection}.${method}`) })
  const { body } = await get(url, '/mine', cookie).finally(() => mongoose.set('debug', false))
  assert.deepEqual(queries.sort(), ['contest_draws.find', 'contest_entries.find', 'contest_submits.find'])
  assert.deepEqual(body.runs, [
    { id: 'round-one', kind: 'live', points: 300, seconds: 20, solved: 2, halves: 4 },
    { id: 'round-one', kind: 'virtual', points: 300, seconds: 5, solved: 1, halves: 4 },
    { id: 'round-two', kind: 'live', points: 100, seconds: 302, solved: 1, halves: 4 },
  ])
  const text = JSON.stringify(body)
  for (const secret of ['Secretname', String(userId), String(one._id), String(virtual._id), String(two._id)]) assert.ok(!text.includes(secret))
  // a contest whose file has been removed is not listed
  assert.deepEqual((await get(await serveTwo([later]), '/mine', cookie)).body.runs.map((r) => r.id), ['round-two'])
})

// Intent: the cookie of a deleted account shows nothing of the old runs
test('mine: deleted account', async () => {
  const url = await serveTwo()
  const cookie = await signIn(url)
  await post(url, 'join', { cookie, name: 'Gone' })
  await deleteAccount(await userOf('good'))
  const { body } = await get(url, '/mine', cookie)
  assert.deepEqual([body.signedIn, body.runs], [false, []])
})
