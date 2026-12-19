'use strict'
// Why this file exists: a problem's functions can be written two ways, as a plain function with the contract's name, or as a small
// FastAPI-like server whose route decorators (@app.post("/links")) are the contract (JUDGE.md 3.1, 5.1). Which function serves which
// contract function must be decided once: the static checks (compile.js), the wiring and reachability checks and the run all ask here,
// so a function the compile stage accepts as serving create_link is the one the run calls, and everything downstream keeps using the
// contract function's name as its id. Pure functions of the canvas layout, the facts Python read (python/_kinfo.py) and the judge file,
// with no Python and no Node-only APIs, so the browser runs the same rule.

// "POST /links": how a route is named in a message and compared (the method is upper case)
const keyOf = (method, path) => `${method} ${path}`

// "/links/{code}" -> "/links/{}": two paths of the same shape differ only in what a path parameter is called
const shapeOf = (path) => path.replace(/\{[^}]*\}/g, '{}')

// "p1: str" -> "p1"; the judge file's params are "name: type" texts (JUDGE.md 8.1)
const paramName = (p) => p.split(':')[0].trim()

const signature = (fn) => `${fn.name}(${fn.params.join(', ')}) -> ${fn.returns}`

// the error for a route decorator Python could not use (python/_kinfo.py route issues): the file, line and column of the decorator
const issueError = (file, issue) => {
  const verb = issue.method.toLowerCase()
  const text = {
    path: `the path of @app.${verb}(...) must be a literal string, like @app.${verb}("/links"), so it can be read before anything runs`,
    scope: `@app.${verb}(...) must be on a function defined at the top of the file, not ${issue.what === 'class' ? 'on a class' : 'inside a class, another function or an if'}`,
    async: `@app.${verb}(...) must be on a plain def, not an async def (use def; the servers here are not async)`
  }[issue.kind]
  return { code: `route_${issue.kind}`, file, line: issue.line, col: issue.col, message: text }
}

// the problem's endpoint a route is closest to, for the message of a route it does not list: same path with another method, or the same
// method and the same shape of path with a parameter called something else
const closeMatch = (http, route) => {
  const same = http.find((f) => f.http.path === route.path && f.http.method !== route.method)
  if (same) return `${keyOf(same.http.method, same.http.path)} (only the method differs)`
  const renamed = http.find((f) => f.http.method === route.method && f.http.path !== route.path && shapeOf(f.http.path) === shapeOf(route.path))
  return renamed ? `${keyOf(renamed.http.method, renamed.http.path)} (a path parameter has another name)` : null
}

