// tests: the merge against an in-memory MongoDB with made-up people; every command the run sends is recorded
const { test, before, beforeEach, after } = require('node:test')
const assert = require('node:assert')
const path = require('path')
const os = require('os')
const { spawnSync } = require('child_process')
const mongoose = require('mongoose')
const { MongoMemoryServer } = require('mongodb-memory-server')
const { run } = require('../services/accountMerge/run')
const { deleteAccount } = require('../services/accountDeletion')

const { ObjectId } = mongoose.Types
const { EJSON } = mongoose.mongo.BSON

const SOURCES = 'lab:app,site:v2,site:syscode'
const NAMES = ['app', 'v2', 'syscode']
// fixed, so two runs can be compared byte for byte
const NOW = new Date(Date.UTC(2026, 5, 1))
const day = (n) => new Date(Date.UTC(2026, 0, n))

let mongod
let client
// commands seen while a run is being recorded
let recording = null

before(async () => {
  mongod = await MongoMemoryServer.create()
  // WHY automatic indexing off: the same as the command line, so a dry run is really tested for writing nothing
  await mongoose.connect(mongod.getUri(), { dbName: 'target', monitorCommands: true, autoIndex: false, autoCreate: false })
  client = mongoose.connection.getClient()
  client.on('commandStarted', (e) => recording?.push({ name: e.commandName, db: e.databaseName }))
})
// WHY every database emptied: no test may lean on another's rows
beforeEach(async () => {
  await Promise.all(['target', ...NAMES].map((n) => client.db(n).dropDatabase()))
})
after(async () => {
  await mongoose.disconnect()
  await mongod.stop()
})

// WHY raw inserts: sources hold other apps' shapes, which our models would strip
const insert = (db, collection, ...rows) => client.db(db).collection(collection).insertMany(rows)
// WHY the raw driver for reading back: the assertions must see exactly what is stored
const target = (name) => client.db('target').collection(name)
// one real run with the fixed clock
const merge = (options = {}) => run({ sources: SOURCES, write: true, now: NOW, ...options })

// WHY keys sorted: the server orders the fields of an upserted row as it likes (it differs between two identical inserts), so only the content is compared
const sorted = (value) => (Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, sorted(value[k])])) : value)
// the whole target as text, in a stable order, so "identical" means identical
const dump = async () => {
  const names = (await client.db('target').listCollections().toArray()).map((c) => c.name).sort()
  const all = {}
  for (const name of names) all[name] = await target(name).find({}).sort({ _id: 1 }).toArray()
  return JSON.stringify(sorted(JSON.parse(EJSON.stringify(all, { relaxed: false }))))
}

// WHY real shapes: "empty" is decided by parsing them
const NODE = (id) => JSON.stringify({ v: 1, nodes: [{ id }], groups: [], edges: [] })
const FILES = JSON.stringify({ language: 'python', files: { 'a.py': 'x = 1' }, notes: {} })

