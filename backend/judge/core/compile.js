'use strict'
// Why this file exists: JUDGE.md 5.1 and 5.2 are the checks that come before any test runs. They read two things: the
// canvas (which part has which file, which arrows exist) and the facts Python read from each file's ast (what it
// defines, which SDK calls it makes). Everything here is a pure function of those, with no Python and no Node-only APIs,
// so the browser runs the same checks. Every function returns a list of errors; the caller decides what to do with them.
//
// An error is { code, message, file?, line?, col?, part?, parts?, call?, arrow? }: the file, line and column where the
// error has them, and the canvas part ids to highlight where it is about a part (JUDGE.md 2: "clicking a failure jumps to the
// file and line, or highlights the part").
const { firstOf, clientReaches, helpersOf, fileOf, folderOf } = require('./parts')
const { resolveEndpoints } = require('./endpoints')

// "menu_service is described, not coded": the label the reader gave the part, else its id
const nameOf = (node) => node.label || node.id

// ---- 5.1: which parts have code ----

// Sorts every part that needs a file (JUDGE.md 5.1) into coded, described-not-coded and missing, and finds the mistakes
// in how files are attached to parts. Returns { errors, described, hints, used }:
//   described: [{ part, name }] the parts without code of their own (what Run shows as "design checked, logic not judged")
//   used: Set of the file paths a part points at, so the caller can list the files no part uses
// doc: { files: { path: text }, notes: { nodeId: text } }
const classifyParts = (layout, doc, judge, externals) => {
  const errors = []
  const described = []
  const used = new Set()
  const files = doc.files || {}
  const notes = doc.notes || {}
  const serviceTemplate = judge.templates && typeof judge.templates.service === 'string' ? judge.templates.service : null
  for (const node of layout.nodes.values()) {
    if (!node.kind) continue
    const text = node.file !== null ? files[node.file] : undefined
    const hasFile = typeof text === 'string'
    if (hasFile) {
      used.add(node.file)
      // Why the helpers are used too: the other files of a used folder belong to its part (JUDGE.md 3.4), so they are neither an unused-file hint nor an error that may be set aside
      for (const h of helpersOf(node.file, files)) used.add(h)
    }
    const hasNote = typeof notes[node.id] === 'string' && notes[node.id].trim() !== ''
    // Why a service still equal to its template counts as not coded: the template is only a starting point (JUDGE.md 2); a
    // cache, topic or schedule template is a complete one-line setting a reader may keep, so only services are compared
    const stillTemplate = hasFile && node.kind === 'service' && serviceTemplate !== null && text === serviceTemplate
    if (stillTemplate || (!hasFile && hasNote)) {
      described.push({ part: node.id, name: nameOf(node) })
      errors.push({ code: 'described_not_coded', part: node.id, message: `${nameOf(node)} is described, not coded` })
    } else if (!hasFile) {
      errors.push({
        code: 'missing_file',
        part: node.id,
        message: node.file === null ? `${nameOf(node)} has no file yet (open its Code tab)` : `${nameOf(node)} uses ${node.file}, which is not one of your files`
      })
    }
  }
  // two parts, one file: only compute parts are copies of one service (JUDGE.md 2); a store's replicas are its settings
  // Why the part's name decides, not the file: one folder is one machine (JUDGE.md 3.4), so two parts with the same name but different entry files are one folder
  // asked to be two machines, or a flat file and a folder fighting for one name
  for (const [stem, nodes] of layout.byStem) {
    if (nodes.length < 2) continue
    const kinds = new Set(nodes.map((n) => n.kind))
    const names = nodes.map(nameOf).join(', ')
    const parts = nodes.map((n) => n.id)
    const entries = [...new Set(nodes.map((n) => n.file))]
    if (entries.length > 1) {
      const flat = entries.filter((f) => folderOf(f) === null)
      if (flat.length && flat.length < entries.length) {
        errors.push({ code: 'flat_and_folder', file: nodes[0].file, parts, message: `${stem}.py and the folder ${stem}/ are both used by parts (${names}); a name is one or the other, never both, so rename one of them` })
      } else if (nodes.some((n) => n.kind !== 'service')) {
        errors.push({ code: 'folder_shared', file: nodes[0].file, parts, message: `the folder ${stem}/ is used by a store, cache, topic or schedule together with another part (${names}); only compute parts can share a folder, so give each of the others a folder of its own` })
      } else {
        errors.push({ code: 'folder_entries', file: nodes[0].file, parts, message: `${entries.join(' and ')} are both used as the entry file of the folder ${stem}/ (${names}); one folder is one machine, so its parts must all use one entry file` })
      }
      continue
    }
    const what = folderOf(nodes[0].file) === null ? nodes[0].file : `the folder ${stem}/`
    if (kinds.size > 1) errors.push({ code: 'shared_file', file: nodes[0].file, parts, message: `${what} is used by parts of different kinds (${names}); each kind of part needs its own ${folderOf(nodes[0].file) === null ? 'file' : 'folder'}` })
    else if (!kinds.has('service')) errors.push({ code: 'shared_file', file: nodes[0].file, parts, message: `${what} is used by more than one part (${names}); only compute parts can share a ${folderOf(nodes[0].file) === null ? 'file' : 'folder'}, because a store's replicas and shards are its settings` })
  }
  // Why: external("payments") and call("payments", ...) both name a part by its file name, so one name for both would be ambiguous
  for (const [stem, nodes] of layout.byStem) {
    if (externals.has(stem)) errors.push({ code: 'name_taken', file: nodes[0].file, message: `${nodes[0].file}: ${stem} is also the name of an outside service of this problem, so the name would mean two things` })
  }
  // an unused file is a hint, not an error (JUDGE.md 5.1)
  const hints = Object.keys(files)
    .filter((path) => !used.has(path))
    .sort()
    .map((path) => ({ code: 'unused_file', file: path, message: `${path} is not used by any part` }))
  return { errors, described, hints, used }
}

