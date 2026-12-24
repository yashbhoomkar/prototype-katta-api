// service: reads the source databases in batches of people, applies rules.js and inserts into the target (the connected mongoose database).
// WHY insert-only and never a delete: a mistake or a second run must not be able to damage live or source data.
const mongoose = require('mongoose')
const { sha, skipReason, mergePerson, mergeStats } = require('./rules')

// WHY the app's own models: the target's unique indexes must be exactly the ones the app relies on
const MODELS = [
  require('../../models/User'), require('../../models/Progress'), require('../../models/Mark'), require('../../models/Note'),
  require('../../models/Workspace'), require('../../models/Submission'), require('../../judge2/hld/submit/model'),
  require('../../judge2/lld/submit/model').LldSubmission, require('../../judge2/lld/submit/model').LldPassed,
  require('../../gates/hldPassed').HldPassed, require('../../models/UserActivity'), require('../../models/ProblemStat'),
  require('../../models/EarlierWork'),
]

// WHY per form: only these hold work that is carried over; sessions, events, deletion notes and AI bookkeeping are never even read
const COLLECTIONS = {
  lab: ['lab', 'submissions', 'practice_submissions'],
  site: ['progresses', 'marks', 'notes', 'workspaces', 'submissions', 'hld_submissions', 'lld_submissions', 'hld_passed', 'lld_passed', 'useractivities'],
}
// WHY one name for the owner field: the Lab's practice rows alone spell it user_id
const ownerField = (collection) => (collection === 'practice_submissions' ? 'user_id' : 'userId')
// WHY 200: keeps each $in and bulkWrite small while the query count stays tiny
const BATCH_SIZE = 200
// WHY huge: the default first reply holds 101 rows, and the follow-up fetches would grow the query count with the data
const READ = { batchSize: 100000 }
// WHY its own class: these messages name only settings and databases, so the command line may print them
class ConfigError extends Error {}

// "lab:db,site:db" to [{ form, name, priority }]; WHY refused up front: writing into a source, or counting one twice, cannot be undone
const parseSources = (text, target) => {
  if (!target || !/^[A-Za-z0-9_-]+$/.test(target)) throw new ConfigError('MERGE_TARGET must be a database name')
  const sources = String(text || '').split(',').filter((s) => s.trim()).map((entry, priority) => {
    const [form, name, extra] = entry.trim().split(':')
    if (!COLLECTIONS[form] || !/^[A-Za-z0-9_-]+$/.test(name || '') || extra !== undefined) throw new ConfigError('MERGE_SOURCES must be a list of lab:<database> or site:<database>')
    return { form, name, priority }
  })
  if (!sources.length) throw new ConfigError('MERGE_SOURCES is empty')
  // WHY lower-cased: MongoDB does not allow two database names that differ only in case
  const names = sources.map((s) => s.name.toLowerCase())
  if (names.includes(target.toLowerCase())) throw new ConfigError('the target must not be one of the sources')
  if (new Set(names).size !== names.length) throw new ConfigError('a source is listed twice')
  return sources
}

// WHY a string form of the key: ids and dates compare by value, not by object identity
const keyText = (doc, fields) => JSON.stringify(fields.map((f) => (doc[f] instanceof Date ? doc[f].getTime() : String(doc[f]))))

// which of these ops already have their key in the collection, in one query
const presentKeys = async (collection, ops) => {
  const fields = Object.keys(ops[0].key)
  const rows = await collection.find({ $or: ops.map((o) => o.key) }, { ...READ, projection: Object.fromEntries(fields.map((f) => [f, 1])) }).toArray()
  const found = new Set(rows.map((r) => keyText(r, fields)))
  return (op) => found.has(keyText(op.key, fields))
}

