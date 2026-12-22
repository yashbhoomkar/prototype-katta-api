'use strict'
// gates/hldPassed.js: THE one contract between the HLD judge and the LLD judge (21-JUDGE-REWRITE.md sections 8 and 11, decision D3).
//
// A passed Submit for HLD (verdict Design Accepted) writes one "HLD passed" record; Submit for LLD reads it before it runs anything.
// Neither judge imports the other's code, so this small module belongs to neither: both may require it, nothing else is shared.
// Changing the record's fields or the drawing hash needs both plans (22 and 23) updated.
//
// The record (collection `hld_passed`, one row per reader + problem + drawing):
//   userId        the reader (ObjectId of the signed-in user)
//   problem       the problem slug
//   drawingHash   hashDrawing() of the judged drawing: see below
//   testsVersion  the HLD tests version the drawing passed (hld.yaml `tests_version`); the LLD gate compares it with the version the
//                 problem has now and decides what a stale pass means (21 section 13 row 6: old marks stay, labelled with their version)
//   problemVersion the description version it was judged against (problem.yaml `version`), or null
//   passedAt      when it passed (a Date; the last pass of the same drawing wins)
//
// What the LLD side calls:
//   hashDrawing(drawing)                         the hash of the drawing the LLD canvas stands for (same judged format as the HLD judge reads)
//   passedProblems(userId) { problem -> latest passedAt }, for the marks on the reader's lists
//   findPassed({ userId, problem, drawingHash }) the record for exactly this design, or null  -> the gate: null means "Finish the HLD first"
//   hasPassedProblem(userId, problem)            true when the reader has passed HLD for the problem with any design (the "HLD done" mark)
const crypto = require('node:crypto')
const mongoose = require('mongoose')

// Why a version prefix on the hash input: if the canonical form ever changes, old and new hashes cannot collide by accident and the
// record's meaning stays decidable; bumping it is a change both plans must agree on.
const HASH_FORMAT = 'hld-drawing/1'

// Why a cap per reader and problem: a reader may pass with many different drawings (100 Submits a day), and the gate needs the latest few
// only; bounded rows keep the collection small without any background job.
const MAX_RECORDS_PER_PROBLEM = 20

// Why these four, in this order: they are the sizes the judge reads (judge2/hld/load/designGraph.js SIZE_FIELDS). Listed here, not
// imported, because this module belongs to neither judge; a test compares both lists so they cannot drift apart.
const SIZE_KEYS = Object.freeze(['copies', 'replicas', 'nodes', 'shards'])

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// Why one comparator on strings: JS's default sort on mixed values is easy to get subtly wrong; ordering by code unit is the same on
// every machine and in every Node version, so equal drawings always give equal text.
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

// Why a whitelist: only judged content may reach the hash (21 section 8): parts, their kinds, sizes and zones, arrows, and each
// server's Serves list. Positions, labels (`name`) and the camera are never read, so moving or renaming a part cannot change it.
function canonicalPart(p) {
  if (!isObject(p)) return null
  const sizes = {}
  if (isObject(p.sizes)) for (const k of SIZE_KEYS) if (p.sizes[k] !== undefined) sizes[k] = p.sizes[k]
  return {
    id: p.id ?? null,
    kind: p.kind ?? null,
    // Why null for both "no zone" spellings: `zone: null` and a missing zone mean the same (a regional service) to the judge
    zone: p.zone ?? null,
    sizes,
    // Why sorted and de-duplicated: the order a reader typed the Serves list in is not a design choice
    serves: Array.isArray(p.serves) ? [...new Set(p.serves.map(String))].sort(byText) : [],
    // Why kept: which problem caller a client stands for is judged (a caller not drawn fails H-G01)
    caller: p.caller ?? null,
  }
}