// ---- 5.1: the shape of each kind of file, and the contract ----

// the line of the (i+1)-th declaration, or line 1 when the file has too few: where "exactly one" is first broken
const lineOf = (list, i) => (list[i] ? list[i].line : 1)

// info: file path -> the facts Python read (python/_kinfo.py); only files that passed the restricted checks have one
// files: the reader's files, to find the helpers of a folder (JUDGE.md 3.4); left out, no part has any
const shapeErrors = (layout, info, judge, files = {}) => {
  const errors = []
  for (const [stem, nodes] of layout.byStem) {
    const file = nodes[0].file
    const facts = info[file]
    // a file that did not parse already has its own error; saying more about it would only repeat that
    if (!facts) continue
    switch (nodes[0].kind) {
      case 'schema': {
        if (facts.tables.length === 0) errors.push({ code: 'schema_shape', file, line: 1, col: 1, message: `${file} declares no table (write a class that extends Table, with one key() field)` })
        for (const t of facts.tables) {
          if (t.keys !== 1) errors.push({ code: 'schema_shape', file, line: t.line, col: 1, message: `table ${t.name} needs exactly one key() field, it has ${t.keys}` })
        }
        break
      }
      // Why `branched` is looked at: a Cache(...) under a module-level if/try is not counted as a line of the file (it may be one of two), so a file whose only one is
      // there must not be told it has none; whether it ends up with one is left to the run-time check (JUDGE.md 8.5)
      case 'cache':
        if (facts.caches.length > 1 || (facts.caches.length === 0 && !facts.branched.caches)) errors.push({ code: 'cache_shape', file, line: lineOf(facts.caches, 1), col: 1, message: `${file} must have exactly one Cache(...) line (it has ${facts.caches.length})` })
        break
      case 'topic':
        if (facts.topics.length > 1 || (facts.topics.length === 0 && !facts.branched.topics)) errors.push({ code: 'topic_shape', file, line: lineOf(facts.topics, 1), col: 1, message: `${file} must have exactly one Topic(...) line (it has ${facts.topics.length})` })
        break
      case 'schedule': {
        if (facts.schedules.length === 0 && facts.branched.schedules) break
        if (facts.schedules.length !== 1) {
          errors.push({ code: 'schedule_shape', file, line: lineOf(facts.schedules, 1), col: 1, message: `${file} must have exactly one Every(...) line (it has ${facts.schedules.length})` })
          break
        }
        const every = facts.schedules[0]
        // Why only a literal is checked: a service name built from data can only be judged when it runs (the engine checks it then)
        if (every.service === null) break
        const target = layout.byStem.get(every.service)
        if (!target || target[0].kind !== 'service') {
          errors.push({ code: 'schedule_service', file, line: every.line, col: 1, message: `Every(call=("${every.service}", "${every.fn}")): there is no service file called ${every.service}` })
        } else if (info[target[0].file] && !info[target[0].file].defs.some((d) => d.name === every.fn && !d.name.startsWith('_'))) {
          errors.push({ code: 'schedule_function', file, line: every.line, col: 1, message: `Every(call=("${every.service}", "${every.fn}")): ${target[0].file} has no function ${every.fn}` })
        }
        break
      }
      default:
        break
    }
  }
  errors.push(...contractErrors(layout, info, judge))
  errors.push(...helperErrors(layout, info, judge, files))
  return errors
}

