'use strict'
// Why this file exists: a contest row is written before judging and settled after it (section 5), so a crash or a restart in between leaves
// it pending. This settles such rows from the judges' own records, at a read, so no job or startup pass is needed.
const repo = require('./repo')
const { LONGEST_JUDGING_MS } = require('./limits')
const hldRepo = require('../judge2/hld/submit/repo')
const lldRepo = require('../judge2/lld/submit/repo')

// what a judge's row means for the contest; null while it is still waiting or running. 'Judge Error' is our failure and costs nothing (rule 4)
const stateOfLld = (row) => (row.status !== 'done' ? null : row.verdict === 'Judge Error' ? 'void' : row.passed ? 'right' : 'wrong')
// an HLD submission is only stored once judged, so it has a result already
const stateOfHld = (row) => (row.passed ? 'right' : 'wrong')

const READS = { hld: { repo: hldRepo, stateOf: stateOfHld }, lld: { repo: lldRepo, stateOf: stateOfLld } }

// busy: ids of Submits a request is handling right now, whose judge row may not be written yet
// The judges trim their history to 20 rows per problem. A row is settled as soon as it ends, so a trimmed one is only missed after a crash,
// and then counts as void.
const createHeal = ({ now, busy = new Set() }) => async (rows) => {
  const waiting = rows.filter((r) => r.state === 'pending' && !busy.has(String(r.submissionId)))
  // the usual case: nothing to heal, so no query
  if (!waiting.length) return rows
  const settled = new Map()
  // one query per collection, however many rows wait
  await Promise.all(Object.entries(READS).map(async ([half, { repo: judge, stateOf }]) => {
    const mine = waiting.filter((r) => r.half === half)
    if (!mine.length) return
    const found = new Map((await judge.outcomesOf(mine.map((r) => r.submissionId))).map((s) => [String(s._id), s]))
    for (const row of mine) {
      const submission = found.get(String(row.submissionId))
      // no submission long after any judging would have ended: the process died between the two writes, and nobody was judged
      const state = submission ? stateOf(submission) : now() - Number(row.receivedAt) > LONGEST_JUDGING_MS ? 'void' : null
      if (state) settled.set(String(row.submissionId), { submissionId: row.submissionId, state })
    }
  }))
  if (!settled.size) return rows
  await repo.settleMany([...settled.values()])
  return rows.map((r) => (settled.has(String(r.submissionId)) ? { ...r, state: settled.get(String(r.submissionId)).state } : r))
}

// What the judge recorded for one Submit whose request failed half way: null while it is still waiting or running, 'void' when it has no record,
// because then nobody was judged. For the request itself, which knows that no record can still be on its way
const recordedState = async (half, submissionId) => {
  const { repo: judge, stateOf } = READS[half]
  const [submission] = await judge.outcomesOf([submissionId])
  return submission ? stateOf(submission) : 'void'
}

module.exports = { createHeal, stateOfLld, recordedState }
