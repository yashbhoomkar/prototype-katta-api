'use strict'
// H-G03. Why this rule exists: the problem's "work per request" must be doable by what each server can reach. A server that
// cannot keep the data, or reach the outside service it must call, cannot do its work, whatever the load. Each server that serves
// the endpoint is checked, not just one of them: the costs step would quietly give a server with no store zero database work,
// which would make a half-built design look cheaper than it is. What counts as "can do" is placement.js, the same as costs.
const { placeWork } = require('./placement')
const { servingWithCalls, arrowsFrom, splitsAtQueue } = require('./graph')

// Why words for the work and not for parts: a message says which requirement is missed, never what to draw
const WORK_WORDS = Object.freeze({
  db: 'keep or look up the data the request needs',
  queue: 'hand the work on to be done later',
  topic: 'hand the work on to be done later',
  stream: 'hand the work on to be done later',
  object_store: 'keep or fetch the files',
  search: 'search',
  worker: 'do the work that is left for later',
  function: 'do the work that is left for later',
  external: 'reach the outside service',
  realtime: 'push to the users who are connected',
  notification: 'send the message to the user',
  workflow: 'run the steps of the workflow',
  graph: 'keep or follow the relationships',
  timeseries: 'keep or query the measurements',
  vector: 'keep or search the vectors',
  file_store: 'keep or read the shared files',
  coordination: 'agree on a leader, a lock or a setting',
  identity: 'sign the user in or check who they are',
  secrets: 'keep or hand out a secret',
  model: 'get an answer from the model',
  monitoring: 'record metrics and logs',
  warehouse: 'keep or analyse the history',
  pipeline: 'work through the stream of records',
})

module.exports = {
  id: 'H-G03',
  title: 'The work can be done',
  why: 'Every step of each request\'s work must be doable: by the server, by what it calls, or, for work that may wait, by whatever picks it up later.',
  severity: 'error',
  check(design, spec, derived) {
    const findings = []
    const byId = new Map(design.parts.map((p) => [p.id, p]))
    // Why the same split as costs/: a database behind a worker does not serve the request unless the server waits for it
    const idx = { design, byId, out: splitsAtQueue(spec, design) ? arrowsFrom(design) : null }
    // parts are named by their label in messages; `parts` keeps the ids, for the screen to link to
    const labels = (ids) => ids.map((id) => byId.get(id).name).join(', ')
    for (const ep of spec.endpoints) {
      const pathParts = new Set(derived.paths.find((p) => p.endpoint === ep.key)?.nodes.map((n) => n.part))
      // one finding per thing that cannot be done, naming every server that cannot
      const lacks = new Map()
      for (const s of servingWithCalls(design, derived.paths, ep.key)) {
        const work = placeWork(spec, ep.key, idx, s.part.id, s.calls.map((c) => c.id), pathParts)
        for (const m of work.missing) {
          const key = [m.later, m.role, ...m.or].join()
          if (!lacks.has(key)) lacks.set(key, { ...m, parts: [], readers: new Set() })
          const entry = lacks.get(key)
          if (!entry.parts.includes(s.part.id)) entry.parts.push(s.part.id)
          if (m.later) for (const id of work.split.readers) entry.readers.add(id)
        }
      }
      for (const { role, later, parts, readers } of lacks.values()) {
        const words = WORK_WORDS[role] ?? role
        const message =
          later && readers.size > 0
            ? `${ep.key}: the work left for later (done by ${labels([...readers])}) cannot ${words}, so it is never done.`
            : `${ep.key}: ${labels(parts)} cannot ${words}, so the work of this request cannot be done.`
        findings.push({ code: 'role_missing', endpoint: ep.key, role, parts, message })
      }
    }
    return findings
  },
}
