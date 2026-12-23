// controller: the signed-in reader's past Submits to the old judge of one problem, read only: the list and one row. The old judge is gone, so there is no POST.
// Used by routes/me.js (GET /v1/me/problems/:slug/submissions and .../:id); the database side is repositories/submissionRepo.js.
const repo = require('../repositories/submissionRepo')

// a submission id in the URL must look like a Mongo ObjectId, so a bad one is a 404 and never reaches the database as a CastError (a 500)
const OBJECT_ID = /^[0-9a-f]{24}$/i

// newest first, at most 50 (the most a reader can have on one problem); a row that never finished is in it with a null verdict
const listSubmissions = async (req, res) => {
  const rows = await repo.listHeads(req.user._id, req.params.slug)
  res.status(200).json({
    submissions: rows.map((r) => ({
      id: String(r._id), status: r.status, verdict: r.verdict ?? null, passed: r.passed ?? null, total: r.total ?? null, hiddenPassed: r.hiddenPassed ?? null, score: r.score ?? null, solvedWithSolution: r.solvedWithSolution === true, phase: r.phase ?? null, createdAt: r.createdAt,
    })),
  })
}

// One submission of the reader's own (the filter names the user and the problem, so another reader's id is a plain 404, not a hint that it exists).
// A row that never finished costs one small read; only a done row reads the canvas, files and result.
// WHY text splicing: the canvas, the files and the result are stored as JSON text, so the response is built around them without parsing (like the workspace)
// `ms` is never read: it is for us only (JUDGE.md 9.2)
const getSubmission = async (req, res) => {
  const { slug, id } = req.params
  if (!OBJECT_ID.test(id)) return res.status(404).json({ error: 'Submission not found' })
  const row = await repo.findHead(id, req.user._id, slug)
  if (!row) return res.status(404).json({ error: 'Submission not found' })
  if (row.status !== 'done') return res.status(200).json({ submission: { id: String(row._id), status: row.status, createdAt: row.createdAt } })
  const body = await repo.findBody(row._id)
  // deleted between the two reads (an account deletion)
  if (!body) return res.status(404).json({ error: 'Submission not found' })
  const head = JSON.stringify({
    id: String(row._id), status: 'done', verdict: row.verdict, passed: row.passed, total: row.total, hiddenPassed: row.hiddenPassed, score: row.score ?? null, solvedWithSolution: row.solvedWithSolution === true, phase: row.phase ?? null, createdAt: row.createdAt, finishedAt: row.finishedAt,
  })
  // `result` is a JSON object text (stage, message, results, ...): its braces come off so its fields sit beside the head's, flat for the page
  const inner = body.result ? body.result.slice(1, -1) : ''
  res.status(200).type('application/json').send(`{"submission":${head.slice(0, -1)}${inner ? `,${inner}` : ''},"canvas":${body.canvas},"files":${body.files}}}`)
}

module.exports = { listSubmissions, getSubmission }
