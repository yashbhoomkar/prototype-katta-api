// server: loads env, connects the database, loads the articles, listens
require('dotenv').config()
const path = require('path')
const mongoose = require('mongoose')
const { OAuth2Client } = require('google-auth-library')
const createApp = require('./app')
const { loadArticles } = require('./services/articleStore')
const { loadProblems } = require('./services/problemStore')
const { loadSite } = require('./services/siteStore')
const { loadComponents } = require('./services/componentStore')
const { loadSolutions } = require('./services/solutionStore')
const { checkCrossRefs } = require('./services/crossRefs')
const User = require('./models/User')
const Session = require('./models/Session')
const Workspace = require('./models/Workspace')
const Progress = require('./models/Progress')
const Mark = require('./models/Mark')
const Note = require('./models/Note')
const PendingDeletion = require('./models/PendingDeletion')
const Submission = require('./models/Submission')
const ProblemStat = require('./models/ProblemStat')
const UserActivity = require('./models/UserActivity')
const { readProblemStats, readProblemStat } = require('./services/finalStats')
const { retryPendingDeletions, onAccountDeleted } = require('./services/accountDeletion')
const { createHldSubmit, limits: hldLimits } = require('./judge2/hld/submit')
const { createNodeStore } = require('./judge2/hld/load/nodeStore')
const { loadHldPrices } = require('./services/hldPriceStore')
const HldSubmission = require('./judge2/hld/submit/model')
const { createLldSubmit, languagesOf, limits: lldLimits } = require('./judge2/lld/submit')
const lldRepo = require('./judge2/lld/submit/repo')
const { LldSubmission, LldPassed } = require('./judge2/lld/submit/model')
const { HldPassed } = require('./gates/hldPassed')
const { migrateOldWorkspaces, addFilesHalf } = require('./services/workspaceMigration')
const { createContests } = require('./contest')
const { createEngine } = require('./engine')
const { loadContests, contestPool, judgedIn } = require('./contest/files')
const { ContestDraw, ContestEntry, ContestSubmit } = require('./contest/model')
const { resolveContests, normaliseOrigins, parseTrustProxy, resolveAuthDisabled, AUTH_DISABLED_VALUE } = require('./config')
const { ensureTestUser } = require('./services/testUser')

// fail at startup naming the missing variable (never its value) so a bad deploy is obvious and no secret reaches the logs
// FRONTEND_ORIGIN is required because without it sign-in and every /v1/me write fail closed (403 bad_origin), so a deploy missing it
// would start fine and then refuse every reader; failing here makes the mistake obvious (the deploy workflow always sets it)
for (const name of ['GOOGLE_CLIENT_ID', 'SESSION_SECRET', 'MONGODB_URI', 'FRONTEND_ORIGIN']) {
  if (!process.env[name]) {
    console.error(`Missing required environment variable: ${name}`)
    process.exit(1)
  }
}

// normalised once here so the CORS header and the Origin guard both get the exact form a browser sends; a value that can never match
// fails the start (naming the variable, never its value) instead of silently refusing every sign-in and write
let frontendOrigin
try {
  frontendOrigin = normaliseOrigins(process.env.FRONTEND_ORIGIN)
} catch (err) {
  console.error(err.message)
  process.exit(1)
}

// AUTH_DISABLED=renovate (set only by deploy-renovate.yml) makes signed-in-only routes run as the fixed test user; any other value, including a typo, leaves Google sign-in required
// the value of a misspelt setting is not printed, only that it was ignored
const authDisabled = resolveAuthDisabled(process.env)
if (process.env.AUTH_DISABLED && !authDisabled) console.warn(`AUTH_DISABLED is ignored: the only value that turns sign-in off is "${AUTH_DISABLED_VALUE}"`)