// one reader with work in all three sources, plus the rows the merge must leave behind
const seedReader = async (sub = 'g-reader') => {
  const ids = { app: new ObjectId(), v2: new ObjectId(), syscode: new ObjectId() }
  const person = (db, login, extra) => insert(db, 'users', { _id: ids[db], googleSub: sub, email: `${db}@example.com`, name: db, picture: `${db}.png`, lastLoginAt: day(login), ...extra })
  await person('app', 5, { createdAt: day(1), terms: { at: day(5), version: 'a' }, firstName: 'Asha', lastName: 'Rao', country: 'IN', lastCountry: 'GB', role: 'admin', adsConsent: { ads: false, at: day(3), version: 'c' }, adsConsentLog: [{ ads: false, at: day(3), version: 'c' }] })
  await person('v2', 9, { createdAt: day(2), terms: { at: day(2), version: 'b' } })
  await person('syscode', 7, { createdAt: day(3), terms: { at: day(7), version: 'c' } })
  const u = { app: ids.app, v2: ids.v2, syscode: ids.syscode }

  const resultId = new ObjectId()
  const practiceId = new ObjectId()
  await insert('app', 'lab', { _id: new ObjectId(), userId: u.app, rev: 3, updatedAt: day(4), designs: [{ id: 'd1', updated: day(2).getTime(), problem: 'feed', name: 'mine' }, { id: 'd2', updated: 1 }], deleted: [{ id: 'd2', at: 2 }], progress: { steps: { 'tour:a': true }, stars: {}, goals: {} } })
  await insert('app', 'submissions', { _id: resultId, userId: u.app, slug: 'feed', at: day(3), verdict: 'accepted' })
  await insert('app', 'practice_submissions', { _id: practiceId, user_id: u.app, problem_id: 7, created_at: day(4), source: 'code' })
  await insert('app', 'sessions', { userId: u.app, tokenHash: 'x' })

  const progress = (db, status, at) => insert(db, 'progresses', { userId: u[db], kind: 'problem', slug: 'feed', status, at: day(at) })
  await progress('v2', 'solved', 6)
  await progress('syscode', 'attempted', 2)
  await insert('v2', 'marks', { userId: u.v2, slug: 'feed', at: day(2) })
  await insert('syscode', 'marks', { userId: u.syscode, slug: 'feed', at: day(4) }, { userId: u.syscode, slug: 'chat', at: day(5) })
  await insert('v2', 'notes', { _id: new ObjectId(), userId: u.v2, slug: 'feed', text: 'older', updatedAt: day(2) })
  await insert('syscode', 'notes', { _id: new ObjectId(), userId: u.syscode, slug: 'feed', text: 'newer', updatedAt: day(4) })

  const half = (field, value, version, at) => ({ [field]: value, version, updatedAt: value ? day(at) : null })
  await insert('v2', 'workspaces', { _id: new ObjectId(), userId: u.v2, problem: 'feed', answer: half('text', 'v2 answer', 4, 8), canvas: half('doc', NODE('v2'), 2, 2), files: half('doc', FILES, 1, 2), updatedAt: day(8) })
  await insert('syscode', 'workspaces', { _id: new ObjectId(), userId: u.syscode, problem: 'feed', answer: half('text', '', 9, 9), canvas: half('doc', NODE('sys'), 1, 6), files: half('doc', FILES, 3, 3), updatedAt: day(6) })

  const submission = (db, clientId, at) => ({ _id: new ObjectId(), userId: u[db], problem: 'feed', clientId, status: 'queued', pending: true, canvas: '{}', files: '{}', createdAt: day(at) })
  const subs = { v2: submission('v2', 'same-client-id', 1), syscode: submission('syscode', 'same-client-id', 2) }
  await insert('v2', 'submissions', subs.v2)
  await insert('syscode', 'submissions', subs.syscode)
  await insert('v2', 'hld_submissions', { _id: new ObjectId(), userId: u.v2, problem: 'feed', verdict: 'design_accepted', passed: true, createdAt: day(3) })
  const done = { _id: new ObjectId(), userId: u.syscode, problem: 'feed', status: 'done', createdAt: day(3) }
  await insert('syscode', 'lld_submissions', done, { _id: new ObjectId(), userId: u.syscode, problem: 'feed', status: 'queued', pending: true, createdAt: day(4) })
  await insert('v2', 'hld_passed', { userId: u.v2, problem: 'feed', drawingHash: 'h', testsVersion: 2, problemVersion: 1, passedAt: day(3) })
  await insert('syscode', 'hld_passed', { userId: u.syscode, problem: 'feed', drawingHash: 'h', testsVersion: 1, problemVersion: 1, passedAt: day(9) })
  await insert('v2', 'lld_passed', { userId: u.v2, problem: 'feed', testsVersion: 1, passedAt: day(3) })
  await insert('syscode', 'lld_passed', { userId: u.syscode, problem: 'feed', testsVersion: 1, passedAt: day(5) })
  await insert('v2', 'useractivities', { userId: u.v2, slot: day(3), submissions: 2, accepted: 1 })
  await insert('syscode', 'useractivities', { userId: u.syscode, slot: day(3), submissions: 3, accepted: 2, unjudged: 1, assisted: 1 })
  await insert('v2', 'problemstats', { slug: 'feed', submissions: 4, accepted: 1 })
  await insert('syscode', 'problemstats', { slug: 'feed', submissions: 6, accepted: 2 })
  return { ids, subs, done, resultId, practiceId }
}

// a reader in one source only, with one row of work
const seedOnly = async (db, sub) => {
  const _id = new ObjectId()
  await insert(db, 'users', { _id, googleSub: sub, email: `${sub}@example.com`, lastLoginAt: day(1) })
  if (db === 'app') await insert(db, 'submissions', { _id: new ObjectId(), userId: _id, slug: 'feed', at: day(1) })
  else await insert(db, 'notes', { _id: new ObjectId(), userId: _id, slug: 'feed', text: sub, updatedAt: day(1) })
  return _id
}

