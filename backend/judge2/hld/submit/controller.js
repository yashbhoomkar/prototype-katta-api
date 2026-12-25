'use strict'
// Why this file exists: the HTTP side of Submit for HLD (21 section 11): checks the body, enforces the limits, judges with every test
// through the queue, stores the result, and writes the "HLD passed" record when the verdict is Design Accepted.
// Used by submit/routes.js. It never imports the old judge or the LLD judge; the only things it shares with the app are the rate-limit
// counter, the signed-out-after-write guard, the heat map's day counter and the "HLD passed" gate module, none of which belongs to a judge.
const { createQuota } = require('../../../middleware/rateLimit')
const { signedOutAfterWrite } = require('../../../services/accountDeletion')
const { recordSubmitDay, forgetSubmitDays } = require('../../../services/finalStats')
const gates = require('../../../gates/hldPassed')
const repo = require('./repo')
const { bandResult } = require('./band')
const { briefOf } = require('./brief')
const { QueueRefusal } = require('./queue')
const limits = require('./limits')

// A slug in the URL must have the shape of one before any file is looked for: the store also refuses a path that leaves its folder, this
// just keeps junk out of the file system calls and the cache
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/
const PASSED = 'design_accepted'

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// deps:
//   store      the ProblemStore with hidden tests (load/nodeStore.js createNodeStore), server only
//   judge      judgeHld from judge2/hld (injected so a test can count calls or fail one)
//   queue      createHldQueue(...)
//   now        the clock, injected: the judge modules read no clock (a test enforces it), and a test can pin time
//   limit      { perMinute, perDay }: injectable so a test needs no 11 Submits
function createHldSubmitController({ store, judge, queue, now, limit = {} }) {
  if (typeof now !== 'function') throw new TypeError('createHldSubmitController needs a clock: now')
  // Why counters here and not middleware: they count only a Submit that was really judged and stored (like the old judge), so a refused,
  // invalid or failed request never uses up a reader's quota; the handler checks first and records last. Own instances: counted on their own.
  const perMinute = createQuota({ limit: limit.perMinute ?? limits.PER_MINUTE, windowMs: limits.MINUTE_MS, now })
  const perDay = createQuota({ limit: limit.perDay ?? limits.PER_DAY, windowMs: limits.DAY_MS, now })

  // Why cached when found: the files of a problem do not change while the server runs, and this runs before every Submit; a miss is not cached,
  // so a problem added by a deploy needs no restart logic here (a deploy restarts the process anyway)
  const known = new Set()
  const problemKnown = async (slug) => {
    if (known.has(slug)) return true
    const [description, hld] = await Promise.all([store.readText(`${slug}/problem.yaml`), store.readText(`${slug}/hld/hld.yaml`)])
    if (description === null || hld === null) return false
    known.add(slug)
    return true
  }

  // Why before the body is parsed: an unknown problem costs a slug check and a file read, not a buffered drawing. The same words as the
  // old judge's route, so a reader cannot tell "no HLD judge for it" from "no such problem".
  const requireProblem = async (req, res, next) => {
    if (!SLUG.test(req.params.slug) || !(await problemKnown(req.params.slug))) return res.status(404).json({ error: 'Problem not found' })
    next()
  }

  // Why the shape is checked here and only the shape: whether the drawing makes sense (known kinds, arrows between real parts, sizes) is
  // the judge's job and comes back as a Design Error the reader can read; this only refuses what is not a drawing at all, or is absurdly big
  const checkDesign = (design) => {
    if (!isObject(design)) return 'design must be an object with parts and arrows'
    if (!Array.isArray(design.parts) || !Array.isArray(design.arrows)) return 'design must have a parts list and an arrows list'
    if (design.parts.length > limits.MAX_PARTS) return `design has more than ${limits.MAX_PARTS} parts`
    if (design.arrows.length > limits.MAX_ARROWS) return `design has more than ${limits.MAX_ARROWS} arrows`
    return null
  }

  // The work of one Submit, run inside the queue so judging and saving are one step for the reader. Returns what the response needs.
  // Order of the writes: the "HLD passed" record first, the submission row after. If the row failed after the record, the reader sees an error,
  // presses again and the record is simply refreshed; the other order could show "passed" in the history with no record, which would shut
  // the LLD gate on a design the reader was told passed.
  const judgeAndStore = async ({ userId, slug, design, submissionId }) => {
    const result = await judge({ problem: slug, design, store, mode: 'submit' })
    const banded = bandResult(result)
    const passed = result.verdict === PASSED
    const drawingHash = gates.hashDrawing(design)
    const at = now()
    if (passed) await gates.recordPassed({ userId, problem: slug, drawingHash, testsVersion: result.testsVersion, problemVersion: result.problemVersion, passedAt: at })
    const row = await repo.insert({
      // a contest writes its own row first and names the id, so it can find this Submit again after a crash
      ...(submissionId && { _id: submissionId }),
      userId, problem: slug, verdict: result.verdict, passed, testsVersion: result.testsVersion, problemVersion: result.problemVersion ?? null, drawingHash, result: JSON.stringify(banded), brief: JSON.stringify(briefOf(banded)), createdAt: at,
    })
    // the history limit is housekeeping: its failure must not turn a stored Submit into an error
    try {
      await repo.trim(userId, slug)
    } catch (err) {
      console.error(`Trimming HLD submissions failed: ${err && err.name}`)
    }
    await recordSubmitDay(row, { passed })
    // the account may have been deleted while this ran (it passed sign-in before the delete committed): the same post-write guard as the old judge removes what was just written
    if (await signedOutAfterWrite(userId, () => Promise.all([repo.deleteForUsers([userId]), gates.deleteForUsers([userId]), forgetSubmitDays([userId])]))) return { signedOut: true }
    // quota is used only now that the Submit was judged and stored
    const key = String(userId)
    perMinute.record(key)
    perDay.record(key)
    return { row, banded, passed }
  }

  // The refusals come in a fixed order so the cheapest and most useful comes first: bad body (free), reader already in the line, then the limits, then a full line.
  // Why it returns the answer instead of sending it: the contest runs the same Submit and must see what was decided (backend/contest/submit.js)
  const submit = async ({ userId, slug, body: sent, submissionId }) => {
    const design = sent && sent.design
    const bad = checkDesign(design)
    if (bad) return { status: 400, body: { error: bad } }

    const pending = () => ({ status: 429, body: { error: 'submission_pending' }, retryAfter: limits.PENDING_RETRY_AFTER })
    // a read first so a refused second press costs nothing; the queue's own check is the guarantee when two arrive at once
    if (queue.has(userId)) return pending()
    const key = String(userId)
    const wait = Math.max(perMinute.check(key), perDay.check(key))
    // the same words as the shared tooMany answer (middleware/rateLimit.js)
    if (wait) return { status: 429, body: { error: 'too_many_requests' }, retryAfter: wait }

    let out
    try {
      out = await queue.enqueue(userId, () => judgeAndStore({ userId, slug, design, submissionId }))
    } catch (err) {
      if (err instanceof QueueRefusal) {
        if (err.code === 'pending') return pending()
        return { status: 503, body: { error: 'judge_busy' }, retryAfter: limits.BUSY_RETRY_AFTER }
      }
      // Why only the error's name: its message or stack could hold a part of the reader's drawing, which is never logged
      console.error(`HLD Submit failed: ${err && err.name}`)
      return { status: 500, body: { error: 'judge_error' } }
    }
    if (out.signedOut) return { status: 401, body: { error: 'Signed out' } }
    return {
      status: 200,
      body: {
        submission: { id: String(out.row._id), createdAt: out.row.createdAt, verdict: out.row.verdict, passed: out.passed, testsVersion: out.row.testsVersion, drawingHash: out.row.drawingHash },
        hldDone: out.passed || (await gates.hasPassedProblem(userId, slug)),
        result: out.banded,
      },
      // only for a caller in this process: what counts, without reading the answer's shape
      outcome: { passed: out.passed },
    }
  }

  // the HTTP side of submit: the header and the status are all it adds
  const postSubmission = async (req, res) => {
    const out = await submit({ userId: req.user._id, slug: req.params.slug, body: req.body })
    if (out.retryAfter) res.set('Retry-After', String(out.retryAfter))
    res.status(out.status).json(out.body)
  }

  // The reader's newest Submit on this problem and whether HLD is done for it; one read each, in parallel. A reader with no Submit gets nulls, not a 404:
  // "nothing yet" is a normal state of the page. The history stays readable for a problem whose files have since gone (only the slug's shape is checked).
  const getLatest = async (req, res) => {
    const { slug } = req.params
    if (!SLUG.test(slug)) return res.status(404).json({ error: 'Problem not found' })
    const [row, hldDone] = await Promise.all([repo.findLatest(req.user._id, slug), gates.hasPassedProblem(req.user._id, slug)])
    if (!row) return res.status(200).json({ hldDone, submission: null, result: null })
    res.status(200).json({
      hldDone,
      submission: { id: String(row._id), createdAt: row.createdAt, verdict: row.verdict, passed: row.passed, testsVersion: row.testsVersion, drawingHash: row.drawingHash },
      result: JSON.parse(row.result),
    })
  }

  // The reader's past Submits on this problem for the Submissions tab; an empty list when there are none
  const getList = async (req, res) => {
    const { slug } = req.params
    if (!SLUG.test(slug)) return res.status(404).json({ error: 'Problem not found' })
    res.status(200).json({ submissions: await repo.list(req.user._id, slug) })
  }

  return { requireProblem, submit, postSubmission, getLatest, getList }
}

module.exports = { createHldSubmitController }