// Why parts sorted by id and arrows by endpoints: array order is drawing order, not design; the judge treats both as sets.
// Why arrows de-duplicated: the judge counts an arrow drawn twice once (designGraph.js), so drawing it twice must not change the hash.
function canonicalDrawing(drawing) {
  if (!isObject(drawing) || !Array.isArray(drawing.parts) || !Array.isArray(drawing.arrows)) {
    throw new TypeError('a drawing is { parts: [...], arrows: [...] }')
  }
  const parts = drawing.parts.map(canonicalPart).map((p) => JSON.stringify(p)).sort(byText).map((t) => JSON.parse(t))
  const arrows = [...new Set(drawing.arrows.map((a) => JSON.stringify(isObject(a) ? { from: a.from ?? null, to: a.to ?? null } : null)))].sort(byText).map((t) => JSON.parse(t))
  return { parts, arrows }
}

// Why sha256 of the canonical text: the gate only ever compares equality, and a fixed-length digest keeps the index small.
function hashDrawing(drawing) {
  const text = JSON.stringify(canonicalDrawing(drawing))
  return crypto.createHash('sha256').update(`${HASH_FORMAT}\n${text}`).digest('hex')
}

// versionKey false: rows are only upserted, never edited in parallel, so __v would be noise (same choice as the other models)
const hldPassedSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  problem: { type: String, required: true },
  drawingHash: { type: String, required: true },
  testsVersion: { type: Number, required: true },
  problemVersion: { type: Number, default: null },
  passedAt: { type: Date, required: true },
}, { versionKey: false, collection: 'hld_passed' })

// Why unique: passing the same drawing twice is one record (the upsert below), and the gate's lookup is exactly this key
hldPassedSchema.index({ userId: 1, problem: 1, drawingHash: 1 }, { unique: true })
// Why a second index: "newest records of this reader on this problem" for the cap, and the "HLD done" read; userId leads so account deletion uses it too
hldPassedSchema.index({ userId: 1, problem: 1, passedAt: -1 })

const HldPassed = mongoose.models.HldPassed || mongoose.model('HldPassed', hldPassedSchema)

// Why an upsert: the same drawing passing again (a new tests version, or just pressed again) refreshes the one record instead of adding another
// Why the trim here: it is the only writer, so the bound holds without a job; one indexed read, and a delete only when something is over the cap
async function recordPassed({ userId, problem, drawingHash, testsVersion, problemVersion = null, passedAt }) {
  await HldPassed.updateOne(
    { userId, problem, drawingHash },
    { $set: { testsVersion, problemVersion, passedAt } },
    { upsert: true },
  )
  const extra = await HldPassed.find({ userId, problem }, { _id: 1 }).sort({ passedAt: -1 }).skip(MAX_RECORDS_PER_PROBLEM).lean()
  if (extra.length) await HldPassed.deleteMany({ _id: { $in: extra.map((r) => r._id) } })
}

// Why lean and a plain object: callers only read it; the gate must not be able to save changes through it
const findPassed = ({ userId, problem, drawingHash }) => HldPassed.findOne({ userId, problem, drawingHash }).lean()

// Why exists(): "HLD done" needs no fields, so no document is read
const hasPassedProblem = async (userId, problem) => Boolean(await HldPassed.exists({ userId, problem }))

// Why one grouped read: the lists show a mark on every problem the reader passed, so this answers for all of them at once and no page
// asks once per problem. The latest pass of each (a repeat pass refreshes its record); the (userId, problem, passedAt) index covers it.
const passedProblems = async (userId) => {
  const rows = await HldPassed.aggregate([{ $match: { userId } }, { $group: { _id: '$problem', at: { $max: '$passedAt' } } }])
  return new Map(rows.map((r) => [r._id, r.at]))
}

// Why here: the record is personal data, so account deletion (services/accountDeletion.js) removes it with the rest; one query for many ids, like the other deleters
const deleteForUsers = (userIds) => HldPassed.deleteMany({ userId: { $in: userIds } })

module.exports = { HldPassed, hashDrawing, canonicalDrawing, recordPassed, findPassed, hasPassedProblem, passedProblems, deleteForUsers, HASH_FORMAT, MAX_RECORDS_PER_PROBLEM, SIZE_KEYS }
