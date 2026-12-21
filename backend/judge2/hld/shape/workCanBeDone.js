'use strict'
// H-G03. Why this rule exists: the problem's "work per request" needs kinds of part (a database for a lookup, a queue for a
// message). A server that cannot reach one of them cannot do its work, whatever the load. Which kinds an endpoint needs comes
// from the roles in its DeclaredCosts rows (hld.yaml), so the rule knows no problem by name. Each server that serves the
// endpoint is checked, not just one of them: the costs step would quietly give a server with no store zero database work,
// which would make a half-built design look cheaper than it is.
const { costRowsFor } = require('../load')
const { OPTIONAL_ROLES } = require('../costs')
const { servingWithCalls } = require('./graph')

// Why words for the roles: the reader draws kinds of part, not "roles", so the message names what to add
const ROLE_WORDS = Object.freeze({
  db: 'a database (a durable store)',
  queue: 'a queue',
  topic: 'a topic',
  stream: 'an event stream',
  object_store: 'an object store',
  search: 'a search engine',
  worker: 'a worker',
  function: 'a function',
  external: 'an outside service',
})

module.exports = {
  id: 'H-G03',
  title: 'The work can be done',
  why: 'Each server must reach the kinds of part its work needs: a store for reads and writes, a durable store for writes that must survive, a queue or topic for work done later.',
  severity: 'error',
  check(design, spec, derived) {
    const findings = []
    for (const ep of spec.endpoints) {
      // a cache or CDN is an improvement, never a need (the costs step treats them the same way); `server` is the serving part itself
      const needed = [...new Set(costRowsFor(spec, ep.key).map((r) => r.role))].filter((r) => r !== 'server' && !OPTIONAL_ROLES.has(r))
      if (needed.length === 0) continue
      const serving = servingWithCalls(design, derived.paths, ep.key)
      for (const role of needed) {
        const lacking = serving.filter((s) => !s.calls.some((c) => c.role === role)).map((s) => s.part.id)
        if (lacking.length === 0) continue
        findings.push({
          code: 'role_missing',
          endpoint: ep.key,
          role,
          parts: lacking,
          message: `${ep.key} needs ${ROLE_WORDS[role] ?? role}, but ${lacking.join(', ')} ${lacking.length === 1 ? 'does' : 'do'} not reach one.`,
        })
      }
    }
    return findings
  },
}
