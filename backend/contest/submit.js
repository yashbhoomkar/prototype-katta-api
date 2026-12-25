'use strict'
// Why this file exists: Submit inside a contest (36-CONTEST-PLAN.md section 5). It decides whether the Submit counts for the contest and
// keeps its row; the judging, limits and hidden tests stay the judges' own, and their answer is passed on unchanged.
const mongoose = require('mongoose')
const repo = require('./repo')
const { stateAt, windowOf, accepts } = require('./clock')
const { createHolds, contentHash, holdKey } = require('./holds')
const { createHeal, stateOfLld, recordedState } = require('./heal')
// the poll answers exactly like the judge's own route
const { view } = require('../judge2/lld/submit/controller')
const { signedOutAfterWrite } = require('../services/accountDeletion')

// the answer with which each judge says it took the Submit: HLD has judged it, LLD has queued it
const TAKEN = { hld: 200, lld: 202 }

const refusal = (status, error) => ({ status, error })

// Which run a Submit received at `at` belongs to, or why none: the live entry until the end, the private run after it (rules 1 and 3)
const placeFor = (contest, entries, at) => {
  const state = stateAt(contest, at)
  const live = entries.find((e) => e.kind === 'live')
  const virtual = entries.find((e) => e.kind === 'virtual')
  const entry = state === 'ended' ? virtual : live
  if (!entry) return state === 'ended' && live ? refusal(409, 'contest_over') : refusal(403, 'not_joined')
  if (state === 'before') return refusal(409, 'contest_not_started')
  return accepts(windowOf(contest, entry), at) ? { entry } : refusal(409, 'contest_over')
}

