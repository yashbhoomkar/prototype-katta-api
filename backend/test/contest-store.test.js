'use strict'
// Why this file exists: the races (two joins, two answers for one Submit) are settled by the database, and a deleted account must leave no contest rows.
const { test, before, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const mongoose = require('mongoose')
const { useDatabase } = require('./helpers')
const repo = require('../contest/repo')
const { ContestEntry, ContestSubmit } = require('../contest/model')
const User = require('../models/User')
const { deleteAccount } = require('../services/accountDeletion')

useDatabase()
before(() => Promise.all([ContestEntry.init(), ContestSubmit.init()]))
beforeEach(() => Promise.all([ContestEntry.deleteMany({}), ContestSubmit.deleteMany({})]))

const id = () => new mongoose.Types.ObjectId()
const entry = (userId, fields) => ({ contest: 'c1', userId, name: 'Ada', nameKey: 'ada', kind: 'live', startedAt: new Date(0), endsAt: new Date(1), joinedAt: new Date(0), ...fields })
const submit = (e, fields) => ({ entry: e._id, contest: 'c1', userId: e.userId, kind: e.kind, problem: 'p', half: 'hld', receivedAt: new Date(0), state: 'pending', submissionId: id(), ...fields })
const duplicate = { code: 11000 }

// Intent: one run per kind and one holder per live name, while a private virtual run may reuse a name
test('unique indexes', async () => {
  const [a, b] = [id(), id()]
  await repo.insertEntry(entry(a))
  await assert.rejects(repo.insertEntry(entry(a, { nameKey: 'other' })), duplicate)
  await assert.rejects(repo.insertEntry(entry(b)), duplicate)
  await repo.insertEntry(entry(b, { kind: 'virtual' }))
  await repo.insertEntry(entry(a, { kind: 'virtual' }))
  await repo.insertEntry(entry(b, { contest: 'c2' }))
  assert.equal((await repo.findEntries('c1', a)).length, 2)
  assert.equal((await repo.liveEntries('c1')).length, 1)
  const row = submit({ _id: id(), userId: a, kind: 'live' })
  await repo.insertSubmit(row)
  await assert.rejects(repo.insertSubmit(row), duplicate)
})

// Intent: a result is written once; a late or repeated answer cannot change it
test('settle only once', async () => {
  const e = await repo.insertEntry(entry(id()))
  const [one, two] = [submit(e), submit(e)]
  await Promise.all([repo.insertSubmit(one), repo.insertSubmit(two)])
  assert.equal(await repo.settle(one.submissionId, 'right'), true)
  assert.equal(await repo.settle(one.submissionId, 'wrong'), false)
  await repo.settleMany([{ submissionId: one.submissionId, state: 'void' }, { submissionId: two.submissionId, state: 'void' }])
  await repo.settleMany([])
  assert.deepEqual((await repo.submitsOfEntry(e._id)).map((s) => s.state).sort(), ['right', 'void'])
  assert.deepEqual((await repo.liveSubmits('c1')).map((s) => s.state), ['right'])
})

// Intent: a refused Submit and a replaced virtual run leave nothing behind, and virtual runs never reach the live ranking
test('removeSubmit, removeRun and live only', async () => {
  const user = id()
  const live = await repo.insertEntry(entry(user))
  const run = await repo.insertEntry(entry(user, { kind: 'virtual' }))
  const refused = submit(live)
  await repo.insertSubmit(refused)
  await repo.insertSubmit(submit(run))
  assert.equal((await repo.liveSubmits('c1')).length, 1)
  await repo.removeSubmit(refused.submissionId)
  await repo.removeRun(run._id)
  assert.equal(await ContestSubmit.countDocuments(), 0)
  assert.deepEqual((await repo.findEntries('c1', user)).map((e) => e.kind), ['live'])
})

// Intent: deleting an account removes that reader's runs and Submits only, and does not fail for a reader who never took part
test('account deletion', async () => {
  const [gone, stays, never] = await Promise.all(['g1', 'g2', 'g3'].map((sub) => User.create({ googleSub: sub, email: `${sub}@example.com` })))
  for (const [user, key] of [[gone, 'aaa'], [stays, 'bbb']]) {
    const e = await repo.insertEntry(entry(user._id, { nameKey: key }))
    await repo.insertSubmit(submit(e))
  }
  await deleteAccount(gone._id)
  await deleteAccount(never._id)
  assert.equal(await ContestEntry.countDocuments({ userId: gone._id }) + await ContestSubmit.countDocuments({ userId: gone._id }), 0)
  assert.equal(await ContestEntry.countDocuments({ userId: stays._id }) + await ContestSubmit.countDocuments({ userId: stays._id }), 2)
})
