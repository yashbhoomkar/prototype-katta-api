'use strict'
// Why this file exists: the HTTP side of Submit for LLD: the gate first, then the input's shape and size, then the queue.
// It answers at once (202) and the page polls; the judging happens on a runner (queue.js).
const mongoose = require('mongoose')
const { createQuota } = require('../../../middleware/rateLimit')
const { signedOutAfterWrite } = require('../../../services/accountDeletion')
const gates = require('../../../gates/hldPassed')
const { checkGate } = require('../gate/hldGate')
const { checkCanvas, checkFiles } = require('./input')
const { canvasFromDrawing } = require('./drawing')
const repo = require('./repo')
const limits = require('./limits')

// A row as the page reads it. Why named: nothing of the queue's bookkeeping (attempt, lease, drawing) leaves the server
const submissionView = (row) => ({
  id: String(row._id), status: row.status, verdict: row.verdict ?? null, passed: row.passed === true,
  language: row.language ?? 'python',
  testsVersion: row.testsVersion, createdAt: row.createdAt, finishedAt: row.finishedAt ?? null,
  // which drawing this Submit was for, in the gate's own hash (gates/hldPassed.js)
  drawingHash: row.drawingHash,
})
const view = (row) => ({ submission: submissionView(row), result: row.status === 'done' ? JSON.parse(row.result) : null })

// languages: the ones switched on; problems: submit/problems.js; queue: submit/queue.js; records: the HldRecordStore of the gate; now: the clock; blockOf: component id -> generic block
function createLldSubmitController({ problems, queue, now, blockOf, languages = ['python'], records = gates, limit = {} }) {
  if (typeof now !== 'function') throw new TypeError('createLldSubmitController needs a clock: now')
  if (typeof blockOf !== 'function') throw new TypeError('createLldSubmitController needs blockOf')
  // Why counted only for a Submit that was queued: a refused or invalid request never uses up the reader's quota
  const perMinute = createQuota({ limit: limit.perMinute ?? limits.PER_MINUTE, windowMs: limits.MINUTE_MS, now })
  const perDay = createQuota({ limit: limit.perDay ?? limits.PER_DAY, windowMs: limits.DAY_MS, now })
  const maxWaiting = limit.maxWaiting ?? limits.MAX_WAITING

  // Why before the body is parsed: an unknown problem must not cost a buffered body
  const requireProblem = (req, res, next) => {
    const problem = problems.load(req.params.slug)
    if (!problem) return res.status(404).json({ error: 'Problem not found' })
    req.lldProblem = problem
    next()
  }

  const pending = () => ({ status: 429, body: { error: 'submission_pending' }, retryAfter: limits.PENDING_RETRY_AFTER })
  const refused = (status, error, more) => ({ status, body: { error, ...more } })

  // { open: true } or why not, for the page's "Go for LLD". Why its own route and always a 200: asking is not a Submit, so it queues and counts nothing, and
  // "not yet" is a normal answer that must not show as a failed request
  const postGate = async (req, res) => {
    const drawing = checkCanvas(req.body && req.body.drawing)
    if (drawing.error) return res.status(400).json({ error: drawing.error })
    const gate = await checkGate({ mode: 'submit', userId: req.user._id, problem: req.params.slug, canvas: drawing.canvas, records })
    res.status(200).json(gate.open ? { open: true } : { open: false, reason: gate.reason, message: gate.message })
  }

  // Refusals in order of cost: a second press, the limits, a drawing that is not one, the gate, the names, the files, a full line.
  // Why it returns the answer instead of sending it: the contest runs the same Submit and must see what was decided (backend/contest/submit.js)
  const submit = async ({ userId, slug, problem, body: sent, submissionId }) => {
    const key = String(userId)
    // Why python when it says nothing: every page from before C++ sends no language
    const language = (sent && sent.language) ?? 'python'
    if (!languages.includes(language)) return refused(400, 'language_off')
    if (await repo.hasPending(userId)) return pending()
    const wait = Math.max(perMinute.check(key), perDay.check(key))
    // the same words as the shared tooMany answer (middleware/rateLimit.js)
    if (wait) return { status: 429, body: { error: 'too_many_requests' }, retryAfter: wait }

    const drawing = checkCanvas(sent && sent.drawing)
    if (drawing.error) return refused(400, drawing.error)
    // Why the checked drawing is what is hashed: the judged canvas below is built from it and from nothing else the reader sends about parts
    const gate = await checkGate({ mode: 'submit', userId, problem: slug, canvas: drawing.canvas, records })
    if (!gate.open) return refused(409, 'hld_required', { reason: gate.reason, message: gate.message })

    const built = canvasFromDrawing({ drawing: drawing.canvas, names: sent.names, blockOf, language })
    if (built.error) return refused(400, built.error)

    const upload = checkFiles(sent.files, language)
    if (upload.error) return refused(400, upload.error)

    if ((await repo.countQueued()) >= maxWaiting) {
      return { status: 503, body: { error: 'judge_busy' }, retryAfter: limits.BUSY_RETRY_AFTER }
    }
    let row
    try {
      row = await repo.insert({
        // a contest writes its own row first and names the id, so it can find this Submit again after a crash
        ...(submissionId && { _id: submissionId }),
        userId, problem: slug, testsVersion: problem.testsVersion, problemVersion: problem.problemVersion,
        hldTestsVersion: gate.record.testsVersion, drawingHash: gate.drawingHash, language,
        // Why only when it is not Python: a runner of the release before this one knows no language
        input: JSON.stringify({ canvas: built.canvas, files: upload.files, ...(language !== 'python' && { language }) }), createdAt: new Date(now()),
      })
    } catch (err) {
      // the unique index refused: two presses arrived at once
      if (err && err.code === 11000) return pending()
      throw err
    }
    // the account may have been deleted while this ran: remove what was just written
    if (await signedOutAfterWrite(userId, () => repo.deleteForUsers([userId]))) return refused(401, 'Signed out')
    perMinute.record(key)
    perDay.record(key)
    queue.kick()
    return { status: 202, body: { submission: submissionView(row) } }
  }

  // the HTTP side of submit: the header and the status are all it adds
  const postSubmission = async (req, res) => {
    const out = await submit({ userId: req.user._id, slug: req.params.slug, problem: req.lldProblem, body: req.body })
    if (out.retryAfter) res.set('Retry-After', String(out.retryAfter))
    res.status(out.status).json(out.body)
  }

  // The reader's newest Submit on the problem and whether it is Solved; nulls, not a 404, when there is none
  const getLatest = async (req, res) => {
    const { slug } = req.params
    const userId = req.user._id
    const [row, solved] = await Promise.all([repo.findLatest(userId, slug), repo.hasSolved(userId, slug)])
    res.status(200).json({ solved, ...(row ? view(row) : { submission: null, result: null }) })
  }

  // The page polls this until status is done
  const getOne = async (req, res) => {
    const { slug, id } = req.params
    // Why checked: a junk id would make the query throw, and a 500 is not "not found"
    const row = mongoose.isValidObjectId(id) ? await repo.findOne(req.user._id, slug, id) : null
    if (!row) return res.status(404).json({ error: 'Submission not found' })
    res.status(200).json(view(row))
  }

  // The reader's past Submits on this problem for the Submissions tab; an empty list when there are none
  const getList = async (req, res) => {
    res.status(200).json({ submissions: await repo.list(req.user._id, req.params.slug) })
  }

  return { requireProblem, postGate, submit, postSubmission, getLatest, getOne, getList }
}

module.exports = { createLldSubmitController, view }
