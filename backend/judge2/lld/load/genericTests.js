// The loader of tests/generic.yaml, the generic tests L-G01 to L-G13 (23-LLD-JUDGE-PLAN.md section 7.1), and the merge
// of one problem's numbers and skips (lld.yaml) over their defaults (section 8, rule 2).
// Why apart from the runner: the list is data read once per process; the problem checker, the suite and the generated
// L-G01/L-G02 rows all read the same entries.
'use strict'

const fs = require('fs')
const path = require('path')
const YAML = require('yaml')

// Why read at load, once: the file is part of the judge's code, not of a problem; a broken entry must fail at start-up
const GENERIC = Object.freeze(YAML.parse(fs.readFileSync(path.join(__dirname, '..', 'tests', 'generic.yaml'), 'utf8')).map(Object.freeze))
// Why by id: every reader of the list asks for one entry
const BY_ID = Object.freeze(Object.fromEntries(GENERIC.map((g) => [g.id, g])))

// Why the same type as the default: a setting of another type ("20" for 20) would silently change what is run
const sameType = (a, b) => (Array.isArray(a) ? Array.isArray(b) : typeof a === typeof b)

// The problems of one lld.yaml's generic block that a schema cannot say: [{ keys, message }] (keys under `generic`).
// Why here: only this file knows which numbers a generic test takes.
function genericProblems(generic) {
  const out = []
  for (const [id, setting] of Object.entries(generic.settings || {})) {
    const entry = BY_ID[id]
    if (!entry) continue // Why: the checker reports unknown ids itself
    // Why refused: L-G03 is a property of every world (21 section 7.2), not a number of one problem
    if (id === 'L-G03') { out.push({ keys: ['settings', id], message: `${id} is always on and takes no settings` }); continue }
    // Why here and not in the schema: the schema's message would hide an unknown id behind a missing reason
    if (!setting.reason) out.push({ keys: ['settings', id], message: `${id}: a setting needs a reason` })
    for (const [key, value] of Object.entries(setting)) {
      if (key === 'reason') continue
      if (!(key in entry.defaults)) out.push({ keys: ['settings', id, key], message: `${id} has no number ${key} (it has ${Object.keys(entry.defaults).join(', ') || 'none'})` })
      else if (!sameType(entry.defaults[key], value)) out.push({ keys: ['settings', id, key], message: `${key} must be like the default ${JSON.stringify(entry.defaults[key])}` })
    }
  }
  ;(generic.skips || []).forEach((s, i) => {
    // Why refused: they are how every test runs, so "skipping" them would mean nothing or unsafe worlds
    if (BY_ID[s.test] && BY_ID[s.test].always_on) out.push({ keys: ['skips', i, 'test'], message: `${s.test} is part of every test and cannot be skipped` })
  })
  return out
}

// One generic test's numbers for a problem: the defaults, with lld.yaml's settings over them.
// Why `reason` dropped: it explains the setting to the author and is not a number
function settingsFor(lld, id) {
  const own = lld && lld.generic && lld.generic.settings && lld.generic.settings[id]
  const { reason, ...numbers } = own || {}
  return { ...BY_ID[id].defaults, ...numbers }
}

// The skip text of one generic test for a problem, or undefined. Why the reason is in it: the result shows why
function skipFor(lld, id) {
  const skip = ((lld && lld.generic && lld.generic.skips) || []).find((s) => s.test === id)
  return skip ? `skipped for this problem: ${skip.reason}` : undefined
}

module.exports = { GENERIC, getGeneric: (id) => BY_ID[id], genericProblems, settingsFor, skipFor }