// WHY: ids are asserted separately, the rest field by field
const strip = (rows) => rows.map(({ _id, userId, ...rest }) => rest)

// Intent: every rule at once on one person, field by field
test('a reader with work in all three sources is merged field by field', async () => {
  const { ids, subs, done, resultId, practiceId } = await seedReader()
  const counts = await merge()
  const userId = ids.syscode
  assert.deepStrictEqual(await target('users').find({}).toArray(), [{
    _id: userId, googleSub: 'g-reader', email: 'v2@example.com', name: 'v2', picture: 'v2.png', createdAt: day(1), lastLoginAt: day(9), terms: { at: day(7), version: 'c' },
    firstName: 'Asha', lastName: 'Rao', country: 'IN', lastCountry: 'GB', adsConsent: { ads: false, at: day(3), version: 'c' }, adsConsentLog: [{ ads: false, at: day(3), version: 'c' }],
  }])
  const rows = async (name, sort = { _id: 1 }) => {
    const found = await target(name).find({}).sort(sort).toArray()
    assert.ok(found.every((r) => r.userId.equals(userId)), `${name} rows belong to the merged user`)
    return strip(found)
  }
  assert.deepStrictEqual(await rows('progresses'), [{ kind: 'problem', slug: 'feed', status: 'solved', at: day(6) }])
  assert.deepStrictEqual(await rows('marks', { slug: 1 }), [{ slug: 'chat', at: day(5) }, { slug: 'feed', at: day(2) }])
  assert.deepStrictEqual(await rows('notes'), [{ slug: 'feed', text: 'newer\n\nFrom v2, 2026-01-02:\nolder', updatedAt: day(4) }])
  assert.deepStrictEqual(await rows('workspaces'), [{
    problem: 'feed',
    answer: { text: 'v2 answer', version: 10, updatedAt: day(8) },
    canvas: { doc: NODE('sys'), version: 3, updatedAt: day(6) },
    files: { doc: FILES, version: 4, updatedAt: day(3) },
    updatedAt: day(8),
  }])
  const submissions = await target('submissions').find({}).sort({ createdAt: 1 }).toArray()
  assert.deepStrictEqual(submissions.map((s) => [String(s._id), s.clientId, s.originalClientId, 'pending' in s]), [
    [String(subs.v2._id), 'same-client-id~v2', 'same-client-id', false], [String(subs.syscode._id), 'same-client-id', undefined, false],
  ])
  assert.strictEqual((await rows('hld_submissions')).length, 1)
  assert.deepStrictEqual((await target('lld_submissions').find({}).toArray()).map((r) => String(r._id)), [String(done._id)])
  assert.deepStrictEqual(await rows('hld_passed'), [{ problem: 'feed', drawingHash: 'h', testsVersion: 2, problemVersion: 1, passedAt: day(3) }])
  assert.deepStrictEqual(await rows('lld_passed'), [{ problem: 'feed', testsVersion: 1, passedAt: day(5) }])
  assert.deepStrictEqual(await rows('useractivities'), [{ slot: day(3), submissions: 5, accepted: 3, unjudged: 1, assisted: 1 }])
  assert.deepStrictEqual(strip(await target('problemstats').find({}).toArray()), [{ slug: 'feed', submissions: 10, accepted: 3 }])

  const earlier = await target('earlier_work').find({}).sort({ kind: 1 }).toArray()
  assert.ok(earlier.every((r) => r.userId.equals(userId)))
  // no `files` row: both sources held the same files, which count once
  assert.deepStrictEqual(earlier.map((r) => [r.source, r.kind, r.problem, r.at]), [
    ['v2', 'canvas', 'feed', day(2)], ['app', 'design', 'feed', day(2)], ['app', 'practice', null, day(4)],
    ['app', 'progress', null, day(4)], ['app', 'result', 'feed', day(3)],
  ])
  const data = Object.fromEntries(earlier.map((r) => [r.kind, r.data]))
  assert.deepStrictEqual(data.canvas, { doc: NODE('v2'), version: 2, updatedAt: day(2) })
  assert.strictEqual(data.design.name, 'mine')
  assert.deepStrictEqual(data.progress.steps, { 'tour:a': true })
  assert.ok(data.result._id.equals(resultId) && data.practice._id.equals(practiceId))
  assert.strictEqual(await client.db('target').collection('sessions').countDocuments({}), 0)
  assert.deepStrictEqual([counts.people, counts.rolesNotCopied, counts.lldLeft], [1, 1, 1])
})