// JUDGE.md 3.4: what makes a part a part (its endpoints, handlers, tables, Cache, Topic and Every lines, the contract's functions) is written in its entry file only, so
// there is one place to look; a helper file holds plain code. The facts of a helper are read like any file's, so a declaration in one is found before anything runs.
const helperErrors = (layout, info, judge, files) => {
  const errors = []
  const contract = new Set((judge.functions || []).map((f) => f.name))
  for (const nodes of layout.byStem.values()) {
    const entry = nodes[0].file
    for (const file of helpersOf(entry, files)) {
      const facts = info[file]
      if (!facts) continue
      const bad = (what, line) => errors.push({ code: 'helper_declares', file, line, col: 1, message: `${file} ${what}; that can only be written in the entry file ${entry}` })
      for (const d of facts.defs) {
        if ((d.routes || []).length) bad(`serves the endpoint ${d.routes.map((r) => `${r.method} ${r.path}`).join(', ')} with ${d.name}`, d.line)
        else if (contract.has(d.name)) bad(`defines ${d.name}, which is one of the functions the problem asks for`, d.line)
      }
      for (const issue of facts.routeIssues || []) bad(`uses @app.${issue.method.toLowerCase()}(...)`, issue.line)
      for (const t of facts.tables) bad(`defines the table ${t.name}`, t.line)
      for (const [kind, list] of [['Cache', facts.caches], ['Topic', facts.topics], ['Every', facts.schedules]]) for (const c of list) bad(`has a ${kind}(...) line`, c.line)
      for (const [kind, key] of [['Cache', 'caches'], ['Topic', 'topics'], ['Every', 'schedules']]) if (facts.branched[key]) bad(`has a ${kind}(...) line under an if or try`, 1)
      for (const e of facts.sdk) if (e.op === 'on') bad('has an @on(...) handler', e.line)
    }
  }
  return errors
}

// JUDGE.md 5.1: each contract function is served exactly once across the service files, with the same parameter names (in order for a plain
// function, in any order under a route). Which function serves which is decided in one place (endpoints.js), shared with the run.
const contractErrors = (layout, info, judge) => resolveEndpoints(layout, info, judge).errors

// ---- 5.2: the static wiring check ----

// what each SDK call needs its literal name to be (JUDGE.md 5.2: "a name that is not a file of the right kind is an error")
const KIND_OF_OP = { call: 'service', db: 'schema', cache: 'cache', publish: 'topic', on: 'topic' }
const KIND_WORD = { service: 'a service', schema: 'a store', cache: 'a cache', topic: 'a topic' }
const CALL_TEXT = (op, name, fn) => (op === 'on' ? `@on("${name}")` : op === 'call' ? `call("${name}"${fn ? `, "${fn}"` : ', ...'})` : `${op}("${name}")`)

// Reads every SDK call with a literal name out of the facts and checks it against the canvas, then checks that every
// contract function can be reached from its client. `allow` is the same rule function the engine uses at run time
// (parts.makeAllow), so the static and the runtime answer cannot differ. files: the reader's files (to tell "no such file"
// from "a file no part uses"); externals: Set of the problem's outside services.
const wiringErrors = (layout, info, judge, allow, files, externals) => {
  const errors = []
  const stems = [...layout.byStem.keys()].sort()
  for (const stem of stems) {
    const nodes = layout.byStem.get(stem)
    if (nodes[0].kind !== 'service') continue
    const entry = nodes[0].file
    // Why the helpers' calls too: a helper runs as the part that imported it (JUDGE.md 3.4), so its call("link_db") needs the same arrow, and the error names the helper's own line
    const sources = [entry, ...helpersOf(entry, files)].filter((f) => info[f]).map((f) => ({ file: f, sdk: info[f].sdk }))
    for (const { file, sdk } of sources) for (const e of sdk) {
      // a name built from data is only known when it runs; the engine checks it then (JUDGE.md 5.2)
      if (e.name === null) continue
      const call = CALL_TEXT(e.op, e.name, e.fn)
      if (e.op === 'external') {
        if (!externals.has(e.name)) {
          errors.push({ code: 'wiring_name', file, line: e.line, col: e.col, call, message: `${call}: this problem has no outside service called ${e.name}${externals.size ? ` (it has ${[...externals].join(', ')})` : ''}` })
          continue
        }
      } else {
        const target = layout.byStem.get(e.name)
        if (!target) {
          // Why the folder is told apart: a part may be a folder (JUDGE.md 3.4), and "no file called link_db.py" would hide that link_db/ exists
          const text = `${e.name}.py` in files ? `${e.name}.py is not attached to any part of the canvas` : Object.keys(files).some((p) => p.startsWith(`${e.name}/`)) ? `the folder ${e.name}/ is not attached to any part of the canvas` : `there is no file called ${e.name}.py`
          errors.push({ code: 'wiring_name', file, line: e.line, col: e.col, call, message: `${call}: ${text}` })
          continue
        }
        if (target[0].kind !== KIND_OF_OP[e.op]) {
          errors.push({ code: 'wiring_name', file, line: e.line, col: e.col, call, message: `${call}: ${fileOf(layout, e.name)} is on ${KIND_WORD[target[0].kind] || 'another kind of'} part, but ${e.op === 'on' ? '@on' : e.op}() needs ${KIND_WORD[KIND_OF_OP[e.op]]}` })
          continue
        }
      }
      // @on runs the other way: the arrow goes from the topic to the service (JUDGE.md 5.2)
      const verdict = e.op === 'on' ? allow(e.name, stem, 'on') : allow(stem, e.name, e.op)
      if (verdict !== true) errors.push(arrowError(layout, { file, line: e.line, col: e.col, call, from: e.op === 'on' ? e.name : stem, to: e.op === 'on' ? stem : e.name, why: verdict }))
    }
  }
  // schedules: an arrow from the scheduler part to a part running the service (a missing service or function is a compile error)
  for (const stem of stems) {
    const nodes = layout.byStem.get(stem)
    if (nodes[0].kind !== 'schedule') continue
    const facts = info[nodes[0].file]
    const every = facts && facts.schedules.length === 1 ? facts.schedules[0] : null
    if (!every || every.service === null) continue
    const verdict = allow(stem, every.service, 'schedule')
    if (verdict !== true) errors.push(arrowError(layout, { file: nodes[0].file, line: every.line, col: 1, call: `Every(call=("${every.service}", "${every.fn}"))`, from: stem, to: every.service, why: verdict }))
  }
  errors.push(...clientErrors(layout, info, judge))
  return errors
}

