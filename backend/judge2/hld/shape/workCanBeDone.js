'use strict'
// H-G03. Why this rule exists: the problem's "work per request" needs kinds of part (a database for a lookup, a queue for a
// message). A server that cannot reach one of them cannot do its work, whatever the load. Which kinds an endpoint needs comes
// from the roles in its DeclaredCosts rows (hld.yaml; a row's `or` roles do as well as its own), so the rule knows no problem by name. Each server that serves the
// endpoint is checked, not just one of them: the costs step would quietly give a server with no store zero database work,
// which would make a half-built design look cheaper than it is.
const { costRowsFor } = require('../load')
const { OPTIONAL_ROLES } = require('../costs')
const { servingWithCalls, splitAtQueues, arrowsFrom, READER_ROLES, splitsAtQueue } = require('./graph')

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
    const byId = new Map(design.parts.map((p) => [p.id, p]))
    // Why the same split as costs/: a database behind a worker does not serve the request, and the other way round
    const out = splitsAtQueue(spec, design) ? arrowsFrom(design) : null
    // parts are named by their label in messages; `parts` keeps the ids, for the screen to link to
    const labels = (ids) => ids.map((id) => byId.get(id).name).join(', ')
    const words = (choices) => choices.map((r) => ROLE_WORDS[r] ?? r).join(' or ')
    const does = (ids) => (ids.length === 1 ? 'does' : 'do')
    for (const ep of spec.endpoints) {
      // a cache or CDN is an improvement, never a need (the costs step treats them the same way); `server` is the serving part itself
      // one need per distinct list of choices (the row's role, then its `or` roles): keyed by the list, so a row that must have a
      // database is still asked for when another row of the same role would also take an object store
      const needed = new Map()
      for (const r of costRowsFor(spec, ep.key)) {
        if (r.role !== 'server' && !OPTIONAL_ROLES.has(r.role)) needed.set([r.later === true, r.role, ...r.or].join(), { choices: [r.role, ...r.or], later: r.later === true })
      }
      if (needed.size === 0) continue
      const pathParts = new Set(derived.paths.find((p) => p.endpoint === ep.key)?.nodes.map((n) => n.part))
      const serving = servingWithCalls(design, derived.paths, ep.key).map((s) => {
        const calls = s.calls.map((c) => c.id)
        const split = out ? splitAtQueues(design, byId, out, s.part.id, calls, pathParts) : { direct: calls, readers: [], behind: [], read: [] }
        return { id: s.part.id, ...split }
      })
      const has = (ids, choices) => ids.some((id) => choices.includes(byId.get(id).role))
      for (const { choices, later } of needed.values()) {
        const role = choices[0]
        const reader = later && choices.some((r) => READER_ROLES.has(r))
        // Why a server with no reader at all is not asked what its reader reaches: the missing reader is already the finding
        const lacks = (s) => (!later ? !has(s.direct, choices) : reader ? !has(s.readers, choices) : s.readers.length > 0 && !has([...s.behind, ...s.read], choices))
        const lacking = serving.filter(lacks)
        if (lacking.length === 0) continue
        const parts = lacking.map((s) => s.id)
        let message = `${ep.key} needs ${words(choices)}, but ${labels(parts)} ${does(parts)} not reach one.`
        if (reader) message = `${ep.key} needs ${words(choices)} behind ${labels(parts)}: one that reads a queue, topic or stream it writes to, and there is none.`
        else if (later) {
          const kinds = [...new Set(lacking.flatMap((s) => s.readers.map((id) => byId.get(id).role)))]
          message = `${ep.key}: the ${kinds.join(' and ')} behind ${labels(parts)} ${does(kinds)} not reach ${words(choices)}.`
        }
        findings.push({ code: 'role_missing', endpoint: ep.key, role, parts, message })
      }
    }
    return findings
  },
}