// Finds, for every contract function, the one function of the reader's service files that serves it, and the mistakes in how they are written.
//   layout: the canvas layout (parts.buildLayout); info: file path -> the facts Python read; judge: the judge file (full or public)
//   present: optional, the files that exist (path -> text): a service file that is not there is then not "incomplete", and its functions are simply not served
// A function with `http` is served by the function under its route decorator, whatever its Python name; a plain function with the contract's
// name and no decorator serves it too (so saved code keeps working). A function without `http` is found by name, as always.
// Returns { errors, served, incomplete }:
//   served: Map contract name -> { stem, file, line, py, routed, names } for each function defined in exactly one file; py is the Python name
//     to call, routed says it is served by a route (so its arguments go by parameter name, in any order), names are the contract's parameter names,
//     empty says the body is only a docstring, `pass` or `...` (python/_kinfo.py)
//   incomplete: some service file did not compile, so "not served" is not said (the function may be in it)
const resolveEndpoints = (layout, info, judge, present = null) => {
  const errors = []
  const defs = []
  let incomplete = false
  // Why one pass over the service files: each contract function is then a lookup in this list, not another walk over every file
  for (const [stem, nodes] of layout.byStem) {
    if (nodes[0].kind !== 'service') continue
    const file = nodes[0].file
    const facts = info[file]
    if (!facts) {
      // Why `present`: a file that is not there (a part with no code yet) is not a file that failed to compile; only the second hides what the function might be
      if (!present || typeof present[file] === 'string') incomplete = true
      continue
    }
    for (const d of facts.defs) defs.push({ stem, file, def: d })
    for (const issue of facts.routeIssues || []) errors.push(issueError(file, issue))
  }
  const functions = judge.functions || []
  const http = functions.filter((f) => f.http)
  const listed = new Set(http.map((f) => keyOf(f.http.method, f.http.path)))
  // a route the problem does not list is an error wherever it is written, and says what the reader may have meant
  for (const w of defs) {
    for (const route of w.def.routes || []) {
      if (listed.has(keyOf(route.method, route.path))) continue
      const close = closeMatch(http, route)
      const tail = http.length === 0 ? ' (this problem lists no routes: write each function with its own name and no decorator)' : close ? `; did you mean ${close}?` : ` (it has ${[...listed].join(', ')})`
      errors.push({ code: 'route_unlisted', file: w.file, line: route.line, col: route.col, message: `${keyOf(route.method, route.path)} is not an endpoint of this problem${tail}` })
    }
  }
  const served = new Map()
  for (const fn of functions) {
    const key = fn.http ? keyOf(fn.http.method, fn.http.path) : null
    // Why a function with a route that is not its own is left out: that route is already an error above, and the function is not a plain one either
    const where = defs.flatMap((w) => {
      const routes = w.def.routes || []
      if (key !== null && routes.some((r) => keyOf(r.method, r.path) === key)) return [{ ...w, routed: true }]
      if (w.def.name === fn.name && (key === null || routes.length === 0)) return [{ ...w, routed: false }]
      return []
    })
    const want = fn.params.map(paramName)
    if (where.length === 0) {
      // Why not when a service file did not compile: the function may well be in it, and "not served" would be a second, false error
      if (!incomplete) {
        const how = key === null ? `${fn.name} is not defined in any service file` : `${key} is not served by any file`
        const hint = key === null ? '' : `; write it as @app.${fn.http.method.toLowerCase()}("${fn.http.path}") above a def`
        errors.push({ code: 'contract_missing', message: `${how} (the problem needs it: ${signature(fn)}${hint})` })
      }
    } else if (new Set(where.map((w) => w.file)).size > 1 || where.filter((w) => !w.def.branched).length > 1) {
      // Why direct defs only count within one file: two defs in the two arms of an `if` are alternatives, and only one of them exists at run time;
      // a def in two different files is always a duplicate
      const places = where.map((w) => `${w.file} line ${w.def.line}`).join(', ')
      for (const w of where) {
        const message = key === null ? `${fn.name} is defined in more than one file (${[...new Set(where.map((x) => x.file))].join(', ')}); it must be in exactly one` : `${key} is served more than once (${places}); it must be served by exactly one function`
        errors.push({ code: 'contract_duplicate', file: w.file, line: w.def.line, col: 1, message })
      }
    } else {
      // every candidate is checked, so a wrong signature in either arm of an `if` is found
      for (const w of where) {
        const have = w.def.params
        if (w.routed) {
          // a route's function takes the contract's names in any order, because each argument is passed by its name
          if (want.length !== have.length || want.some((n) => !have.includes(n))) errors.push({ code: 'contract_signature', file: w.file, line: w.def.line, col: 1, ...(w.def.empty && { empty: true }), message: `${key} (${fn.name}) must take (${want.join(', ')}), in any order, ${w.def.name} takes (${have.join(', ')})` })
        } else if (want.length !== have.length || want.some((n, i) => n !== have[i])) {
          errors.push({ code: 'contract_signature', file: w.file, line: w.def.line, col: 1, ...(w.def.empty && { empty: true }), message: `${fn.name} must take (${want.join(', ')}) in this order, it takes (${have.join(', ')})` })
        }
      }
      const first = where[0]
      // Why `empty` is told here: whether a served function is written yet decides if a run may skip it (core/partial.js), and a stub is still found, so it is told with the rest
      served.set(fn.name, { stem: first.stem, file: first.file, line: first.def.line, py: first.def.name, routed: first.routed, names: want, empty: where.every((x) => x.def.empty === true) })
    }
  }
  return { errors, served, incomplete }
}

// The run's view of the same answer: part name -> Map contract name -> { py, names }, for the functions served by a route only (a plain
// function is called by its own name, with its arguments by position, as always).
const routedBy = (served) => {
  const out = new Map()
  for (const [name, s] of served) {
    if (!s.routed) continue
    if (!out.has(s.stem)) out.set(s.stem, new Map())
    out.get(s.stem).set(name, { py: s.py, names: s.names })
  }
  return out
}

module.exports = { resolveEndpoints, routedBy, signature }
