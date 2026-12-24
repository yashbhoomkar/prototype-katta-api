// tests: the merge rules on made-up people, without a database
const { test } = require('node:test')
const assert = require('node:assert')
const { ObjectId } = require('mongoose').Types
const { skipReason, mergeUser, mergePerson, mergeStats } = require('../services/accountMerge/rules')
const { parseSources } = require('../services/accountMerge/run')
const { MAX_NOTE_LENGTH } = require('../models/Note')

// fixed days, so "newer" is visible at a glance
const day = (n) => new Date(Date.UTC(2026, 0, n))
const userId = new ObjectId()
// one person's rows in one source, with only what a test cares about
const source = (name, priority, rows, form = 'site', user = {}) => ({ name, priority, form, users: [{ _id: new ObjectId(), googleSub: 'g-1', email: `${name}@example.com`, ...user }], rows })

// Intent: a test or subject-less row must never become a person
test('skipReason drops test accounts and rows without a Google subject', () => {
  assert.strictEqual(skipReason({ test: true, googleSub: '1' }), 'test')
  assert.strictEqual(skipReason({ googleSub: 'test:x' }), 'test')
  assert.strictEqual(skipReason({}), 'noSub')
  assert.strictEqual(skipReason({ googleSub: '1' }), null)
})

// Intent: a refusal of ads must survive any newer yes, and no source may invent consent or carry rights over
test('mergeUser keeps ads off, never copies role and invents no consent', () => {
  const lab = (priority, ads, at) => ({ form: 'lab', priority, row: { googleSub: 'g', role: 'admin', adsConsent: { ads, at }, adsConsentLog: [{ ads, at }] } })
  const merged = mergeUser([lab(0, false, day(1)), lab(1, true, day(9))])
  assert.deepStrictEqual(merged.adsConsent, { ads: false, at: day(1) })
  assert.deepStrictEqual(merged.adsConsentLog, [{ ads: false, at: day(1) }])
  assert.strictEqual('role' in merged, false)
  assert.deepStrictEqual(mergeUser([lab(0, true, day(1)), lab(1, true, day(9))]).adsConsent.at, day(9))
  // a site row with a stray consent field is not a consent
  assert.strictEqual('adsConsent' in mergeUser([{ form: 'site', priority: 0, row: { googleSub: 'g', adsConsent: { ads: true } } }]), false)
})

// Intent: a tie must be settled by the owner's order, or two runs could differ
test('mergeUser breaks a lastLoginAt tie with the later source', () => {
  const row = (priority, name) => ({ form: 'site', priority, row: { googleSub: 'g', name, lastLoginAt: day(2), createdAt: day(priority + 1) } })
  const merged = mergeUser([row(0, 'old'), row(1, 'new')])
  assert.strictEqual(merged.name, 'new')
  assert.deepStrictEqual(merged.createdAt, day(1))
})

// Intent: a note over the limit would be refused by the page, so nothing may be cut or lost
test('a note too long to join keeps the newest and saves the rest whole', () => {
  const note = (text, at) => ({ _id: new ObjectId(), slug: 's', text, updatedAt: at })
  const { ops } = mergePerson(userId, [source('a', 0, { notes: [note('o'.repeat(MAX_NOTE_LENGTH), day(1))] }), source('b', 1, { notes: [note('new', day(2))] })])
  assert.strictEqual(ops.notes[0].doc.text, 'new')
  assert.strictEqual(ops.earlier_work.length, 1)
  assert.strictEqual(ops.earlier_work[0].doc.kind, 'note')
  assert.strictEqual(ops.earlier_work[0].doc.data.text.length, MAX_NOTE_LENGTH)
})

// Intent: a cleared canvas must not beat real work, and copies of the same work must not pile up in earlier_work
test('an empty half never wins and equal halves count once', () => {
  const ws = (answer, doc, at) => ({ _id: new ObjectId(), problem: 'p', answer: { text: answer, version: 2, updatedAt: at }, canvas: { doc, version: 7, updatedAt: at }, updatedAt: at })
  const work = '{"nodes":[{"id":"a"}]}'
  const { ops } = mergePerson(userId, [source('a', 0, { workspaces: [ws('same', work, day(1))] }), source('b', 1, { workspaces: [ws('same', '{"nodes":[],"groups":[]}', day(5))] })])
  const doc = ops.workspaces[0].doc
  assert.strictEqual(doc.canvas.doc, work)
  assert.strictEqual(doc.canvas.version, 8)
  assert.deepStrictEqual(doc.files, { doc: null, version: 0, updatedAt: null })
  assert.strictEqual(ops.earlier_work.length, 0)
})

// Intent: passes follow "highest tests version, then last pass", and a deleted Lab design stays deleted
test('passes keep the best tests version; deleted designs and empty progress are left out', () => {
  const pass = (testsVersion, at, problemVersion) => ({ _id: new ObjectId(), problem: 'p', drawingHash: 'h', testsVersion, passedAt: at, problemVersion })
  const lab = { _id: new ObjectId(), designs: [{ id: 'gone', updated: 5 }, { id: 'back', updated: 20 }], deleted: [{ id: 'gone', at: 5 }, { id: 'back', at: 10 }], progress: { steps: {}, stars: {}, goals: {} } }
  const { ops } = mergePerson(userId, [source('a', 0, { hld_passed: [pass(2, day(1), 1)] }), source('b', 1, { hld_passed: [pass(1, day(9), 2)] }), source('l', 2, { lab: [lab] }, 'lab')])
  assert.deepStrictEqual([ops.hld_passed[0].doc.testsVersion, ops.hld_passed[0].doc.passedAt, ops.hld_passed[0].doc.problemVersion], [2, day(1), 1])
  assert.deepStrictEqual(ops.earlier_work.map((o) => o.doc.data.id), ['back'])
})

// Intent: the column on the problems list is the sum of what each site counted
test('mergeStats sums per problem', () => {
  const [op] = mergeStats([{ slug: 'p', submissions: 2, accepted: 1 }, { slug: 'p', submissions: 3 }])
  assert.deepStrictEqual([op.doc.submissions, op.doc.accepted], [5, 1])
})

// Intent: writing into a source or counting one twice cannot be undone, so it must be refused before anything runs
test('parseSources refuses a target that is a source, a repeat and a bad entry', () => {
  assert.throws(() => parseSources('lab:a,site:b', 'B'), /target must not be/)
  assert.throws(() => parseSources('lab:a,site:A', 't'), /twice/)
  assert.throws(() => parseSources('app:a', 't'), /MERGE_SOURCES/)
  assert.deepStrictEqual(parseSources('lab:a, site:b', 't').map((s) => [s.form, s.name, s.priority]), [['lab', 'a', 0], ['site', 'b', 1]])
})