// the error for a missing arrow: the file, line and call, the arrow that is missing, and the two parts to highlight
const arrowError = (layout, { file, line, col, call, from, to, why }) => {
  const a = firstOf(layout.byStem.get(from))
  // an outside service is not a file, so its part is any of the canvas's sinks
  const b = firstOf(layout.byStem.get(to) || layout.sinks)
  return {
    code: 'wiring_arrow',
    file,
    line,
    col,
    call,
    arrow: `${fileOf(layout, from)} -> ${fileOf(layout, to)}`,
    parts: [a ? a.id : null, b ? b.id : null],
    message: `${call}: ${why === 'no arrow' ? `there is no arrow from the part running ${fileOf(layout, from)} to the part running ${fileOf(layout, to)} (directly or through load balancers and gateways only; a queue does not count)` : why}`
  }
}

// JUDGE.md 5.2: a contract function must be reachable from its client through the canvas. A client part says which of the
// problem's clients it is with its `app`; a function whose client has no part, or no path to the file that defines it, can
// never be called.
const clientErrors = (layout, info, judge) => {
  const errors = []
  const known = new Set((judge.clients || []).map((c) => c.id))
  for (const c of layout.clients) {
    if (c.app !== null && known.size && !known.has(c.app)) errors.push({ code: 'wiring_app', part: c.id, message: `${nameOf(c)} is marked as the app "${c.app}", which this problem does not have (it has ${[...known].join(', ')})` })
  }
  const titles = new Map((judge.clients || []).map((c) => [c.id, c.title || c.id]))
  // where each contract function is served (compile errors already cover "none" and "several")
  // Why the owner is keyed by file in endpoints.js: one name defined several times in one file (the branches of a module-level if/try) still has
  // one place it runs, so wiring_client / wiring_reach must run for it; only defs in different files leave the owner unknown
  const { served } = resolveEndpoints(layout, info, judge)
  for (const fn of judge.functions || []) {
    const owner = served.get(fn.name)
    if (!owner) continue
    const title = titles.get(fn.client) || fn.client
    const clients = layout.clients.filter((c) => c.app === fn.client)
    if (clients.length === 0) {
      errors.push({ code: 'wiring_client', file: owner.file, line: owner.line, col: 1, message: `${fn.name} is called by the ${title}, but no client part is marked as it (open a client part and choose its app)` })
    } else if (!clients.some((c) => clientReaches(layout, c, owner.stem))) {
      errors.push({
        code: 'wiring_reach',
        file: owner.file,
        line: owner.line,
        col: 1,
        parts: [firstOf(clients).id, firstOf(layout.byStem.get(owner.stem)).id],
        message: `${fn.name} is called by the ${title}, but no arrow leads from it to the part running ${owner.file} (directly or through load balancers, gateways and CDNs)`
      })
    }
  }
  return errors
}

module.exports = { classifyParts, shapeErrors, wiringErrors, nameOf }
