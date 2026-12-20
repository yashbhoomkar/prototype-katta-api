// controller: the signed-in reader's submissions of one problem (JUDGE.md 6.1, 9.2, 10): checks the body, enforces the quotas, queues the row, reads results back.
// Used by routes/me.js (POST and GET /v1/me/problems/:slug/submissions); the queue itself is services/judgeQueue.js.
const Submission = require('../models/Submission')
const { CLIENT_ID_REGEX, MAX_WAITING, MAX_PER_PROBLEM } = require('../models/Submission')
const { validateCanvas } = require('../models/Canvas')
const { validateFiles } = require('../models/Files')
const { tooMany, createQuota } = require('../middleware/rateLimit')
const { signedOutAfterWrite } = require('../services/accountDeletion')

// a submission id in the URL must look like a Mongo ObjectId, so a bad one is a 404 and never reaches the database as a CastError (a 500)
const OBJECT_ID = /^[0-9a-f]{24}$/i
// the two quota windows of JUDGE.md 13, in milliseconds for createQuota
const MINUTE_MS = 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
// a hint for the page's retry timer, in seconds: how long a full waiting room usually takes to drain (a run is a few seconds, JUDGE.md 6)
const BUSY_RETRY_AFTER = 10
// the same for a reader whose own submission is still queued or running
const PENDING_RETRY_AFTER = 5

