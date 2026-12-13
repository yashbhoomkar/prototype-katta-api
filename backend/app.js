// app: builds the Express app from its dependencies (so tests can inject fakes)
const express = require('express')
const cors = require('cors')
const cookieParser = require('cookie-parser')
const logger = require('./middleware/logger')
const { createRequireAuth, sessionCookieOptions } = require('./middleware/requireAuth')
const createArticleRoutes = require('./routes/articles')
const createProblemRoutes = require('./routes/problems')
const createAuthRoutes = require('./routes/auth')
const createMeRoutes = require('./routes/me')
const createSiteRoutes = require('./routes/site')

// createApp takes its dependencies so tests can inject a fake verifier instead of calling Google
// verifyToken: (credential) => Google payload, or throws
const createApp = ({ store, problemStore, siteStore, verifyToken, googleClientId, sessionSecret, clientOrigin, signinRequired = false, secureCookie = false, quiet = false, release = '' }) => {
  const app = express()
  // built once here so every route shares one guard bound to the same secret
  const requireAuth = createRequireAuth(sessionSecret, secureCookie)

  // global middleware: allow only our own frontend origin (false = none) and let it send the session cookie
  app.use(cors({ origin: clientOrigin || false, credentials: true }))
  app.use(express.json())
  app.use(cookieParser())
  if (!quiet) app.use(logger)

  // health check for the deploy and rollback: public, no database call, so it only says the process is up with its articles loaded;
  // release (the deployed folder name) lets the deploy confirm the new version, not the old one, is answering
  app.get('/health', (req, res) => res.json({ status: 'ok', articles: store.list.length, ...(release && { release }) }))

  // routes are mounted per feature; articles are gated only when sign-in is required
  // site config is public and loaded first by the frontend; skipped when no store is injected (older tests build apps without one)
  if (siteStore) app.use('/site', createSiteRoutes(siteStore))
  app.use('/auth', createAuthRoutes({ verifyToken, sessionSecret, secureCookie, googleClientId, signinRequired }, requireAuth))
  // /me acts on the signed-in user's own account; same cookie options as sign-in so deleting clears the real cookie
  app.use('/me', createMeRoutes({ cookieOptions: sessionCookieOptions(secureCookie), sessionSecret }, requireAuth))
  app.use('/articles', createArticleRoutes(store, signinRequired ? [requireAuth] : []))
  // problems are always public: the site is free, so reading never needs sign-in
  app.use('/problems', createProblemRoutes(problemStore))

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
