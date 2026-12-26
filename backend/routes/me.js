// routes: decide which URL goes to which controller
const express = require('express')
const { createMeController } = require('../controllers/meController')
const { createWorkspaceController } = require('../controllers/workspaceController')
const { createProgressController } = require('../controllers/progressController')
const { listSubmissions, getSubmission } = require('../controllers/submissionController')
const { createProfileController } = require('../controllers/profileController')
const { createMarksNotesController } = require('../controllers/marksNotesController')
const { CANVAS_BODY_LIMIT, ANSWER_BODY_LIMIT, FILES_BODY_LIMIT } = require('../models/Workspace')
const { noStore, createRequireOrigin, createWriteLimiter } = require('../middleware/writeGuards')

// every route here acts on the caller's own account, so every route carries the guards
// hldSubmit and lldSubmit are the two judges' Submit (mounted by app.js); here they only say which pass marks the progress reads carry
// now is an option so a test can pin today's date
const createMeRoutes = ({ cookieOptions, sessionSecret, clientOrigin, writeLimit, articleStore, problemStore, componentStore, hldSubmit, lldSubmit, now }, requireAuth) => {
  // all three stores are required: without them the first progress or workspace request would die with a TypeError (a 500 on a user's
  // request), so a wiring mistake is made to fail when the app is built, at startup or in a test
  if (!articleStore || !problemStore || !componentStore) throw new Error('createMeRoutes needs articleStore, problemStore and componentStore')
  const { deleteMe } = createMeController({ cookieOptions, sessionSecret })
  const { requireProblem, requireSlugShape, getWorkspace, putCanvas, putAnswer, putFiles, putFilesCpp, deleteWorkspace } = createWorkspaceController(problemStore, componentStore.lookup)
  const { getProgress, getProblemStatus, putArticle, putProblem, deleteProgress } = createProgressController({ articleStore, problemStore, withHldPassed: !!hldSubmit, withLldPassed: !!lldSubmit })
  const router = express.Router()

  // order matters: no-store first so even refusals are uncacheable; origin before auth because it is a free header
  // compare (a forged cross-site write never costs a session lookup); the limiter after auth because it keys on the user
  // the guards are passed to each defined route, not mounted with router.use, so a path that is not a route falls through to the
  // app's JSON 404 instead of answering 401 or 403 (which would hide a typo and wrongly suggest the path exists)
  const guards = [noStore, createRequireOrigin(clientOrigin), requireAuth, createWriteLimiter({ limit: writeLimit })]

  router.delete('/', ...guards, deleteMe)

  // the profile page's reads; always mounted (an app without a judge just has no submissions, so they answer zeros) and read-only, so no Origin-bound write rules apply beyond the shared guards
  const { getActivity, getProfileStats } = createProfileController({ problemStore, now })
  router.get('/activity', ...guards, getActivity)
  router.get('/profile-stats', ...guards, getProfileStats)

  router.get('/progress', ...guards, getProgress)
  // the problem page's single tick, so it needs one small read instead of the whole progress map
  router.get('/progress/problems/:slug', ...guards, getProblemStatus)
  // the literal kinds come before the generic delete so each has its own status rules
  router.put('/progress/articles/:slug', ...guards, putArticle)
  router.put('/progress/problems/:slug', ...guards, putProblem)
  router.delete('/progress/:kind/:slug', ...guards, deleteProgress)

  // bookmarks and notes: a new mark needs a real problem, but removing one (and clearing a note) needs only a slug-shaped name,
  // so a reader can still clear what they saved on a problem later removed from the content
  const { getMarks, putMark, deleteMark, getNotes, putNote } = createMarksNotesController(problemStore)
  router.get('/marks', ...guards, getMarks)
  router.put('/marks/:slug', ...guards, requireProblem, putMark)
  router.delete('/marks/:slug', ...guards, requireSlugShape, deleteMark)
  router.get('/notes', ...guards, getNotes)
  // app.js's default 100 KB parser is enough for the longest note (see models/Note.js)
  router.put('/notes/:slug', ...guards, requireSlugShape, putNote)

  // the three halves are saved by separate routes so dragging a part never resends the answer or the code, and typing never conflicts with the canvas
  // each has its own body limit, computed from the half's own maximum (see models/Workspace.js), so neither can fall behind its constants
  // they are route-level parsers so they only run after sign-in, the Origin check and the slug check, and app.js skips the default parser for these paths
  const canvasBody = express.json({ limit: CANVAS_BODY_LIMIT })
  const answerBody = express.json({ limit: ANSWER_BODY_LIMIT })
  const filesBody = express.json({ limit: FILES_BODY_LIMIT })
  router.get('/problems/:slug/workspace', ...guards, requireProblem, getWorkspace)
  router.put('/problems/:slug/workspace/canvas', ...guards, requireProblem, canvasBody, putCanvas)
  router.put('/problems/:slug/workspace/answer', ...guards, requireProblem, answerBody, putAnswer)
  router.put('/problems/:slug/workspace/files', ...guards, requireProblem, filesBody, putFiles)
  // the C++ draft of the same design, beside the Python one
  router.put('/problems/:slug/workspace/filesCpp', ...guards, requireProblem, filesBody, putFilesCpp)
  // delete needs only a slug-shaped name, not a current problem: a reader must be able to remove the saved work for a problem
  // that was later removed from the content, or that data could never be deleted (account deletion is the only other way)
  router.delete('/problems/:slug/workspace', ...guards, requireSlugShape, deleteWorkspace)

  // the old judge's past Submits stay readable (a POST here is no route, so the app's JSON 404 answers it). Only the slug's shape is checked: the rows are the
  // reader's own, whatever has happened to the problem since
  router.get('/problems/:slug/submissions', ...guards, requireSlugShape, listSubmissions)
  router.get('/problems/:slug/submissions/:id', ...guards, requireSlugShape, getSubmission)

  return router
}

module.exports = createMeRoutes
