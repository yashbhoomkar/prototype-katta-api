// middleware: lets a request through only if it has a valid session cookie
const jwt = require('jsonwebtoken')
const User = require('../models/User')

const COOKIE_NAME = 'tk_session'

const createRequireAuth = (jwtSecret) => async (req, res, next) => {
  try {
    const token = req.cookies && req.cookies[COOKIE_NAME]
    if (!token) return res.status(401).json({ error: 'Signed out' })
    const { sub } = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] })
    const user = await User.findById(sub)
    if (!user) return res.status(401).json({ error: 'Signed out' })
    req.user = user
    next()
  } catch (err) {
    res.status(401).json({ error: 'Signed out' })
  }
}

module.exports = { createRequireAuth, COOKIE_NAME }
