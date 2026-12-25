'use strict'
// Why this file exists: many readers refresh the ranking at once, so it is worked out once from two reads and kept in memory (section 6).
// One process runs the API (ops/DEPLOY.md), so memory is enough.
const repo = require('./repo')
const { rankEntries, scoreEntry } = require('./scoring')
const { HOLD_MS, RANKING_CACHE_MS } = require('./limits')

// isOpen(contestId): true while something outside the database may still add a Submit (held busy retries, Submits in progress), so the ranking is not final
// heal(rows): settles pending Submits at a read (heal.js); without judges the rows are used as they are
const createRanking = ({ now, isOpen = () => false, heal = (rows) => rows, onDeleted = repo.onDeleted }) => {
  // contest id -> the computed ranking and when it expires
  const cache = new Map()
  // contest id -> the computation running now, so requests arriving together share it
  const pending = new Map()
  // counts clears: a computation that began before one may hold removed rows and must not be stored after it
  let generation = 0

  // later requests must not join a computation that started before the change, so the running one is dropped too
  const clear = () => {
    generation += 1
    cache.clear()
    pending.clear()
  }
  // somebody who has just joined has no points and joined last, so their row belongs at the end of the list
  const append = (kept, contest, entry) => {
    const user = String(entry.userId)
    if (kept.byUser.has(user)) return
    kept.byUser.set(user, kept.rows.length)
    kept.rows.push({ entry, ...scoreEntry({ problems: kept.problems, submits: [], start: contest.start }), rank: null })
  }
  // a reader must see their own row after joining. Added and not cleared: many join just after the start, and each clear would cost a full ranking
  const addOne = (contest, entry) => {
    const kept = cache.get(contest.id)
    if (kept) append(kept, contest, entry)
    // one being worked out may have read the entries before this one; its failure is told to those who asked for it
    pending.get(contest.id)?.then((value) => append(value, contest, entry), () => {})
  }
  // a deleted account must leave a final ranking too, which otherwise stays until restart; the deletion doesn't say which contests it was in
  onDeleted(() => clear())

  const compute = async (contest, problems) => {
    // read before the queries: a ranking is only as fresh as the moment its reads began
    const t = now()
    // asked before and after the reads: a Submit that finishes in between is in neither the rows nor the second answer
    const open = isOpen(contest.id)
    const [entries, read] = await Promise.all([repo.liveEntries(contest.id), repo.liveSubmits(contest.id)])
    const submits = await heal(read)
    const rows = rankEntries({ problems, entries, submits, start: contest.start })
    // final only when no Submit can still arrive or change (rule 3); HOLD_MS covers the retry of a busy refusal
    const final = t >= contest.end + HOLD_MS && !submits.some((s) => s.state === 'pending') && !open && !isOpen(contest.id)
    // built once per computation, so finding a reader's own row is not a search per request
    const byUser = new Map(rows.map((row, i) => [String(row.entry.userId), i]))
    return { problems, rows, byUser, final, expiresAt: final ? Infinity : t + RANKING_CACHE_MS }
  }

  const get = (contest, problems) => {
    const kept = cache.get(contest.id)
    if (kept && now() < kept.expiresAt) return Promise.resolve(kept)
    const running = pending.get(contest.id)
    if (running) return running
    const began = generation
    const job = compute(contest, problems)
      .then((value) => {
        if (began === generation) cache.set(contest.id, value)
        return value
      })
      // cleared either way so a failure is retried; only its own slot, as a clear() may have let a newer one in
      .finally(() => {
        if (pending.get(contest.id) === job) pending.delete(contest.id)
      })
    pending.set(contest.id, job)
    return job
  }

  // heal is shared so a reader's own state and the ranking judge a pending Submit the same way
  return { get, addOne, heal }
}

module.exports = { createRanking }