// judges: { hld: { submit, bodyLimit }, lld: { submit, bodyLimit, problems, repo } }, the judges' own (server.js)
function createContestSubmit({ contests, draws, judges, now }) {
  const holds = createHolds({ now })
  // contest id -> Submits in progress: one received before the end may still write its row, so the ranking is not final
  const inProgress = new Map()
  // ids a request is handling, so heal does not void a row whose submission is about to be written
  const busy = new Set()
  const heal = createHeal({ now, busy })

  const isOpen = (contestId) => inProgress.has(contestId) || holds.openIn(contestId)

  // FIRST on the route: the time that counts is when the server got the request, not after sign-in, the body or the judge (rule 3)
  const arrive = (req, res, next) => {
    req.receivedAt = now()
    const { id } = req.params
    // hasOwn: the id is from the URL, and an unknown one must not grow the map
    if (!Object.hasOwn(contests.byId, id)) return next()
    inProgress.set(id, (inProgress.get(id) || 0) + 1)
    let done = false
    req.release = () => {
      if (done) return
      done = true
      const left = inProgress.get(id) - 1
      if (left) inProgress.set(id, left)
      else inProgress.delete(id)
    }
    // refused before the handler; once the handler runs it releases itself, as it can outlive a reader who hung up
    res.once('close', () => { if (!req.handling) req.release() })
    next()
  }

  // entry, window, draw and (LLD) problem, all before a body is read
  const requirePlace = (half) => async (req, res, next) => {
    const { contest, user, params: { slug } } = req
    req.holdKey = holdKey(user._id, contest.id, slug, half)
    // both runs in one query
    const entries = await repo.findEntries(contest.id, user._id)
    const own = placeFor(contest, entries, req.receivedAt)
    const held = holds.get(req.holdKey)
    // a hold of a run that has since been replaced belongs to nothing
    const hold = held && entries.some((e) => String(e._id) === String(held.entry._id)) ? held : null
    // with a hold the body decides (a retry after the end still counts), so the refusal waits for it
    if (!own.entry && !hold) return res.status(own.status).json({ error: own.error })
    const draw = await draws.get(contest)
    if (!draw.problems.some((p) => p.slug === slug)) return res.status(404).json({ error: 'Problem not found' })
    if (half === 'lld') {
      req.lldProblem = judges.lld.problems.load(slug)
      if (!req.lldProblem) return res.status(404).json({ error: 'Problem not found' })
    }
    req.place = own
    req.hold = hold
    next()
  }

  // the HLD of this problem must be solved in this run, by the time this Submit counts from (rule 1); heal first, so a crash cannot hide a pass
  const hldSolved = async (entry, slug, at) => (await heal(await repo.submitsOfEntry(entry._id)))
    .some((s) => s.problem === slug && s.half === 'hld' && s.state === 'right' && Number(s.receivedAt) <= at)

  // a failed settle leaves the row pending, which heal finishes: it must not turn the judge's answer into an error
  const settle = async (submissionId, state) => {
    try {
      await repo.settle(submissionId, state)
    } catch (err) {
      console.error(`Settling a contest Submit failed: ${err && err.name}`)
    }
  }

  // the judge threw. It may have stored its verdict or queued the job before that, so its own record decides: a wrong Submit must not become free
  const settleFromRecord = async (half, submissionId) => {
    try {
      const state = await recordedState(half, submissionId)
      if (state) await settle(submissionId, state)
    } catch (err) {
      // the row stays pending and heal finishes it; the judge's error is the one to report
      console.error(`Reading the judge's record of a contest Submit failed: ${err && err.name}`)
    }
  }

  // a failed delete leaves a pending row, which heal voids later: the reader must still get the judge's refusal
  const discard = async (submissionId) => {
    try {
      await repo.removeSubmit(submissionId)
    } catch (err) {
      console.error(`Removing a refused contest Submit failed: ${err && err.name}`)
    }
  }

  // row first, then the judge: a crash can never lose a Submit that was judged (section 5)
  const judge = async (req, res, half, { entry, receivedAt, hash }) => {
    const { contest, user, params: { slug }, body } = req
    const userId = user._id
    const submissionId = new mongoose.Types.ObjectId()
    const id = String(submissionId)
    busy.add(id)
    try {
      await repo.insertSubmit({
        entry: entry._id, contest: contest.id, userId, kind: entry.kind, problem: slug, half, receivedAt: new Date(receivedAt), state: 'pending', submissionId,
      })
      let out
      try {
        out = await judges[half].submit({ userId, slug, body, submissionId, ...(half === 'lld' && { problem: req.lldProblem }) })
      } catch (err) {
        await settleFromRecord(half, submissionId)
        throw err
      }
      const taken = out.status === TAKEN[half]
      // our failure: the row stays as void (rule 4)
      const failed = half === 'hld' && out.status === 500
      if (taken || failed) {
        // only now that the row is written and judged is the held time used up
        if (taken && req.hold && req.hold.hash === hash()) holds.remove(req.holdKey)
        if (half === 'hld') await settle(submissionId, failed ? 'void' : out.outcome.passed ? 'right' : 'wrong')
        // the account may have been deleted while this ran: no contest row may survive it
        if (await signedOutAfterWrite(userId, () => repo.deleteForUsers([userId]))) return res.status(401).json({ error: 'Signed out' })
      } else {
        // the hold first: nothing that fails after it may cost the reader the time of this press
        if (out.status === 503 && out.body.error === 'judge_busy') holds.set(req.holdKey, { contestId: contest.id, receivedAt, hash: hash(), entry })
        // refused: it was never a Submit (rule 4)
        await discard(submissionId)
      }
      if (out.retryAfter) res.set('Retry-After', String(out.retryAfter))
      res.status(out.status).json(out.body)
    } finally {
      busy.delete(id)
    }
  }

  const post = (half) => async (req, res) => {
    req.handling = true
    try {
      // hashed once, and only when a hold has to be compared or made
      let made
      const hash = () => (made === undefined ? (made = contentHash(half, req.body)) : made)
      const { hold, place } = req
      // the same content as the one refused as busy counts from that first arrival; other content is a normal Submit with its own time
      const retry = !!hold && hold.hash === hash()
      if (!retry && !place.entry) return res.status(place.status).json({ error: place.error })
      const { entry, receivedAt } = retry ? hold : { entry: place.entry, receivedAt: req.receivedAt }
      if (half === 'lld' && !(await hldSolved(entry, req.params.slug, receivedAt))) return res.status(409).json({ error: 'hld_first' })
      await judge(req, res, half, { entry, receivedAt, hash })
    } finally {
      req.release()
    }
  }

  // the page polls this, for a job of this contest only: a normal-page job or one of a replaced private run is no contest result. It settles the contest row in case the queue's callback was lost (only a pending row moves)
  const getLld = async (req, res) => {
    const { contest, params: { slug, submission }, user } = req
    const notFound = () => res.status(404).json({ error: 'Submission not found' })
    // checked: a junk id would make the query throw, and a 500 is not "not found"
    if (!mongoose.isValidObjectId(submission)) return notFound()
    // the contest's row first, so a job that is not this contest's never reaches the settle step
    if (!(await repo.hasLldSubmit({ submissionId: submission, userId: user._id, contest: contest.id, problem: slug }))) return notFound()
    const row = await judges.lld.repo.findOne(user._id, slug, submission)
    if (!row) return notFound()
    const state = stateOfLld(row)
    if (state) await settle(row._id, state)
    res.status(200).json(view(row))
  }

  // the LLD queue's callback; a Submit that is not a contest's matches no row
  const onLldEnd = (row, { passed, unjudged }) => repo.settle(row._id, unjudged ? 'void' : passed ? 'right' : 'wrong')

  return { arrive, requirePlace, post, getLld, onLldEnd, heal, isOpen, bodyLimits: { hld: judges.hld.bodyLimit, lld: judges.lld.bodyLimit } }
}

module.exports = { createContestSubmit }
