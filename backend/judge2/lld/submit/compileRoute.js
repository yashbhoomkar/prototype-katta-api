'use strict'
// Why this file exists: which languages a design may be written in, and the compile a Run in the browser needs:
//   GET  /v1/lld/languages                   { languages: ['python', 'cpp'] }
//   POST /v1/problems/:slug/lld/compile      { language, files, parts } -> { ok, programs } or { ok: false, errors }
// The second needs no account, as Run needs none, so it has its own limits: a compile costs us a processor, a Run does not.
const express = require('express')
const { noStore } = require('../../../middleware/writeGuards')
const { createQuota, tooMany, ipKey } = require('../../../middleware/rateLimit')
const { checkFiles } = require('./input')
const { CompilerBusy } = require('./compiler')
const limits = require('./limits')

const COMPILED = /\.(cpp|h)$/

// languages: the ones switched on; compiler: submit/compiler.js, absent when none is installed; optionalAuth sets req.user when signed in
function createCompileRoutes({ languages, compiler, problems, optionalAuth, now, limit = {} }) {
  const on = Boolean(compiler) && languages.includes('cpp')
  const perMinute = createQuota({ limit: limit.perMinute ?? limits.COMPILES_PER_MINUTE, windowMs: limits.MINUTE_MS, now })
  const perHour = createQuota({ limit: limit.perHour ?? limits.COMPILES_PER_HOUR, windowMs: limits.HOUR_MS, now })

  const getLanguages = (req, res) => {
    // Why short: switching a language off must reach the pages soon
    res.set('Cache-Control', 'public, max-age=60')
    res.json({ languages: on ? languages : languages.filter((l) => l !== 'cpp') })
  }

  // Refused before the body is read
  const requireOn = (req, res, next) => {
    if (!on) return res.status(503).json({ error: 'language_off' })
    if (!problems.load(req.params.slug)) return res.status(404).json({ error: 'Problem not found' })
    next()
  }

  const postCompile = async (req, res) => {
    const { language, files: sent, parts } = req.body || {}
    if (language !== 'cpp') return res.status(400).json({ error: 'only cpp is compiled' })
    const upload = checkFiles(sent, 'cpp')
    if (upload.error) return res.status(400).json({ error: upload.error })
    // Why tables and settings are refused and not dropped: each change of them would look like a new compile
    if (!Object.keys(upload.files).every((n) => COMPILED.test(n))) return res.status(400).json({ error: 'only .cpp and .h files are compiled' })
    if (!Array.isArray(parts) || !parts.length || parts.length > limits.MAX_PARTS || !parts.every((p) => typeof p === 'string' && p.endsWith('.cpp') && Object.hasOwn(upload.files, p))) {
      return res.status(400).json({ error: 'parts must name .cpp files of this request' })
    }
    const key = req.user ? `user ${req.user._id}` : ipKey(req.ip)
    // Why the hour only without an account: many readers can share one address, and an account is the way out
    const quotas = req.user ? [perMinute] : [perMinute, perHour]
    const wait = Math.max(...quotas.map((q) => q.check(key)))
    // Why counted first and given back: two requests at once must not both see the last free place
    if (!wait) quotas.forEach((q) => q.record(key))
    let made
    try {
      // Why still asked when the limit is reached: what is in the cache costs nothing and stays free
      made = await compiler.compile({ files: upload.files, parts, ...(wait && { cachedOnly: true }) })
    } catch (err) {
      if (!wait) quotas.forEach((q) => q.forget(key))
      if (!(err instanceof CompilerBusy)) console.error(`Compiling failed: ${err && (err.code || err.message)}`)
      res.set('Retry-After', String(limits.COMPILER_RETRY_AFTER))
      return res.status(503).json({ error: 'compiler_busy' })
    }
    if (made.missing) return tooMany(res, wait)
    if (!wait && made.cached) quotas.forEach((q) => q.forget(key))
    return res.json(made.ok ? { ok: true, programs: made.programs } : { ok: false, errors: made.errors })
  }

  const router = express.Router()
  router.get('/lld/languages', getLanguages)
  router.post('/problems/:slug/lld/compile', noStore, requireOn, optionalAuth, express.json({ limit: limits.BODY_LIMIT }), postCompile)
  return router
}

module.exports = { createCompileRoutes }