// start is async because the database connection must be up before we accept traffic
const start = async () => {
  // articles are files loaded at startup, not a database: benchmarked faster, and content is reviewed in git
  const contentDir = process.env.CONTENT_DIR || path.join(__dirname, '..', 'content', 'articles')
  const store = loadArticles(contentDir)
  console.log(`Loaded ${store.list.length} articles`)
  // problems are files too, for the same reasons; the env override lets tests and previews point elsewhere
  const problemsDir = process.env.PROBLEMS_DIR || path.join(__dirname, '..', 'content', 'problems')
  // the problems need the loaded articles to build their links (this is why the articles load first)
  const problemStore = loadProblems(problemsDir, store)
  console.log(`Loaded ${problemStore.list.length} problems`)
  // links between the two stores can only be checked once both have loaded
  checkCrossRefs(store, problemStore)
  // the site config is a file too; it needs both stores for its counts, so it loads last
  const siteFile = process.env.SITE_FILE || path.join(__dirname, '..', 'content', 'site.json')
  const siteStore = loadSite(siteFile, store, problemStore)
  // the components file is content too: it must load before the routes, because the canvas validator checks every saved node against its ids
  const componentsFile = process.env.COMPONENTS_FILE || path.join(__dirname, '..', 'content', 'components.json')
  const componentStore = loadComponents(componentsFile)
  console.log(`Loaded ${componentStore.lookup.size} components`)
  // solutions are content too, read once here and cached in memory; a bad file stops the start naming the file and the field
  const solutionsDir = process.env.SOLUTIONS_DIR || path.join(__dirname, '..', 'content', 'solutions')
  const solutionStore = loadSolutions(solutionsDir, problemStore, componentStore.lookup)
  console.log(`Loaded ${solutionStore.list.length} solutions`)

  // dbName is explicit so users land in the build's own database, whatever the URI path says
  await mongoose.connect(process.env.MONGODB_URI, { dbName: process.env.ACCOUNTS_DB || 'techkatta_v2' })

  // the 409 on a double first save, the one-tick-per-slug rule, one note per deletion, one user per Google account (googleSub) and one session per
  // token (tokenHash) all rest on these unique indexes, and Session's TTL index is what expires sessions, so wait for them before
  // taking traffic instead of trusting the background build to have finished
  await Promise.all([User.init(), Session.init(), Workspace.init(), Progress.init(), Mark.init(), Note.init(), PendingDeletion.init(), Submission.init(), ProblemStat.init(), UserActivity.init(), HldSubmission.init(), HldPassed.init(), LldSubmission.init(), LldPassed.init()])

  // after the indexes (the unique googleSub index backs the upsert); once here, not per request, and only on the deployment that asked for it
  const testUser = authDisabled ? await ensureTestUser() : null
  if (testUser) console.log('Sign-in is off (AUTH_DISABLED): signed-in-only routes run as the test user')

  // rows saved before the canvas/answer split would 500 on every read and save, so they are converted before traffic is taken;
  // after the indexes so the collection exists, and a failure stops the start (like the indexes) rather than serving broken rows; only the count is logged
  const migrated = await migrateOldWorkspaces()
  if (migrated) console.log(`Migrated ${migrated} old-format workspaces`)
  // rows saved before the judge have no files half, and a first files save at version 0 would not match them; after the first migration so a row it just converted gets one too
  const withFiles = await addFilesHalf()
  if (withFiles) console.log(`Added the files half to ${withFiles} workspaces`)

  // finish any account deletion that a crash or a database error left half done: once now, then hourly, so a failed delete
  // doesn't wait for the next restart; unref so the timer never keeps the process alive; only counts and error names are logged
  // minAgeMs: at startup nothing is running yet, so every note is a leftover and is finished at once (0); the hourly run keeps the
  // default 5 minutes so it can't race a deletion that a live request started a moment ago
  const retryDeletions = async (minAgeMs) => {
    try {
      const done = await retryPendingDeletions({ minAgeMs })
      // only finished and abandoned are logged (each deletion once); `swept` repeats hourly through the grace period and would be noise
      if (done.finished || done.abandoned) console.log(`Pending account deletions: ${done.finished} finished, ${done.abandoned} abandoned`)
    } catch (err) {
      console.error(`Pending account deletion retry failed: ${err && err.name}`)
    }
  }
  await retryDeletions(0)
  setInterval(() => retryDeletions(), 60 * 60 * 1000).unref()

  // The judge-runner instances (one Unix socket each): the LLD judge's Submit hands its jobs to them and /health probes them.
  // JUDGE_WORKERS is how many instances run (default 1 on a single-CPU VPS, at most 2); JUDGE_SOCKET_DIR is where systemd makes their sockets.
  const workers = Math.min(2, Math.max(1, parseInt(process.env.JUDGE_WORKERS, 10) || 1))
  const socketDir = process.env.JUDGE_SOCKET_DIR || '/run/judge-runner'
  const sockets = Array.from({ length: workers }, (_, i) => path.join(socketDir, String(i + 1), 'sock'))

  // Submit for HLD (21 section 11): the HLD judge's own route, queue and storage. Its ProblemStore reads the problems folder with the hidden tests, so it lives on the server only;
  // PROBLEMS2_DIR points elsewhere for previews and tests (the same habit as PROBLEMS_DIR), unset it reads content/problems2 next to the code; the vendor-to-block map comes from COMPONENTS_FILE (or content/components.json)
  const hldSubmit = createHldSubmit({ store: createNodeStore(process.env.PROBLEMS2_DIR || undefined, { componentsFile: process.env.COMPONENTS_FILE || undefined }), now: Date.now })

  // Submit for LLD: the LLD judge's own route, queue and storage. It runs on the judge-runner instances (a busy one answers `busy` and the job waits);
  // its problem files (hidden tests included) are read on the server from the same folder as the HLD judge's
  // LLD_LANGUAGES ("python,cpp") says which languages readers may use, JUDGE_COMPILER_SOCKET where the compile service listens; without
  // either there is Python only
  const lldSubmit = createLldSubmit({
    languages: languagesOf(process.env.LLD_LANGUAGES), compilerSocket: process.env.JUDGE_COMPILER_SOCKET || undefined,
    instances: sockets, root: process.env.PROBLEMS2_DIR || undefined, now: Date.now, blockOf: (kind) => componentStore.lookup.get(kind)?.block,
  })
  onAccountDeleted((userId) => lldSubmit.queue.cancelUser(userId))

  // contests (36-CONTEST-PLAN.md) exist only with CONTESTS=1. Only the files are read here: nothing is drawn before a contest's first request after its start
  let contests = null
  if (resolveContests(process.env)) {
    // the same folder the judges read, so "can be drawn" means "can be judged"; CONTESTS_DIR points elsewhere for previews and tests
    const pool = contestPool(problemStore, judgedIn(process.env.PROBLEMS2_DIR || path.join(__dirname, '..', 'content', 'problems2')))
    const loaded = loadContests(process.env.CONTESTS_DIR || path.join(__dirname, '..', 'content', 'contests'), pool)
    // one entry per reader, one holder per name and one draw per contest rest on these indexes, so they are built before traffic
    await Promise.all([ContestDraw.init(), ContestEntry.init(), ContestSubmit.init()])
    // a Submit inside a contest is the judges' own Submit (same queues, limits and tests)
    const judges = {
      hld: { submit: hldSubmit.controller.submit, bodyLimit: hldLimits.BODY_LIMIT },
      lld: { submit: lldSubmit.controller.submit, bodyLimit: lldLimits.BODY_LIMIT, problems: lldSubmit.problems, repo: lldRepo },
    }
    contests = createContests({ contests: loaded, pool, now: Date.now, judges })
    lldSubmit.queue.onEnd(contests.onLldEnd)
    console.log(`Loaded ${loaded.list.length} contests`)
  }

  // started only now, so runs an earlier process left behind also settle their contest rows
  await lldSubmit.queue.start()

  // the HLD judge's price tables (judge2/hld/prices/<cloud>.yaml) are read once here and checked like the content files, so a bad table stops the start
  const hldPrices = await loadHldPrices()
  console.log(`Loaded the HLD price tables (${Object.values(hldPrices.clouds).map((c) => `${c.table.cloud} read ${c.table.readOn}`).join(', ')})`)

  // verify ID tokens server-side with the audience set to our client id, so tokens minted for other apps are rejected
  const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID)
  const verifyToken = async (credential) => {
    const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: process.env.GOOGLE_CLIENT_ID })
    return ticket.getPayload()
  }

  // dependencies are passed in (not imported) so tests can inject a fake verifier
  const app = createApp({
    engineRuns: createEngine(process.env),
    store,
    problemStore,
    siteStore,
    componentStore,
    solutionStore,
    judgeSockets: sockets,
    hldSubmit,
    lldSubmit,
    contests,
    hldPrices,
    // the submission counters behind the acceptance column (one batched read for the list, one lookup for a detail)
    problemStats: { readAll: readProblemStats, readOne: readProblemStat },
    verifyToken,
    // public by design; /auth/config hands it to the frontend
    googleClientId: process.env.GOOGLE_CLIENT_ID,
    sessionSecret: process.env.SESSION_SECRET,
    clientOrigin: frontendOrigin,
    // sign-in is optional; articles are public during the free month
    signinRequired: process.env.SIGNIN_REQUIRED === '1',
    // null unless AUTH_DISABLED=renovate (see above)
    testUser,
    // Secure cookies need HTTPS, which local dev lacks, so only enforce it in production
    secureCookie: process.env.NODE_ENV === 'production',
    // set by the deploy to the release folder name so /health proves which version is serving
    release: process.env.RELEASE_NAME,
    // which proxy to believe for the client IP (the simulate limiter keys on it); default 'loopback' = nginx on this host
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  })

  const port = process.env.PORT || 4000
  // WHY: Express 5 passes listen errors (port in use) to this callback; without the exit the process would idle, serve nothing and still look started
  app.listen(port, (err) => {
    if (err) {
      console.error(err.message)
      process.exit(1)
    }
    console.log(`Listening on port ${port}`)
  })
}

// any startup failure (bad article, no database) exits non-zero so the deploy stops; only the message is logged, never a stack
start().catch((err) => {
  console.error(err.message)
  process.exit(1)
})