// $setOnInsert upserts; WHY the narrow catch: a duplicate is harmless only when the row holding it has the same key, anything else must stop the run before the mark
const insertOnly = async (collection, ops, onWrite) => {
  if (!ops.length) return
  onWrite(collection.collectionName)
  try {
    await collection.bulkWrite(ops.map((o) => ({ updateOne: { filter: o.key, update: { $setOnInsert: o.doc }, upsert: true } })), { ordered: false })
  } catch (err) {
    const errors = [].concat(err.writeErrors || [])
    if (!errors.length || errors.some((e) => e.code !== 11000)) throw err
    const failed = errors.map((e) => ops[e.index])
    const present = await presentKeys(collection, failed)
    if (!failed.every(present)) throw err
  }
}

// everyone in the sources, joined on googleSub alone; WHY only three fields: the list must stay small however many users there are
const listPeople = async (sources, counts) => {
  const people = new Map()
  for (const source of sources) {
    const users = await source.db.collection('users').find({}, { ...READ, projection: { googleSub: 1, test: 1, role: 1 } }).toArray()
    for (const user of users) {
      const reason = skipReason(user)
      if (reason) { counts.skipped[reason] += 1; continue }
      if (user.role) counts.rolesNotCopied += 1
      if (!people.has(user.googleSub)) people.set(user.googleSub, [])
      people.get(user.googleSub).push({ source, userId: user._id })
    }
  }
  // WHY sorted: the same batches on every run
  return [...people].sort(([a], [b]) => (a < b ? -1 : 1))
}

// rows whose owner has no user row; WHY counted in the database: one read per collection, whatever the size
const countOrphans = async (sources, counts) => {
  for (const source of sources) {
    for (const name of COLLECTIONS[source.form]) {
      const [row] = await source.db.collection(name).aggregate([
        { $lookup: { from: 'users', localField: ownerField(name), foreignField: '_id', as: 'owner' } },
        { $match: { owner: { $size: 0 } } },
        { $count: 'n' },
      ]).toArray()
      if (row) counts.orphans[`${source.name}.${name}`] = row.n
    }
  }
}

// this batch's rows from one source, one query per collection, filed under each owner's id
const readSource = async (source, ids) => {
  const byOwner = new Map(ids.map((id) => [String(id), { user: null, rows: {} }]))
  if (!ids.length) return byOwner
  for (const user of await source.db.collection('users').find({ _id: { $in: ids } }, READ).toArray()) byOwner.get(String(user._id)).user = user
  for (const name of COLLECTIONS[source.form]) {
    const field = ownerField(name)
    // WHY sorted: the order of ties and of earlier_work must not depend on how the server returns rows
    const rows = await source.db.collection(name).find({ [field]: { $in: ids } }, { ...READ, sort: { _id: 1 } }).toArray()
    for (const row of rows) (byOwner.get(String(row[field])).rows[name] ||= []).push(row)
  }
  return byOwner
}

