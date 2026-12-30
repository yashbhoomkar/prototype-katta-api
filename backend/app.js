// app: builds the Express app from its dependencies (so tests can inject fakes)
const express = require('express')
const cors = require('cors')
const cookieParser = require('cookie-parser')
const logger = require('./middleware/logger')
const { createRequireAuth, createOptionalAuth, sessionCookieOptions } = require('./middleware/requireAuth')
const { originsOf } = require('./middleware/writeGuards')
const createArticleRoutes = require('./routes/articles')
const createProblemRoutes = require('./routes/problems')
const createAuthRoutes = require('./routes/auth')
const createMeRoutes = require('./routes/me')
const createSiteRoutes = require('./routes/site')
const createComponentRoutes = require('./routes/components')
const createHldPriceRoutes = require('./routes/hldPrices')
const createSimulateRoutes = require('./routes/simulate')
const { createRunnerReachability } = require('./services/runnerClient')
const { createHldSubmitRoutes } = require('./judge2/hld/submit')
const { createLldSubmitRoutes } = require('./judge2/lld/submit')
const { createContestRoutes } = require('./contest')
const { createEngineRoutes } = require('./engine')

// createApp takes its dependencies so tests can inject a fake verifier instead of calling Google
// verifyToken: (credential) => Google payload, or throws
// meWriteLimit is writes per minute per user under /v1/me; an option so a test can set a small one
// simulateLimit is runs per minute per IP on POST /v1/simulate (default 60); an option for the same reason
// solutionStore is the loaded reference solutions (services/solutionStore.js); an option so older tests that build apps without content still work
// judgeSockets are the judge-runner sockets /health probes (the LLD judge's Submit runs there); without them /health says nothing about a judge
// hldSubmit is { controller } of judge2/hld/submit (the HLD judge's own Submit); an option for the same reason: apps built without it (older tests, previews) simply have no Submit for HLD
// lldSubmit is { controller } of judge2/lld/submit (the LLD judge's own Submit), optional for the same reason
// contests is what contest/index.js builds; only with CONTESTS=1, so without it there is no /v1/contests at all (hidden until the owner's go)
// hldPrices is { json, etag } of services/hldPriceStore.js, the HLD judge's price table behind GET /v1/hld/prices; an option for the same reason: apps built without it have no such route
// now is an injectable clock (default Date.now) for the routes whose answer depends on today's date, so a test pins the day instead of racing midnight
// problemStats is { readAll, readOne } of services/finalStats.js, the submission counters behind the acceptance column; an option so apps built without a database (older tests) still serve problems
// testUser is the fixed test account (services/testUser.js) that signed-in-only routes run as when the deployment has AUTH_DISABLED=renovate; null (the default, and what production and the prototype get) keeps Google sign-in required
// trustProxy is Express's `trust proxy` setting (see below)
// engineRuns is the queue of the new judge (engine/runs.js); without it there is no /v1/engine
const createApp = ({ engineRuns, engineLimits, store, problemStore, siteStore, componentStore, solutionStore, judgeSockets, hldSubmit, lldSubmit, contests, hldPrices, problemStats, verifyToken, googleClientId, sessionSecret, clientOrigin, signinRequired = false, testUser = null, secureCookie = false, quiet = false, release = '', meWriteLimit, simulateLimit, trustProxy = 'loopback', now }) => {
  const app = express()
  // WHY: in production nginx (on this same host) forwards every request, so without this req.ip would be 127.0.0.1 for everybody and the
  // per-IP limiter on /v1/simulate would be one shared bucket; 'loopback' trusts X-Forwarded-For only when the connection comes from this
  // machine, so a visitor who reaches the app any other way cannot forge their own address; nginx must send X-Forwarded-For (ops/DEPLOY.md)
  app.set('trust proxy', trustProxy)
  // built once here so every route shares one guard bound to the same secret
  const requireAuth = createRequireAuth(sessionSecret, secureCookie, testUser)

  // global middleware: allow only our own frontend origin (false = none) and let it send the session cookie
  // strip trailing slashes once so a 'https://x.cc/' env value matches the browser's 'https://x.cc' in both the CORS header and the Origin guard
  // one address is always named, as before; with several the answer names the caller's own, if it is one of them
  const origins = originsOf(clientOrigin)
  const origin = origins.length > 1 ? origins : origins[0]
  // exposedHeaders because Retry-After is not a CORS-safelisted response header: without it a cross-origin frontend can't read the
  // limiter's backoff hint on a 429 and would have to guess how long to wait
  app.use(cors({ origin: origin || false, credentials: true, exposedHeaders: ['Retry-After'] }))
  // the default 100 KB body limit for every route except the three workspace saves, the two Submits (also inside a contest), the C++ compile and the simulate run, which set their own limits (routes/me.js,
  // routes/simulate.js); this parser must skip them, or it would reject a 150 KB answer with 413 before that route's parser (and sign-in, or the
  // simulate limiter) ever ran. The old judge's submissions path stays skipped too, so a late POST of a large design gets the plain 404 without its body being read
  const parseJson = express.json()
  // the i flag because Express routing ignores case, so /V1/ME/problems/x/WorkSpace/Canvas reaches the route and must skip this parser too
  const OWN_PARSER_PATH = /^\/v1\/(me\/problems\/[^/]+\/(workspace\/(canvas|answer|files|filesCpp)|submissions|hld\/submissions|lld\/submissions)|problems\/[^/]+\/lld\/compile|simulate|contests\/[^/]+\/problems\/[^/]+\/(hld|lld))\/?$/i
  app.use((req, res, next) => (OWN_PARSER_PATH.test(req.path) ? next() : parseJson(req, res, next)))
  app.use(cookieParser())
  if (!quiet) app.use(logger)

  // health check for the deploy and rollback (unprefixed, see /v1 below): public, no database call, so it only says the process is up with its articles loaded;
  // release (the deployed folder name) lets the deploy confirm the new version, not the old one, is answering
  // judge says whether the API can actually reach its runners (the deploy requires reachable == runners): a connect-and-close per socket, cached for a few seconds
  // (services/runnerClient.js), so it still makes no database call and never takes longer than the probe timeout
  const judgeReachability = judgeSockets && judgeSockets.length ? createRunnerReachability(judgeSockets) : null
  app.get('/health', async (req, res) => {
    const judge = judgeReachability ? await judgeReachability() : null
    res.json({ status: 'ok', articles: store.list.length, ...(release && { release }), ...(judge && { judge }) })
  })

  // every API route lives under /v1 (API-DESIGN rule 1), so a breaking change can later live beside it as /v2
  // /health stays above, at the root, on purpose: it is infrastructure, not the API, and the deploy workflow curls it
  const v1 = express.Router()
  // routes are mounted per feature; articles are gated only when sign-in is required
  // site config is public and loaded first by the frontend; skipped when no store is injected (older tests build apps without one)
  if (siteStore) v1.use('/site', createSiteRoutes(siteStore))
  // the components list is public like the site config: the canvas sidebar loads it before anyone signs in
  if (componentStore) v1.use('/components', createComponentRoutes(componentStore))
  // the HLD price table is public too (the meter above the canvas loads it before sign-in); it sits beside, not under, /me: it holds no reader's data
  if (hldPrices) v1.use('/hld/prices', createHldPriceRoutes(hldPrices))
  // the run is public too (a signed-out reader can press Run), with its own per-IP limiter instead of the per-user write limiter
  if (componentStore) v1.use('/simulate', createSimulateRoutes({ lookup: componentStore.lookup, limit: simulateLimit }))
  v1.use('/auth', createAuthRoutes({ verifyToken, sessionSecret, secureCookie, googleClientId, signinRequired, clientOrigin }, requireAuth))
  // /me acts on the signed-in user's own account; same cookie options as sign-in so deleting clears the real cookie
  // it also needs the content stores (to refuse unknown slugs) and clientOrigin (its writes must come from our frontend)
  v1.use('/me', createMeRoutes({
    cookieOptions: sessionCookieOptions(secureCookie), sessionSecret, clientOrigin, writeLimit: meWriteLimit, articleStore: store, problemStore, componentStore, solutionStore, judgeSockets, hldSubmit, lldSubmit, now,
  }, requireAuth))
  // Submit for HLD is the HLD judge's own route (21 section 8: its own Submit route and storage); it sits under /me and shares only the
  // app's guards. Mounted after the /me router above, whose routes carry their guards one by one, so a path it does not own falls through to here and then to the 404
  if (hldSubmit) v1.use('/me', createHldSubmitRoutes({ clientOrigin, writeLimit: meWriteLimit }, requireAuth, hldSubmit.controller))
  // Submit for LLD, likewise the LLD judge's own route and storage; reader code runs on the judge-runner, never in this process
  if (lldSubmit) v1.use('/me', createLldSubmitRoutes({ clientOrigin, writeLimit: meWriteLimit }, requireAuth, lldSubmit.controller))
  // which languages an LLD may be written in, and the compile a Run in C++ needs: public, as Run is
  if (lldSubmit && lldSubmit.compileRoutes) v1.use('/', lldSubmit.compileRoutes({ optionalAuth: createOptionalAuth(sessionSecret, secureCookie, testUser) }))
  // contests: public pages that also know a signed-in reader, plus writes behind the same guards as /me
  if (contests) v1.use('/contests', createContestRoutes({ clientOrigin, writeLimit: meWriteLimit }, requireAuth, createOptionalAuth(sessionSecret, secureCookie, testUser), contests.controller, contests.submit))
  // the new judge: takes a drawing and answers with an id, because a run takes longer than one request may
  if (engineRuns) v1.use('/engine', createEngineRoutes({ runs: engineRuns, clientOrigin, ...engineLimits }))
  // paid articles are previews for a signed-out reader only when sign-in is required; free ones are always whole
  v1.use('/articles', createArticleRoutes(store, signinRequired ? createOptionalAuth(sessionSecret, secureCookie, testUser) : null))
  // problems are public: the site is free, so reading never needs sign-in; only a problem's solution needs it
  v1.use('/problems', createProblemRoutes(problemStore, problemStats, solutionStore, requireAuth))
  app.use('/v1', v1)

  // anything unmatched gets a JSON 404, so clients never see Express's HTML page
  app.use((req, res) => res.status(404).json({ error: 'Not found' }))

  // last stop for thrown errors: log it, never send the stack to the client; only errors marked expose may show their message
  app.use((err, req, res, next) => {
    // WHY: body-parser attaches the raw request body (here a Google ID token) to its errors, so it must never be logged;
    // client errors (expose set, like bad JSON) log only their type and status, others log the stack with body removed
    if (err.expose) console.error(`Client error: ${err.type || 'unknown'} ${err.status}`)
    else {
      delete err.body
      console.error(err)
    }
    res.status(err.status || 500).json({ error: err.expose ? err.message : 'Something went wrong' })
  })

  return app
}

module.exports = createApp