// Intent: a person in one source only is still whole, under the id they already had
test('readers only in the lab or only in syscode come over with their id', async () => {
  const lab = await seedOnly('app', 'g-lab')
  const sys = await seedOnly('syscode', 'g-sys')
  await merge()
  assert.deepStrictEqual((await target('users').find({}).sort({ googleSub: 1 }).toArray()).map((u) => String(u._id)), [String(lab), String(sys)])
  assert.deepStrictEqual((await target('earlier_work').find({}).toArray()).map((r) => r.kind), ['result'])
  assert.strictEqual((await target('notes').findOne({ userId: sys })).text, 'g-sys')
})

// Intent: running twice must change nothing
test('a second run leaves the target byte-identical and counts the same', async () => {
  await seedReader()
  const first = await merge()
  const after = await dump()
  const second = await merge()
  assert.strictEqual(await dump(), after)
  assert.deepStrictEqual({ ...second, alreadyDone: 0 }, first)
  assert.strictEqual(second.alreadyDone, 1)
})

// Intent: a run that dies before any single write, then runs again, must end exactly like one that never died
test('stopped before each write and run again, the target is the same', async () => {
  await seedReader('g-1')
  await seedOnly('syscode', 'g-2')
  const written = []
  await merge({ batchSize: 1, onWrite: (name) => written.push(name) })
  const whole = await dump()
  assert.ok(new Set(written).size >= 14, 'every collection is written at least once')
  for (let stop = 0; stop < written.length; stop += 1) {
    await client.db('target').dropDatabase()
    let n = 0
    await assert.rejects(() => merge({ batchSize: 1, onWrite: () => { if (n++ === stop) throw new Error('stopped') } }), /stopped/)
    await merge({ batchSize: 1 })
    assert.strictEqual(await dump(), whole, `stopped before write ${stop} (${written[stop]})`)
  }
})

// Intent: what the reader removed or changed after the merge must stay that way
test('after edits, a deleted note and a deleted account, a second run brings nothing back', async () => {
  const { ids } = await seedReader('g-1')
  const gone = await seedOnly('syscode', 'g-2')
  await merge()
  await target('notes').updateOne({ userId: ids.syscode }, { $set: { text: 'edited' } })
  await target('marks').deleteMany({ userId: ids.syscode })
  await deleteAccount(gone)
  const before = await dump()
  await merge()
  assert.strictEqual(await dump(), before)
  assert.strictEqual(await target('users').countDocuments({ _id: gone }), 0)
})

// Intent: someone who signed in on the target before the merge keeps their id and everything they have there
test('a target user keeps their id and rows, and gains the rest', async () => {
  await seedReader()
  const _id = new ObjectId()
  await target('users').insertOne({ _id, googleSub: 'g-reader', email: 'target@example.com' })
  await target('notes').insertOne({ userId: _id, slug: 'feed', text: 'written on the target', updatedAt: day(20) })
  // why: the switch may only go ahead when nobody made rows here first, so the count must show them
  assert.strictEqual((await merge()).signedInFirst, 1)
  assert.deepStrictEqual((await target('users').find({}).toArray()).map((u) => [String(u._id), u.email]), [[String(_id), 'target@example.com']])
  assert.strictEqual((await target('notes').findOne({ userId: _id })).text, 'written on the target')
  assert.strictEqual(await target('workspaces').countDocuments({ userId: _id }), 1)
})

// Intent: test accounts, people without a subject and orphan rows are counted and never copied
test('test users, subject-less users and orphans are counted, not copied', async () => {
  const test1 = new ObjectId()
  await insert('v2', 'users', { _id: test1, googleSub: 'test:katta', test: true }, { _id: new ObjectId() })
  await insert('v2', 'notes', { userId: test1, slug: 's', text: 't', updatedAt: day(1) }, { userId: new ObjectId(), slug: 's', text: 'orphan', updatedAt: day(1) })
  const counts = await merge()
  assert.deepStrictEqual([counts.people, counts.skipped, counts.orphans], [0, { test: 1, noSub: 1 }, { 'v2.notes': 1 }])
  assert.strictEqual(await target('users').countDocuments({}) + await target('notes').countDocuments({}), 0)
})

