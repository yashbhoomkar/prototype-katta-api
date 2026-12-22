'use strict'
// H-G02. Why this rule exists: each endpoint needs a way in. A request must travel from its caller, through any load balancer,
// gateway or CDN, to a part that runs code and has the endpoint in its Serves list (21 section 6.2). The route step already
// works that out and reports what is wrong as data; this rule turns that data into sentences the reader can act on.
module.exports = {
  id: 'H-G02',
  title: 'Every endpoint is served',
  why: 'An endpoint with no path from its caller to a server that serves it can never answer a request.',
  severity: 'error',
  check(design, spec, derived) {
    const findings = []
    const nameOf = new Map(spec.callers.map((c) => [c.id, c.name]))
    // parts are named by their label in messages; `parts` keeps the ids, for the screen to link to
    const labelOf = new Map(design.parts.map((p) => [p.id, p.name]))
    const labels = (ids) => ids.map((id) => labelOf.get(id) ?? id).join(', ')
    for (const path of derived.paths) {
      for (const p of path.problems) {
        if (p.code === 'no_part_serves') {
          findings.push({ code: p.code, endpoint: path.endpoint, message: `${path.endpoint} is not served: no server lists it in its Serves list.` })
        } else if (p.code === 'caller_not_on_canvas') {
          findings.push({ code: p.code, endpoint: path.endpoint, caller: p.caller, message: `${path.endpoint} is called by ${nameOf.get(p.caller) ?? p.caller}, which is not on the canvas.` })
        } else if (p.code === 'caller_cannot_reach') {
          // the three causes need three different pieces of advice, so the message says which one it is
          const who = nameOf.get(p.caller) ?? p.caller
          const why = !p.hasArrow
            ? `${who} has no arrow out.`
            : p.reachesNonServing.length > 0
              ? `${who} reaches ${labels(p.reachesNonServing)}, which does not list ${path.endpoint} in its Serves list.`
              : `no arrow path leads on to a server.`
          findings.push({ code: p.code, endpoint: path.endpoint, caller: p.caller, parts: p.reachesNonServing, message: `${who} cannot reach a server for ${path.endpoint}: ${why}` })
        } else if (p.code === 'cycle') {
          findings.push({ code: p.code, endpoint: path.endpoint, parts: p.parts, message: `${path.endpoint}: ${labels(p.parts)} send requests round in a circle.` })
        }
      }
    }
    return findings
  },
}
