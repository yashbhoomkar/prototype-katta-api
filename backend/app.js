// app: builds the Express app from its dependencies (so tests can inject fakes)
const express = require('express')
const cors = require('cors')
const cookieParser = require('cookie-parser')
const logger = require('./middleware/logger')
const { createRequireAuth } = require('./middleware/requireAuth')
const helloWorldRoutes = require('./routes/helloWorld')
const createArticleRoutes = require('./routes/articles')
const createAuthRoutes = require('./routes/auth')

// verifyToken: (credential) => Google payload, or throws
const createApp = ({ store, verifyToken, jwtSecret, clientOrigin, signinRequired = false, secureCookie = false, quiet = false }) => {
  const app = express()
  const requireAuth = createRequireAuth(jwtSecret)

  app.use(cors({ origin: clientOrigin || false, credentials: true }))
  app.use(express.json())
  app.use(cookieParser())
  if (!quiet) app.use(logger)

  app.use('/hello-world', helloWorldRoutes)
  app.use('/auth', createAuthRoutes({ verifyToken, jwtSecret, secureCookie }, requireAuth))
  app.use('/articles', createArticleRoutes(store, signinRequired ? [requireAuth] : []))

  app.use((req, res) => res.status(404).json({ error: 'Not found' }))

  // last stop for thrown errors: log it, never send the stack to the client
  app.use((err, req, res, next) => {
    console.error(err)
    res.status(err.status || 500).json({ error: err.expose ? err.message : 'Something went wrong' })
  })

  return app
}

module.exports = createApp
