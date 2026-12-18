// test helpers shared by the /v1/me test files, so the database and sign-in plumbing is written once
const { before, beforeEach, after } = require('node:test')
const path = require('path')
const mongoose = require('mongoose')
const { MongoMemoryServer } = require('mongodb-memory-server')
const createApp = require('../app')
const User = require('../models/User')
const Session = require('../models/Session')
const Workspace = require('../models/Workspace')
const Progress = require('../models/Progress')
const PendingDeletion = require('../models/PendingDeletion')
const Submission = require('../models/Submission')
const ProblemStat = require('../models/ProblemStat')
const UserActivity = require('../models/UserActivity')
const { readProblemStats, readProblemStat } = require('../services/finalStats')
const { TERMS_VERSION } = require('../config')
const { loadArticles } = require('../services/articleStore')
const { loadProblems } = require('../services/problemStore')
const { loadComponents } = require('../services/componentStore')

const contentRoot = path.join(__dirname, '..', '..', 'content')
// the real content is the fixture, so a bad committed file fails these tests too
const store = loadArticles(path.join(contentRoot, 'articles'))
const problemStore = loadProblems(path.join(contentRoot, 'problems'), store)
// the canvas validator checks every node against these ids, so the real file is the fixture here too
const componentStore = loadComponents(path.join(contentRoot, 'components.json'))

// the one origin the frontend is served from in these tests; /v1/me writes must send exactly this
const ORIGIN = 'http://localhost:5173'

// no network in tests: any credential "good-<n>" is a verified Google user, so a test can sign in two different people
const verifyToken = async (credential) => {
  if (!credential.startsWith('good')) throw new Error('bad token')
  return { sub: `g-${credential}`, email: `${credential}@example.com`, email_verified: true, name: credential }
}

// starts an in-memory MongoDB for the file and empties every collection before each test, so no test depends on another's leftovers
// returns the servers list so the file can close the HTTP servers it started
const useDatabase = () => {
  let mongod
  const servers = []
  before(async () => {
    mongod = await MongoMemoryServer.create()
    await mongoose.connect(mongod.getUri())
    // indexes are built before the first test so the unique-key behaviour (409, one tick per slug, one user per googleSub) is really in force
    await Promise.all([User.init(), Session.init(), Workspace.init(), Progress.init(), PendingDeletion.init(), Submission.init(), ProblemStat.init(), UserActivity.init()])
  })
  beforeEach(async () => {
    await Promise.all([Session.deleteMany({}), User.deleteMany({}), Workspace.deleteMany({}), Progress.deleteMany({}), PendingDeletion.deleteMany({}), Submission.deleteMany({}), ProblemStat.deleteMany({}), UserActivity.deleteMany({})])
  })
  after(async () => {
    servers.forEach((s) => s.close())
    await mongoose.disconnect()
    await mongod.stop()
  })
  return servers
}

// each test gets its own app (own rate-limit memory) on a free port; clientOrigin defaults to ORIGIN so writes can pass the origin check
const serveApp = async (servers, options = {}) => {
  const app = createApp({
    store, problemStore, componentStore, problemStats: { readAll: readProblemStats, readOne: readProblemStat }, verifyToken, sessionSecret: 'test-secret', googleClientId: 'client-123.apps.example', clientOrigin: ORIGIN, quiet: true, ...options,
  })
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  servers.push(server)
  return `http://127.0.0.1:${server.address().port}`
}

// signs in and returns the Cookie header value a browser would send back
const signIn = async (url, credential = 'good') => {
  const res = await fetch(`${url}/v1/auth/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
    body: JSON.stringify({ credential, termsAccepted: TERMS_VERSION }),
  })
  return res.headers.get('set-cookie').split(';')[0]
}

// one request helper so every test sends the cookie and Origin a real page would; pass origin: null to leave Origin out
const call = (url, method, route, { cookie, body, origin = ORIGIN, raw } = {}) =>
  fetch(`${url}/v1/me${route}`, {
    method,
    headers: {
      ...(body !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie && { Cookie: cookie }),
      ...(origin && { Origin: origin }),
    },
    ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}),
  })

module.exports = { ORIGIN, store, problemStore, componentStore, useDatabase, serveApp, signIn, call }
