'use strict'
// Why this file exists: every query of the three contest collections is here (the split of judge2/hld/submit/repo.js). Reads are lean and
// name their fields, so nothing extra is loaded or can leak into an answer.
const { ContestDraw, ContestEntry, ContestSubmit } = require('./model')

// what scoring and settling need of a Submit
const SUBMIT_FIELDS = { entry: 1, problem: 1, half: 1, receivedAt: 1, state: 1, submissionId: 1 }

const findDraw = (contest) => ContestDraw.findById(contest, { problems: 1, drawnAt: 1 }).lean()

// throws the duplicate key error when another server drew first; draw.js relies on that
const insertDraw = (draw) => ContestDraw.create(draw)

// the newest other draws, for "avoid what was just used"; one query, and no index since there is one row per contest
const recentDraws = (limit, exceptContest) =>
  ContestDraw.find({ _id: { $ne: exceptContest } }, { 'problems.slug': 1 }).sort({ drawnAt: -1 }).limit(limit).lean()

// both kinds of one reader in one query, as the contest page needs both
const findEntries = (contest, userId) =>
  ContestEntry.find({ contest, userId }, { name: 1, nameKey: 1, kind: 1, startedAt: 1, endsAt: 1, joinedAt: 1 }).lean()

// "My contests": all runs of one reader in one query (the userId index); the name is not loaded, so it cannot be sent
const entriesOfUser = (userId) => ContestEntry.find({ userId }, { contest: 1, kind: 1, startedAt: 1 }).lean()

// the draws of several contests in one query, never one per contest; a contest without a draw is simply absent
const findDraws = (contests) => ContestDraw.find({ _id: { $in: contests } }, { problems: 1 }).lean()

// the unique indexes answer "already joined" and "name taken" with a duplicate key error
const insertEntry = (fields) => ContestEntry.create(fields)

// the ranking's readers; userId only so the route can mark the reader's own row, never to be sent out
const liveEntries = (contest) => ContestEntry.find({ contest, kind: 'live' }, { userId: 1, name: 1, joinedAt: 1 }).lean()

// written before judging, so a crash can never lose a Submit that was judged
const insertSubmit = (fields) => ContestSubmit.create(fields)

// the judge refused the Submit (busy, too fast, unreadable), so it was never one (rule 4)
const removeSubmit = (submissionId) => ContestSubmit.deleteOne({ submissionId })

// only a pending row moves: a settled result never changes, however late or often an answer arrives
const settleOp = ({ submissionId, state }) => ({ filter: { submissionId, state: 'pending' }, update: { $set: { state } } })

// true when this call was the one that settled it
const settle = async (submissionId, state) => {
  const { filter, update } = settleOp({ submissionId, state })
  return (await ContestSubmit.updateOne(filter, update, { runValidators: true })).modifiedCount === 1
}

// healing several pending rows at a read is one round trip; bulkWrite refuses an empty list, and most reads have nothing to heal
const settleMany = async (list) => {
  if (list.length) await ContestSubmit.bulkWrite(list.map((item) => ({ updateOne: settleOp(item) })), { ordered: false })
}

const submitsOfEntry = (entryId) => ContestSubmit.find({ entry: entryId }, SUBMIT_FIELDS).lean()

// the Submits of many runs in one query (the entry index), so a long history costs no more round trips than one run
const submitsOfEntries = (entryIds) => ContestSubmit.find({ entry: { $in: entryIds } }, SUBMIT_FIELDS).lean()

// whether a judge's job is this reader's Submit of this problem in this contest; submissionId is unique, so its index finds the one row at once
const hasLldSubmit = async ({ submissionId, userId, contest, problem }) =>
  !!(await ContestSubmit.exists({ submissionId, userId, contest, problem, half: 'lld' }))

// one read for the whole ranking; 'void' counts for nothing, so it is not loaded
const liveSubmits = (contest) =>
  ContestSubmit.find({ contest, kind: 'live', state: { $in: ['pending', 'right', 'wrong'] } }, SUBMIT_FIELDS).lean()

// a new virtual run replaces the old one (section 4). Submits go first: if the second delete fails, the run is still there to be replaced again
const removeRun = async (entryId) => {
  await ContestSubmit.deleteMany({ entry: entryId })
  await ContestEntry.deleteOne({ _id: entryId })
}

// whoever keeps a copy of these rows in memory (the ranking cache) must hear of a deletion, or a deleted name stays public
const deletionListeners = []
const onDeleted = (fn) => deletionListeners.push(fn)

// account deletion and its retry pass many readers at once; draws hold no user, so they stay
const deleteForUsers = async (userIds) => {
  // allSettled: when one delete fails the other is still running, and a cache cleared too early could store the old name again
  const done = await Promise.allSettled([
    ContestEntry.deleteMany({ userId: { $in: userIds } }),
    ContestSubmit.deleteMany({ userId: { $in: userIds } }),
  ])
  // after both, so a read the listeners cause cannot see the old rows; also when one failed, since the other may have gone through
  deletionListeners.forEach((fn) => fn())
  const failed = done.find((r) => r.status === 'rejected')
  // the caller retries a failed deletion later
  if (failed) throw failed.reason
}

module.exports = {
  findDraw, findDraws, insertDraw, recentDraws, findEntries, entriesOfUser, submitsOfEntries, insertEntry, liveEntries,
  insertSubmit, removeSubmit, settle, settleMany, submitsOfEntry, hasLldSubmit, liveSubmits, removeRun, deleteForUsers, onDeleted,
}