// one batch: read, decide, then write or compare
const mergeBatch = async (batch, { sources, target, write, check, counts, now, onWrite }) => {
  const marks = target.collection('merge_people')
  const hashes = batch.map(([sub]) => sha(sub))
  const done = new Set((await marks.find({ _id: { $in: hashes } }, READ).toArray()).map((m) => m._id))
  const existing = new Map((await target.collection('users').find({ googleSub: { $in: batch.map(([sub]) => sub) } }, { ...READ, projection: { googleSub: 1 } }).toArray()).map((u) => [u.googleSub, u._id]))

  const read = new Map()
  for (const source of sources) {
    const ids = batch.flatMap(([, entries]) => entries.filter((e) => e.source === source).map((e) => e.userId))
    read.set(source, await readSource(source, ids))
  }

  const ops = {}
  const newMarks = []
  batch.forEach(([sub, entries], i) => {
    const mine = sources.flatMap((source) => {
      const found = entries.filter((e) => e.source === source).map((e) => read.get(source).get(String(e.userId))).filter((f) => f.user)
      if (!found.length) return []
      const rows = {}
      for (const f of found) for (const [name, list] of Object.entries(f.rows)) (rows[name] ||= []).push(...list)
      return [{ name: source.name, form: source.form, priority: source.priority, users: found.map((f) => f.user), rows }]
    })
    // WHY: the user row can disappear between the list and the read (the sources may be live)
    if (!mine.length) return
    // WHY the last: sources are in priority order, so its id wins unless the person is already on the target
    const derivedId = mine[mine.length - 1].users[0]._id
    const userId = existing.get(sub) || derivedId
    // WHY counted: rows they already made here win over the sources' unseen, so the switch must only go ahead at 0; a stopped run leaves the derived id and is not counted
    if (!done.has(hashes[i]) && String(userId) !== String(derivedId)) counts.signedInFirst += 1
    const person = mergePerson(userId, mine)
    counts.people += 1
    counts.lldLeft += person.lldLeft
    for (const [name, list] of Object.entries(person.ops)) counts.rows[name] = (counts.rows[name] || 0) + list.length
    // WHY a marked person is skipped whole: writing again would bring back what they deleted since
    if (done.has(hashes[i])) counts.alreadyDone += 1
    if (done.has(hashes[i]) && !check) return
    for (const [name, list] of Object.entries(person.ops)) (ops[name] ||= []).push(...list)
    newMarks.push({ key: { _id: hashes[i] }, doc: { _id: hashes[i], doneAt: now } })
  })

  if (check) return countMissing(target, ops, counts)
  if (!write) return
  for (const [name, list] of Object.entries(ops)) await insertOnly(target.collection(name), list, onWrite)
  // WHY last: the mark says everything above is in, so a run stopped earlier redoes this person
  await insertOnly(marks, newMarks, onWrite)
}

// --check: derived rows whose key the target does not hold
const countMissing = async (target, ops, counts) => {
  for (const [name, list] of Object.entries(ops)) {
    if (!list.length) continue
    const present = await presentKeys(target.collection(name), list)
    const missing = list.filter((op) => !present(op)).length
    if (missing) counts.missing[name] = (counts.missing[name] || 0) + missing
  }
}

// the per-problem totals, once; WHY its own mark: a second run after new submissions must not add the old totals again
const mergeProblemStats = async ({ sources, target, write, check, counts, now, onWrite }) => {
  const rows = []
  for (const source of sources.filter((s) => s.form === 'site')) rows.push(...await source.db.collection('problemstats').find({}, { ...READ, sort: { _id: 1 } }).toArray())
  const ops = mergeStats(rows)
  counts.rows.problemstats = ops.length
  if (check) return countMissing(target, { problemstats: ops }, counts)
  const marks = target.collection('merge_people')
  if (!write || await marks.findOne({ _id: 'problemstats' })) return
  await insertOnly(target.collection('problemstats'), ops, onWrite)
  await insertOnly(marks, [{ key: { _id: 'problemstats' }, doc: { _id: 'problemstats', doneAt: now } }], onWrite)
}

// Returns counts only, so whatever prints them cannot leak a person. Writes nothing unless `write`; `check` never writes.
// `onWrite(collection)` runs before every bulk write, so tests can stop the run at each point.
const run = async ({ sources: spec, write = false, check = false, batchSize = BATCH_SIZE, now = new Date(), onWrite = () => {} }) => {
  const target = mongoose.connection.db
  const client = mongoose.connection.getClient()
  const sources = parseSources(spec, target.databaseName).map((s) => ({ ...s, db: client.db(s.name) }))
  const writing = write && !check
  // WHY before any insert: "insert once" rests on the unique indexes; createIndexes because the command line connects with automatic indexing off (a dry run must not create anything)
  if (writing) for (const model of MODELS) await model.createIndexes()
  const counts = { people: 0, alreadyDone: 0, signedInFirst: 0, skipped: { test: 0, noSub: 0 }, rolesNotCopied: 0, lldLeft: 0, orphans: {}, rows: {}, missing: {} }
  const context = { sources, target, write: writing, check, counts, now, onWrite }
  const people = await listPeople(sources, counts)
  await countOrphans(sources, counts)
  for (let i = 0; i < people.length; i += batchSize) await mergeBatch(people.slice(i, i + batchSize), context)
  await mergeProblemStats(context)
  return counts
}

module.exports = { run, parseSources, ConfigError }