// Intent: a clash on another unique key is not "already there"; the run must stop before marking the person
test('a duplicate on a different key stops the run before the mark', async () => {
  const { ids, subs } = await seedReader()
  await target('submissions').createIndex({ userId: 1, clientId: 1 }, { unique: true })
  await target('submissions').insertOne({ _id: new ObjectId(), userId: ids.syscode, clientId: subs.syscode.clientId })
  await assert.rejects(() => merge(), (err) => err.code === 11000)
  assert.strictEqual(await target('merge_people').countDocuments({}), 0)
})

// Intent: the owner relies on --check to find what did not arrive
test('check reports a missing row and writes nothing', async () => {
  await seedReader()
  await merge()
  assert.deepStrictEqual((await merge({ check: true })).missing, {})
  await target('marks').deleteOne({ slug: 'chat' })
  await target('earlier_work').deleteOne({ kind: 'design' })
  const before = await dump()
  assert.deepStrictEqual((await merge({ check: true })).missing, { marks: 1, earlier_work: 1 })
  assert.strictEqual(await dump(), before)
})

// Intent: the default must be harmless, not even creating a collection or an index
test('a dry run writes nothing', async () => {
  await seedReader()
  recording = []
  const counts = await run({ sources: SOURCES })
  const commands = recording
  recording = null
  assert.strictEqual(counts.people, 1)
  assert.deepStrictEqual(await client.db('target').listCollections().toArray(), [])
  assert.deepStrictEqual(commands.filter((c) => !['find', 'aggregate', 'getMore', 'listCollections'].includes(c.name)), [])
})

// Intent: the sources are only ever read, and nothing anywhere is deleted or dropped
test('a real run sends only reads to the sources and never deletes', async () => {
  await seedReader()
  recording = []
  await merge()
  await merge({ check: true })
  const commands = recording
  recording = null
  const onSources = commands.filter((c) => NAMES.includes(c.db))
  assert.ok(onSources.length > 0)
  assert.deepStrictEqual(onSources.filter((c) => !['find', 'aggregate', 'getMore'].includes(c.name)), [])
  assert.deepStrictEqual(commands.filter((c) => /delete|drop|findAndModify|rename/i.test(c.name)), [])
})

// Intent: merged earlier work is personal data, so deleting the account must remove it
test('account deletion removes earlier_work', async () => {
  const { ids } = await seedReader()
  await merge()
  assert.ok(await target('earlier_work').countDocuments({ userId: ids.syscode }) > 0)
  await deleteAccount(ids.syscode)
  assert.strictEqual(await target('earlier_work').countDocuments({}), 0)
})

// Intent: a wrong setup must stop the command before it connects, without echoing the connection string
test('the command line refuses target = source', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'merge-accounts.js'), '--write'], {
    cwd: os.tmpdir(), encoding: 'utf8', timeout: 20000,
    env: { PATH: process.env.PATH, MONGODB_URI: 'mongodb://127.0.0.1:1/x', MERGE_SOURCES: 'lab:a,site:b', MERGE_TARGET: 'b' },
  })
  assert.strictEqual(result.status, 1)
  assert.match(result.stderr, /target must not be one of the sources/)
  assert.ok(!(result.stderr + result.stdout).includes('127.0.0.1'))
})

// Intent: the run must stay quick on the real user count, so queries may grow with batches, never with people
test('2,000 people cost a number of commands that grows with batches, not people', async () => {
  const people = Array.from({ length: 2000 }, (_, i) => ({ _id: new ObjectId(), googleSub: `g-${i}`, lastLoginAt: day(1) }))
  await insert('syscode', 'users', ...people)
  await insert('syscode', 'notes', ...people.map((p) => ({ userId: p._id, slug: 's', text: 't', updatedAt: day(1) })))
  const count = async (batchSize) => {
    await client.db('target').dropDatabase()
    recording = []
    await merge({ batchSize })
    const n = recording.length
    recording = null
    assert.strictEqual(await target('notes').countDocuments({}), 2000)
    return n
  }
  const ten = await count(200)
  const two = await count(1000)
  // 8 more batches, each a fixed set of reads and writes
  const perBatch = (ten - two) / 8
  assert.ok(perBatch <= 40, `commands per batch: ${perBatch}`)
  assert.ok(ten < 500, `commands in all: ${ten}`)
})
