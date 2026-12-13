// server: loads env, connects the database, loads the articles, listens
require('dotenv').config()
const path = require('path')
const mongoose = require('mongoose')
const { OAuth2Client } = require('google-auth-library')
const createApp = require('./app')
const { loadArticles } = require('./services/articleStore')

// fail at startup naming the variable (never its value)
for (const name of ['GOOGLE_CLIENT_ID', 'JWT_SECRET', 'MONGO_URI']) {
  if (!process.env[name]) {
    console.error(`Missing required environment variable: ${name}`)
    process.exit(1)
  }
}

const start = async () => {
  const contentDir = process.env.CONTENT_DIR || path.join(__dirname, '..', 'content', 'articles')
  const store = loadArticles(contentDir)
  console.log(`Loaded ${store.list.length} articles`)

  await mongoose.connect(process.env.MONGO_URI)

  const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID)
  const verifyToken = async (credential) => {
    const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: process.env.GOOGLE_CLIENT_ID })
    return ticket.getPayload()
  }

  const app = createApp({
    store,
    verifyToken,
    jwtSecret: process.env.JWT_SECRET,
    clientOrigin: process.env.CLIENT_ORIGIN,
    signinRequired: process.env.SIGNIN_REQUIRED === '1',
    secureCookie: process.env.NODE_ENV === 'production',
  })

  const port = process.env.PORT || 4000
  app.listen(port, () => console.log(`Listening on port ${port}`))
}

start().catch((err) => {
  console.error(err.message)
  process.exit(1)
})
