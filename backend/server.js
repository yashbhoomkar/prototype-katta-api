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
const { loadJudges } = require('./services/judgeStore')
const { checkCrossRefs } = require('./services/crossRefs')
const User = require('./models/User')
const Session = require('./models/Session')
const Workspace = require('./models/Workspace')
const Progress = require('./models/Progress')
const PendingDeletion = require('./models/PendingDeletion')
const { retryPendingDeletions } = require('./services/accountDeletion')
const { migrateOldWorkspaces, addFilesHalf } = require('./services/workspaceMigration')
const { normaliseOrigin, parseTrustProxy } = require('./config')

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
  frontendOrigin = normaliseOrigin(process.env.FRONTEND_ORIGIN)
} catch (err) {
  console.error(err.message)
  process.exit(1)
}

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
  // judge files are content too (one per problem, JUDGE.md 8); a bad one stops the start, naming the file and the field; they need the problems to exist
  const judgesDir = process.env.JUDGES_DIR || path.join(__dirname, '..', 'content', 'judges')
  const judgeStore = loadJudges(judgesDir, problemStore)
  console.log(`Loaded ${judgeStore.list.length} judges`)

  // dbName is explicit so users land in the build's own database, whatever the URI path says
  await mongoose.connect(process.env.MONGODB_URI, { dbName: process.env.ACCOUNTS_DB || 'techkatta_v2' })

  // the 409 on a double first save, the one-tick-per-slug rule, one note per deletion, one user per Google account (googleSub) and one session per
  // token (tokenHash) all rest on these unique indexes, and Session's TTL index is what expires sessions, so wait for them before
  // taking traffic instead of trusting the background build to have finished
  await Promise.all([User.init(), Session.init(), Workspace.init(), Progress.init(), PendingDeletion.init()])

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

  // verify ID tokens server-side with the audience set to our client id, so tokens minted for other apps are rejected
  const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID)
  const verifyToken = async (credential) => {
    const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: process.env.GOOGLE_CLIENT_ID })
    return ticket.getPayload()
  }

  // dependencies are passed in (not imported) so tests can inject a fake verifier
  const app = createApp({
    store,
    problemStore,
    siteStore,
    componentStore,
    judgeStore,
    verifyToken,
    // public by design; /auth/config hands it to the frontend
    googleClientId: process.env.GOOGLE_CLIENT_ID,
    sessionSecret: process.env.SESSION_SECRET,
    clientOrigin: frontendOrigin,
    // sign-in is optional; articles are public during the free month
    signinRequired: process.env.SIGNIN_REQUIRED === '1',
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