// judgeStore: the loaded judge files (a problem without one cannot be submitted); queue: services/judgeQueue.js; lookup: the components lookup the canvas validator needs;
// limits: { perMinute, perDay } per reader, injectable so a test needs no 11 submissions; now: injectable clock for the same reason
const createSubmissionController = ({ judgeStore, queue, lookup, solutionStore, limits, maxWaiting = MAX_WAITING, now = Date.now }) => {
  // WHY counters here and not middleware: they count only a submission that was really inserted (JUDGE.md 6.1, 13), so a retried, pending or refused request never
  // uses up a reader's quota; the handler checks first and records after the insert
  const perMinute = createQuota({ limit: limits.perMinute, windowMs: MINUTE_MS, now })
  const perDay = createQuota({ limit: limits.perDay, windowMs: DAY_MS, now })

  // runs before the body is parsed, so a problem with no judge costs a Map lookup instead of buffering up to 640 KB
  // the same words the judge route uses for "nothing here", so a reader cannot tell a missing judge from a missing problem
  const requireJudge = (req, res, next) => {
    if (!judgeStore.bySlug.has(req.params.slug)) return res.status(404).json({ error: 'Problem not found' })
    next()
  }

  // the one answer to "you already have a submission in the queue": the same 429 whether the read or the unique index caught it; Retry-After is a polling hint, a run is a few seconds
  const pendingRefusal = (res) => {
    res.set('Retry-After', String(PENDING_RETRY_AFTER))
    return res.status(429).json({ error: 'submission_pending' })
  }

  // the answer to a request whose clientId is already known: the page retried (a lost response, a double click), so it gets the submission it can poll instead of a second run;
  // a clientId that belongs to another problem is a bug or a replay, never a retry (JUDGE.md 6.1)
  const sameClient = (res, row, slug) => {
    if (row.problem !== slug) return res.status(409).json({ error: 'client_id_reused' })
    return res.status(202).json({ submission: { id: String(row._id), status: row.status } })
  }

  // WHY only done rows are trimmed, and never the earliest Accepted: the pending row is the one being judged, and the earliest Accepted is the reader's mark and its files
  // (JUDGE.md 9.2); a few small reads happen only on the rare insert that goes past the limit
  // WHY also the earliest clean Accepted: if the earliest Accepted was solved with the solution and a later one was clean, trimming the clean one would turn the reader's mark
  // back into "Solved with solution"
  const trim = async (userId, problem) => {
    if ((await Submission.countDocuments({ userId, problem })) <= MAX_PER_PROBLEM) return
    const accepted = { userId, problem, verdict: 'Accepted', status: 'done' }
    const [keep, keepClean] = await Promise.all([
      Submission.findOne(accepted, { _id: 1 }).sort({ finishedAt: 1 }).lean(),
      Submission.findOne({ ...accepted, solvedWithSolution: { $ne: true } }, { _id: 1 }).sort({ finishedAt: 1 }).lean(),
    ])
    const kept = [...new Set([keep, keepClean].filter(Boolean).map((r) => String(r._id)))]
    const oldest = await Submission.findOne({ userId, problem, status: 'done', ...(kept.length && { _id: { $nin: kept } }) }, { _id: 1 }).sort({ createdAt: 1 }).lean()
    if (oldest) await Submission.deleteOne({ _id: oldest._id })
  }

  // WHY the server decides too: the page's flag lives only in the browser (a sign-out or another device loses it), but the server holds the solution, so a submission whose
  // canvas and files equal the served solution's is solution-assisted whatever the page said; compared as canonical text, so key order and defaults do not matter
  // WHY cached per slug: the solution never changes while the server runs
  const solutionText = new Map()
  const matchesSolution = (slug, canvasText, filesText) => {
    const entry = solutionStore && solutionStore.bySlug.get(slug)
    if (!entry) return false
    if (!solutionText.has(slug)) {
      const c = validateCanvas(entry.data.canvas, lookup)
      const f = validateFiles(entry.data.files)
      solutionText.set(slug, c.error || f.error ? null : { canvas: c.text, files: f.text })
    }
    const want = solutionText.get(slug)
    return Boolean(want) && want.canvas === canvasText && want.files === filesText
  }

  // The order of checks is the one of JUDGE.md 6.1: a known clientId first (a retry must get the id it can poll), then the one-pending check, then the waiting count,
  // then the rate limits; the body is checked before any of them past the clientId, so a bad body never costs quota and a retry never re-validates
  const postSubmission = async (req, res) => {
    const { slug } = req.params
    const userId = req.user._id
    const { canvas, files, clientId, fromSolution = false, phase } = req.body || {}
    if (typeof clientId !== 'string' || !CLIENT_ID_REGEX.test(clientId)) return res.status(400).json({ error: 'clientId must be a UUID' })
    // lower case so one UUID in two spellings cannot be two submissions
    const client = clientId.toLowerCase()

    const known = await Submission.findOne({ userId, clientId: client }, { problem: 1, status: 1 }).lean()
    if (known) return sameClient(res, known, slug)

    // WHY refused and not coerced: a flag that is "yes" or 1 is a page bug, and storing it as false would quietly turn a solution-assisted solve into a clean one;
    // WHY before the canvas and files are validated: it is a type check, so a page that sends a bad flag does not cost the server a 640 KB validation first
    if (typeof fromSolution !== 'boolean') return res.status(400).json({ error: 'fromSolution must be true or false' })

    // WHY refused and not ignored: a misspelt phase would quietly judge the other half of the problem; a type check, so it runs before the big validations. Absent is fine (old pages)
    if (phase !== undefined && phase !== 'hld' && phase !== 'lld') return res.status(400).json({ error: 'phase must be "hld" or "lld"' })

    const checkedCanvas = validateCanvas(canvas, lookup)
    if (checkedCanvas.error) return res.status(400).json({ error: checkedCanvas.error })
    const checkedFiles = validateFiles(files)
    if (checkedFiles.error) return res.status(400).json({ error: checkedFiles.error })

    // fair queue: one submission queued or running per reader; the unique partial index is the guarantee, this read only keeps a refused request from using quota
    if (await Submission.exists({ userId, pending: true })) return pendingRefusal(res)
    // a soft limit (a count before the insert): Submits arriving in the same moment can take it a few over, which only lengthens the wait
    if ((await Submission.countDocuments({ status: 'queued' })) >= maxWaiting) {
      res.set('Retry-After', String(BUSY_RETRY_AFTER))
      return res.status(503).json({ error: 'judge_busy' })
    }
    const key = String(userId)
    const wait = Math.max(perMinute.check(key), perDay.check(key))
    if (wait) return tooMany(res, wait)

    let row
    try {
      row = await Submission.create({ userId, problem: slug, clientId: client, status: 'queued', pending: true, canvas: checkedCanvas.text, files: checkedFiles.text, fromSolution: fromSolution || matchesSolution(slug, checkedCanvas.text, checkedFiles.text), ...(phase && { phase }), createdAt: new Date(now()) })
    } catch (err) {
      if (!err || err.code !== 11000) throw err
      // which unique index lost tells what happened: (userId, clientId) means a retry of this very request raced the first one; userId alone is the pending index
      if (err.keyPattern && err.keyPattern.clientId) {
        const raced = await Submission.findOne({ userId, clientId: client }, { problem: 1, status: 1 }).lean()
        if (raced) return sameClient(res, raced, slug)
      }
      return pendingRefusal(res)
    }
    // the quota is used only now that a row exists
    perMinute.record(key)
    perDay.record(key)

    // the account may have been deleted while this ran (it passed sign-in before the delete committed): the same post-write guard as the saves removes the row and says signed out
    if (await signedOutAfterWrite(userId, () => Submission.deleteOne({ _id: row._id }))) return res.status(401).json({ error: 'Signed out' })
    // the history limit is housekeeping: its failure must not turn an accepted submission into an error
    try {
      await trim(userId, slug)
    } catch (err) {
      console.error(`Trimming submissions failed: ${err && err.name}`)
    }
    // judged in the background: no request waits for the queue (JUDGE.md 6.1), the page polls GET .../:id
    queue.kick().catch(() => {})
    res.status(202).json({ submission: { id: String(row._id), status: 'queued' } })
  }

  // newest first, at most 50 (the most a reader can have on one problem); queued and running rows are in it with a null verdict, so the page shows the one in flight
  const listSubmissions = async (req, res) => {
    const rows = await Submission.find(
      { userId: req.user._id, problem: req.params.slug },
      { status: 1, verdict: 1, passed: 1, total: 1, hiddenPassed: 1, score: 1, createdAt: 1, solvedWithSolution: 1, phase: 1 },
    ).sort({ createdAt: -1 }).limit(MAX_PER_PROBLEM).lean()
    res.status(200).json({
      submissions: rows.map((r) => ({
        id: String(r._id), status: r.status, verdict: r.verdict ?? null, passed: r.passed ?? null, total: r.total ?? null, hiddenPassed: r.hiddenPassed ?? null, score: r.score ?? null, solvedWithSolution: r.solvedWithSolution === true, phase: r.phase ?? null, createdAt: r.createdAt,
      })),
    })
  }

  // One submission of the reader's own (the filter names the user and the problem, so another reader's id is a plain 404, not a hint that it exists).
  // The page polls this once a second, so a queued or running row costs one small read; only a done row reads the canvas, files and result.
  // WHY text splicing: the canvas, the files and the result are stored as JSON text, so the response is built around them without parsing (like the workspace)
  // `ms` is never read: it is for us only (JUDGE.md 9.2)
  const getSubmission = async (req, res) => {
    const { slug, id } = req.params
    if (!OBJECT_ID.test(id)) return res.status(404).json({ error: 'Submission not found' })
    const row = await Submission.findOne(
      { _id: id, userId: req.user._id, problem: slug },
      { status: 1, verdict: 1, passed: 1, total: 1, hiddenPassed: 1, score: 1, createdAt: 1, finishedAt: 1, solvedWithSolution: 1, phase: 1 },
    ).lean()
    if (!row) return res.status(404).json({ error: 'Submission not found' })
    if (row.status !== 'done') return res.status(200).json({ submission: { id: String(row._id), status: row.status, createdAt: row.createdAt } })
    const body = await Submission.findById(row._id, { canvas: 1, files: 1, result: 1 }).lean()
    // deleted between the two reads (an account deletion, or trimming)
    if (!body) return res.status(404).json({ error: 'Submission not found' })
    const head = JSON.stringify({
      id: String(row._id), status: 'done', verdict: row.verdict, passed: row.passed, total: row.total, hiddenPassed: row.hiddenPassed, score: row.score ?? null, solvedWithSolution: row.solvedWithSolution === true, phase: row.phase ?? null, createdAt: row.createdAt, finishedAt: row.finishedAt,
    })
    // `result` is a JSON object text (stage, message, results, ...): its braces come off so its fields sit beside the head's, flat for the page
    const inner = body.result ? body.result.slice(1, -1) : ''
    res.status(200).type('application/json').send(`{"submission":${head.slice(0, -1)}${inner ? `,${inner}` : ''},"canvas":${body.canvas},"files":${body.files}}}`)
  }

  return { requireJudge, postSubmission, listSubmissions, getSubmission }
}

module.exports = { createSubmissionController }
