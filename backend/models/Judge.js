// The problem's judge file format (JUDGE.md 8) and a plain validator for it (no database, no Mongoose).
// Used at startup by services/judgeStore.js and by the tests, so a bad content/judges/*.json stops the server before it serves.
const { isText, isObject, isSlug, textProblem } = require('./rules')
const { parseType, namedIn } = require('../judge/core/types')
const { parseDuration } = require('../judge/core/clock')
const { isTypeWord } = require('../judge/core/expect')
const { MOCK_IDS } = require('../judge/core/mocks')
const { STEP_KINDS, stepKind, kindKeysOf } = require('../judge/core/steps')
const { MAX_FILE_BYTES, APP_REGEX } = require('./Workspace')
const { STRESS_MAX, CHAOS_SECONDS, CHAOS_MAX_EVENTS } = require('../judge/core/constants')
const { genericTests, scaleOf, KINDS: GENERIC_KINDS, SCALE_DEFAULTS, PROBLEM, CHAOS_AT } = require('../judge/core/generic')

// the one file format this validator knows; a file with another number is refused rather than half read
const FORMAT = 1
// the client id is the pattern a canvas node's `app` must match, so every client of a judge file can be set on a client part; a function or outside-service name follows the file-name pattern, since it becomes a name in Python
const CLIENT_ID_REGEX = APP_REGEX
// the shapes of names: NAME_REGEX for functions and outside services (they become names in Python), IDENT_REGEX for type and field names,
// TEST_ID_REGEX for test ids (they appear in results and URLs)
const NAME_REGEX = /^[a-z][a-z0-9_]{0,40}$/
const IDENT_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/
const TEST_ID_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/
// at most 12 contract functions keep one scale pass well under a second (JUDGE.md 5.5)
const MAX_FUNCTIONS = 12
// every list in the file is bounded, so a content mistake cannot make a test (and so a run) huge
const MAX_STEPS = 200
// titles appear in every result and in the public judge file, so they are bounded
const TITLE_MAX = 120
// Why a reserved prefix: the judge derives its own tests with ids that start with it (JUDGE.md 8.9), so a hand-written test must not take one
const GENERIC_ID_PREFIX = 'generic-'
// shares are floating point (0.70 + 0.10 + 0.20 is not exactly 1), so the sum is compared with a tolerance (JUDGE.md 8.1)
const SHARE_TOLERANCE = 1e-9
// `_why` is the one place a judge file says why its figures and scenarios are what they are (JSON has no comments); it is never served (publicJudge lists its fields)
const TOP_KEYS = ['_why', 'format', 'slug', 'version', 'language', 'types', 'clients', 'functions', 'traffic', 'externals', 'topics', 'generic', 'caps', 'templates', 'correctness', 'scale', 'hldHandler']
// the keys a function may have: an unknown one is refused, so a typo cannot silently leave a figure at its default
const FUNCTION_KEYS = ['name', 'client', 'params', 'returns', 'share', 'latencyMs', 'hitRatio', 'workingSet', 'ttlFullSeconds', 'idempotent', 'http', 'hld']
// the `http` of a function (JUDGE.md 8.1): the endpoint a reader may serve it as
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
// the keys of an `http` and the shape of its path; a path parameter is a {name}, which must be a parameter of the function (checked below)
const HTTP_KEYS = ['method', 'path', 'status', 'errors']
const PATH_REGEX = /^\/[A-Za-z0-9._~\-/{}]{0,199}$/
const PATH_PARAM_REGEX = /\{([^{}]*)\}/g
// the capacity caps (JUDGE.md 8.3.1): each setting a design may choose is clamped to one of these, and each is required, so no setting is left unlimited
const CAP_KEYS = ['instances', 'maxInstances', 'replicas', 'shards', 'nodes', 'partitions']
// the kinds of file a problem may give a starting template for
const TEMPLATE_KINDS = ['service', 'schema', 'cache', 'topic', 'schedule']
// the one-word faults a step may inject; the object form (a part that fails) is checked apart
const FAULTS = ['restart_services', 'flush_caches', 'duplicate_delivery', 'external']
// the keys each scale test may have (JUDGE.md 8.3): a typo in one would silently leave a test without its threshold
const SCALE_KEYS = {
  load: ['id', 'title', 'kind', 'scale', 'allowBacklog', 'hidden'],
  stress: ['id', 'title', 'kind', 'minHeadroom', 'hidden'],
  failure: ['id', 'title', 'kind', 'remove', 'scale', 'hidden'],
  chaos: ['id', 'title', 'kind', 'traffic', 'events', 'pass', 'hidden'],
}
// chaos tests (JUDGE.md 8.10): the kinds of event, the traffic shapes with the fields each takes, the pass criteria, and the figures `generic.chaos` may tune
const CHAOS_EVENT_KINDS = ['kill', 'slow', 'timeout', 'split']
// the keys of a chaos event and the fields each traffic shape takes, so a field of the wrong shape is refused by name
const CHAOS_EVENT_KEYS = ['at', 'until', 'kind', 'target', 'factor']
const CHAOS_SHAPES = { flat: ['shape', 'scale'], ramp: ['shape', 'from', 'to'], spike: ['shape', 'scale', 'at', 'for', 'by'] }
// the pass criteria of a chaos test, and the figures `generic.chaos` may tune for each generic one
const CHAOS_PASS_KEYS = ['maxErrorRate', 'recoverWithinS', 'drainWithinS']
const GENERIC_CHAOS = { partDies: ['maxErrorRate', 'recoverWithinS'], slowStore: ['factor', 'forS', 'drainWithinS'] }
// what a failure test may take away: one part at a time, or a whole zone
const REMOVE_MODES = ['each_part', 'each_zone']
// Why these limits: a stress test searches the range between the peak and STRESS_MAX x the peak (JUDGE.md 5.5), so a load, failure or headroom beyond it could
// never be told apart from "holds at least 100 x"; and every scale test is a pass over the whole design, so their number is bounded as the functions' is
const MAX_TRAFFIC_MULTIPLE = STRESS_MAX
const MAX_SCALE_TESTS = 12
// a slow event multiplies a part's latency and busy figure; beyond this it is no longer a slowdown but an outage (use kill)
const MAX_SLOW_FACTOR = 100

// finite only: NaN and Infinity pass `typeof number` but would break every figure computed from them
const isNum = (v) => typeof v === 'number' && Number.isFinite(v)
// counts (instances, calls, times) must be whole and above zero
const isPositiveInt = (v) => Number.isInteger(v) && v > 0

// the `$name.path` a step may use to refer to a remembered result (scenario.js); only the name is checked here
const REF = /^\$([A-Za-z_][A-Za-z0-9_]*)/

// Every string inside a value, so references can be checked wherever they sit
const eachString = (value, visit) => {
  if (typeof value === 'string') visit(value)
  else if (Array.isArray(value)) value.forEach((v) => eachString(v, visit))
  else if (isObject(value)) Object.values(value).forEach((v) => eachString(v, visit))
}

// does an expectation say "this call fails with a UserError"? The plain-object form {error: ...} of JUDGE.md 5.3.1
const isErrorExpect = (e) => isObject(e) && Object.hasOwn(e, 'error')

// the record types the file declares; returned because every type text in the functions is checked against them
const checkTypes = (obj, fail) => {
  const types = isObject(obj.types) ? obj.types : (fail('types', 'must be an object of record types'), {})
  for (const [tname, fields] of Object.entries(types)) {
    if (!IDENT_REGEX.test(tname) || ['str', 'int', 'number', 'bool', 'dict', 'list'].includes(tname)) fail(`types.${tname}`, 'is not a usable type name (a name that starts with a letter, not a builtin)')
    if (!isObject(fields) || Object.keys(fields).length === 0) {
      fail(`types.${tname}`, 'must be an object with at least one field')
      continue
    }
    for (const [fname, text] of Object.entries(fields)) {
      if (!IDENT_REGEX.test(fname)) fail(`types.${tname}.${fname}`, 'is not a usable field name')
      typeProblems(text, types, `types.${tname}.${fname}`, fail)
    }
  }
  return types
}

// the clients of the design; returns the set of their ids
const checkClients = (obj, fail) => {
  const clientIds = new Set()
  if (!Array.isArray(obj.clients) || obj.clients.length === 0) fail('clients', 'must be a non-empty array of { id, title }')
  else {
    obj.clients.forEach((c, i) => {
      const p = `clients[${i}]`
      if (!isObject(c) || Object.keys(c).some((k) => k !== 'id' && k !== 'title')) return fail(p, 'must be { id, title }')
      if (typeof c.id !== 'string' || !CLIENT_ID_REGEX.test(c.id)) fail(`${p}.id`, `must match ${CLIENT_ID_REGEX.source}`)
      else if (clientIds.has(c.id)) fail(`${p}.id`, `"${c.id}" is used twice`)
      else clientIds.add(c.id)
      if (!isText(c.title)) fail(`${p}.title`, 'must be a non-empty string')
    })
  }
  return clientIds
}

// the outside services; returns the set of their names
const checkExternals = (obj, fail) => {
  const externals = new Set()
  if (!Array.isArray(obj.externals)) fail('externals', 'must be an array (empty when the problem has no outside service)')
  else {
    obj.externals.forEach((x, i) => {
      const p = `externals[${i}]`
      if (!isObject(x) || Object.keys(x).some((k) => !['name', 'doc', 'mock'].includes(k))) return fail(p, 'must be { name, doc, mock }')
      if (typeof x.name !== 'string' || !NAME_REGEX.test(x.name)) fail(`${p}.name`, `must match ${NAME_REGEX.source}`)
      else if (externals.has(x.name)) fail(`${p}.name`, `"${x.name}" is used twice`)
      else externals.add(x.name)
      if (!isText(x.doc)) fail(`${p}.doc`, 'must be a non-empty string')
      // JUDGE.md 8.1: mocks are reviewed code in judge/core/mocks, so a judge file can only name one that exists
      if (!MOCK_IDS.includes(x.mock)) fail(`${p}.mock`, `must be a mock that exists (${MOCK_IDS.join(', ')})`)
    })
  }
  return externals
}

// the contract functions and their shares; returns them by name
const checkFunctions = (obj, { types, clientIds, fail }) => {
  const functions = new Map()
  // method and path of every endpoint so far, so two functions never share one
  const endpoints = new Map()
  if (!Array.isArray(obj.functions) || obj.functions.length === 0) fail('functions', 'must be a non-empty array')
  else {
    if (obj.functions.length > MAX_FUNCTIONS) fail('functions', `must have at most ${MAX_FUNCTIONS} functions`)
    let total = 0
    obj.functions.forEach((f, i) => {
      const p = `functions[${i}]`
      if (!isObject(f)) return fail(p, 'must be an object')
      for (const key of Object.keys(f)) if (!FUNCTION_KEYS.includes(key)) fail(`${p}.${key}`, 'is not a known field')
      if (typeof f.name !== 'string' || !NAME_REGEX.test(f.name)) fail(`${p}.name`, `must match ${NAME_REGEX.source}`)
      else if (functions.has(f.name)) fail(`${p}.name`, `"${f.name}" is used twice`)
      else functions.set(f.name, f)
      if (!clientIds.has(f.client)) fail(`${p}.client`, `must be one of the clients (${[...clientIds].join(', ')})`)
      if (!Array.isArray(f.params)) fail(`${p}.params`, 'must be an array of "name: type" texts')
      else {
        const seen = new Set()
        f.params.forEach((text, j) => {
          const m = typeof text === 'string' ? /^([a-z_][a-z0-9_]*)\s*:\s*(.+)$/.exec(text) : null
          if (!m) return fail(`${p}.params[${j}]`, 'must be "name: type"')
          if (seen.has(m[1])) fail(`${p}.params[${j}]`, `repeats the parameter ${m[1]}`)
          seen.add(m[1])
          typeProblems(m[2], types, `${p}.params[${j}]`, fail)
        })
      }
      typeProblems(f.returns, types, `${p}.returns`, fail)
      if (!isNum(f.share) || f.share <= 0 || f.share > 1) fail(`${p}.share`, 'must be a number above 0 and at most 1')
      else total += f.share
      if (!isNum(f.latencyMs) || f.latencyMs <= 0) fail(`${p}.latencyMs`, 'must be a positive number')
      if (f.idempotent !== undefined && typeof f.idempotent !== 'boolean') fail(`${p}.idempotent`, 'must be true or false')
      // the three cache numbers only mean something together (JUDGE.md 8.1): the hit ratio is scaled by the other two
      const cacheKeys = ['hitRatio', 'workingSet', 'ttlFullSeconds'].filter((k) => f[k] !== undefined)
      if (cacheKeys.length !== 0 && cacheKeys.length !== 3) fail(p, 'must give hitRatio, workingSet and ttlFullSeconds together or none of them')
      if (f.hitRatio !== undefined && !(isNum(f.hitRatio) && f.hitRatio >= 0 && f.hitRatio <= 1)) fail(`${p}.hitRatio`, 'must be a number from 0 to 1')
      if (f.workingSet !== undefined && !isPositiveInt(f.workingSet)) fail(`${p}.workingSet`, 'must be a positive integer')
      if (f.ttlFullSeconds !== undefined && !(isNum(f.ttlFullSeconds) && f.ttlFullSeconds > 0)) fail(`${p}.ttlFullSeconds`, 'must be a positive number')
      if (f.http !== undefined) checkHttp(f, p, endpoints, fail)
      // the HLD judge's profile of the function (JUDGE.md 5.7), generated from the reference by scripts/hld-profiles.js
      if (f.hld !== undefined) checkHldProfile(f.hld, `${p}.hld`, fail)
    })
    if (Math.abs(total - 1) > SHARE_TOLERANCE) fail('functions', `shares must add up to 1 (they add up to ${total})`)
  }
  return functions
}

// The `http` of one function (JUDGE.md 8.1): { method, path, status, errors: [{ code, status }] }. Why checked: the compile stage matches a reader's route
// decorators against it, so a path with a name the function does not take, or two functions on one route, could never be served right.
const checkHttp = (f, p, endpoints, fail) => {
  const h = f.http
  const at = `${p}.http`
  if (!isObject(h)) return fail(at, 'must be { method, path, status, errors }')
  for (const key of Object.keys(h)) if (!HTTP_KEYS.includes(key)) fail(`${at}.${key}`, 'is not a known field')
  if (!HTTP_METHODS.includes(h.method)) fail(`${at}.method`, `must be one of ${HTTP_METHODS.join(', ')}`)
  if (typeof h.path !== 'string' || !PATH_REGEX.test(h.path)) fail(`${at}.path`, 'must be a path that starts with "/"')
  else {
    const params = new Set((Array.isArray(f.params) ? f.params : []).map((t) => (typeof t === 'string' ? t.split(':')[0].trim() : '')))
    const seen = new Set()
    for (const [, name] of h.path.matchAll(PATH_PARAM_REGEX)) {
      if (!params.has(name)) fail(`${at}.path`, `has {${name}}, which is not a parameter of ${f.name}`)
      else if (seen.has(name)) fail(`${at}.path`, `has {${name}} twice`)
      seen.add(name)
    }
    if (h.path.replace(PATH_PARAM_REGEX, '').match(/[{}]/)) fail(`${at}.path`, 'has a brace that is not a {name}')
    const key = `${h.method} ${h.path}`
    if (endpoints.has(key)) fail(`${at}`, `${key} is also the endpoint of ${endpoints.get(key)}`)
    else endpoints.set(key, f.name)
  }
  if (!(Number.isInteger(h.status) && h.status >= 200 && h.status <= 299)) fail(`${at}.status`, 'must be a whole number from 200 to 299')
  if (h.errors !== undefined) {
    if (!Array.isArray(h.errors)) return fail(`${at}.errors`, 'must be an array of { code, status }')
    const codes = new Set()
    h.errors.forEach((e, i) => {
      const q = `${at}.errors[${i}]`
      if (!isObject(e) || Object.keys(e).some((k) => k !== 'code' && k !== 'status')) return fail(q, 'must be { code, status }')
      if (typeof e.code !== 'string' || !NAME_REGEX.test(e.code)) fail(`${q}.code`, `must match ${NAME_REGEX.source}`)
      else if (codes.has(e.code)) fail(`${q}.code`, `"${e.code}" is used twice`)
      else codes.add(e.code)
      if (!(Number.isInteger(e.status) && e.status >= 400 && e.status <= 599)) fail(`${q}.status`, 'must be a whole number from 400 to 599')
    })
  }
}

// An HLD profile (JUDGE.md 5.7): the work one call (or one handled message) does, by kind, as the reference solution does it.
// Why checked: the HLD judge multiplies traffic by these numbers, so a typo (a string, a negative) would silently judge every design wrong
const HLD_KINDS = ['read', 'write', 'cget', 'cset', 'publish', 'external']
const checkHldProfile = (h, at, fail) => {
  if (!isObject(h)) return fail(at, `must be an object of ${HLD_KINDS.join(', ')}`)
  for (const [k, v] of Object.entries(h)) {
    if (!HLD_KINDS.includes(k)) fail(`${at}.${k}`, `is not one of ${HLD_KINDS.join(', ')}`)
    else if (!(isNum(v) && v >= 0)) fail(`${at}.${k}`, 'must be a number of at least 0')
  }
}

// The topics the judge file says something about (JUDGE.md 8.9): today only whether they deliver at least once, which switches on the generic duplicate-delivery test.
// Why a topic is named here and not found in the files: the judge file is what the problem promises, and a topic the reader's design may call differently must still be
// named the same by every reader's files (it is the file name of the topic part, as the `duplicate_delivery` fault names it).
const checkTopics = (obj, fail) => {
  if (obj.topics === undefined) return
  if (!Array.isArray(obj.topics)) return fail('topics', 'must be an array of { name, atLeastOnce }')
  const seen = new Set()
  obj.topics.forEach((t, i) => {
    const p = `topics[${i}]`
    if (!isObject(t) || Object.keys(t).some((k) => k !== 'name' && k !== 'atLeastOnce')) return fail(p, 'must be { name, atLeastOnce }')
    if (typeof t.name !== 'string' || !NAME_REGEX.test(t.name)) fail(`${p}.name`, `must match ${NAME_REGEX.source}`)
    else if (seen.has(t.name)) fail(`${p}.name`, `"${t.name}" is used twice`)
    else seen.add(t.name)
    if (t.atLeastOnce !== undefined && typeof t.atLeastOnce !== 'boolean') fail(`${p}.atLeastOnce`, 'must be true or false')
  })
}

// The `generic` block (JUDGE.md 8.9): switches for the four derived correctness tests, and the figures of the five default scale tests. Every key is optional.
const checkGeneric = (obj, fail) => {
  if (obj.generic === undefined) return
  if (!isObject(obj.generic)) return fail('generic', 'must be an object')
  for (const [key, value] of Object.entries(obj.generic)) {
    if (GENERIC_KINDS.includes(key)) {
      if (typeof value !== 'boolean') fail(`generic.${key}`, 'must be true or false')
    } else if (key === 'scale') {
      if (value === false) continue
      if (!isObject(value)) {
        fail('generic.scale', 'must be false or an object of figures')
        continue
      }
      for (const [name, figure] of Object.entries(value)) {
        if (!Object.hasOwn(SCALE_DEFAULTS, name)) fail(`generic.scale.${name}`, `is not a known field (${Object.keys(SCALE_DEFAULTS).join(', ')})`)
        else if (figure === false) continue
        // headroom is a multiple of the peak at least 1, the others are traffic multiples above 0 (the same bounds as a hand-written test, JUDGE.md 8.3)
        else if (!(isNum(figure) && figure <= MAX_TRAFFIC_MULTIPLE && figure >= (name === 'headroom' ? 1 : Number.MIN_VALUE))) fail(`generic.scale.${name}`, `must be false or a number ${name === 'headroom' ? 'from 1' : 'above 0'} to ${MAX_TRAFFIC_MULTIPLE}`)
      }
    } else if (key === 'chaos') {
      // false leaves both generic chaos tests out; { partDies, slowStore } each false or an object of figures (JUDGE.md 8.10)
      if (value === false) continue
      if (!isObject(value)) {
        fail('generic.chaos', 'must be false or an object')
        continue
      }
      for (const [name, figures] of Object.entries(value)) {
        if (!Object.hasOwn(GENERIC_CHAOS, name)) fail(`generic.chaos.${name}`, `is not a known field (${Object.keys(GENERIC_CHAOS).join(', ')})`)
        else if (figures === false) continue
        else if (!isObject(figures)) fail(`generic.chaos.${name}`, 'must be false or an object of figures')
        else checkChaosFigures(name, figures, fail)
      }
    } else fail(`generic.${key}`, `is not a known field (${[...GENERIC_KINDS, 'scale', 'chaos'].join(', ')})`)
  }
}

// the figures of one generic chaos test: each a number in the range a hand-written test's field has, and the whole must still fit the 60 simulated seconds
const checkChaosFigures = (name, figures, fail) => {
  const where = `generic.chaos.${name}`
  for (const [k, v] of Object.entries(figures)) {
    if (!GENERIC_CHAOS[name].includes(k)) fail(`${where}.${k}`, `is not a known field (${GENERIC_CHAOS[name].join(', ')})`)
    else if (k === 'maxErrorRate' && !(isNum(v) && v >= 0 && v <= 1)) fail(`${where}.${k}`, 'must be a share from 0 to 1 (0.01 is 1 %)')
    else if (k === 'factor' && !(isNum(v) && v > 1 && v <= MAX_SLOW_FACTOR)) fail(`${where}.${k}`, `must be a number above 1 to ${MAX_SLOW_FACTOR}`)
    else if (k !== 'maxErrorRate' && k !== 'factor' && !(Number.isInteger(v) && v >= (k === 'recoverWithinS' ? 0 : 1) && v <= CHAOS_SECONDS)) fail(`${where}.${k}`, `must be a whole number of seconds up to ${CHAOS_SECONDS}`)
  }
  // the generic events start at CHAOS_AT; the slow one lasts forS and its queues must drain by the end of the run
  if (name === 'slowStore') {
    const forS = figures.forS === undefined ? 20 : figures.forS
    const drain = figures.drainWithinS === undefined ? 20 : figures.drainWithinS
    if (Number.isInteger(forS) && Number.isInteger(drain) && CHAOS_AT + forS + drain > CHAOS_SECONDS) fail(where, `forS and drainWithinS must end within the ${CHAOS_SECONDS} simulated seconds (they start at second ${CHAOS_AT})`)
  }
}

// the caps on instances, shards and the like
const checkCaps = (obj, fail) => {
  if (!isObject(obj.caps)) fail('caps', 'must be an object')
  else {
    for (const key of Object.keys(obj.caps)) if (![...CAP_KEYS, 'managed'].includes(key)) fail(`caps.${key}`, 'is not a known field')
    for (const key of CAP_KEYS) if (!isPositiveInt(obj.caps[key])) fail(`caps.${key}`, 'must be a positive integer')
    // Why: a server may be set up to start with `instances` and grow to `maxInstances`, so a ceiling below the start would clamp the same server twice differently
    if (isPositiveInt(obj.caps.instances) && isPositiveInt(obj.caps.maxInstances) && obj.caps.maxInstances < obj.caps.instances) fail('caps.maxInstances', 'must be at least caps.instances')
    if (obj.caps.managed !== undefined) {
      if (!isObject(obj.caps.managed)) fail('caps.managed', 'must be an object of block id to requests a second')
      else for (const [block, rps] of Object.entries(obj.caps.managed)) if (!/^[a-z0-9-]+$/.test(block) || !(isNum(rps) && rps > 0)) fail(`caps.managed.${block}`, 'must be a positive number of requests a second, for a block id')
    }
  }
}

// the starting text of each kind of file
const checkTemplates = (obj, fail) => {
  if (!isObject(obj.templates)) fail('templates', 'must be an object of file kind to template text')
  else {
    for (const [kind, text] of Object.entries(obj.templates)) {
      if (!TEMPLATE_KINDS.includes(kind)) fail(`templates.${kind}`, `is not a file kind (${TEMPLATE_KINDS.join(', ')})`)
      else if (!isText(text)) fail(`templates.${kind}`, 'must be a non-empty string')
      else if (Buffer.byteLength(text) > MAX_FILE_BYTES) fail(`templates.${kind}`, `must be at most ${MAX_FILE_BYTES} bytes, the size of a file`)
      else {
        const bad = textProblem(text)
        if (bad) fail(`templates.${kind}`, `line ${bad.line} ${bad.why}`)
      }
    }
    // the service template is what "not coded yet" is measured against (JUDGE.md 2)
    if (!isText(obj.templates.service)) fail('templates.service', 'is required')
  }
}

// the correctness tests, and that every contract function is called successfully by a visible one
const checkCorrectness = (obj, { functions, externals, claimId, fail }) => {
  // functions a visible test calls successfully (JUDGE.md 8.1: so every contract function has a profile)
  const called = new Set()
  if (!Array.isArray(obj.correctness) || obj.correctness.length === 0) fail('correctness', 'must be a non-empty array of tests')
  else {
    obj.correctness.forEach((t, i) => {
      const p = `correctness[${i}]`
      if (!isObject(t)) return fail(p, 'must be an object')
      for (const key of Object.keys(t)) if (!['id', 'title', 'hidden', 'steps'].includes(key)) fail(`${p}.${key}`, 'is not a known field')
      claimId(t.id, p)
      if (!isText(t.title) || t.title.length > TITLE_MAX) fail(`${p}.title`, `must be a non-empty string of at most ${TITLE_MAX} characters`)
      if (t.hidden !== undefined && typeof t.hidden !== 'boolean') fail(`${p}.hidden`, 'must be true or false')
      validateSteps(t.steps, p, { functions, externals, fail, called, visible: t.hidden !== true })
    })
    if (!obj.correctness.some((t) => isObject(t) && t.hidden !== true)) fail('correctness', 'must have at least one visible test')
    checkHttpErrors(obj.correctness, functions, fail)
    // JUDGE.md 8.1: validation names a function that no visible test calls successfully
    for (const name of functions.keys()) if (!called.has(name)) fail('correctness', `no visible test calls ${name} successfully (a call that is expected to fail does not count), so it would have no profile`)
  }
}

// Every error code a correctness test expects from a function with `http` must be listed in its http.errors, or the status check could not tell which status
// the problem means for it. Why a walk of its own: the steps are already validated one by one above, so this only reads the pairs "call, then expect {error}".
const checkHttpErrors = (tests, functions, fail) => {
  tests.forEach((t, i) => {
    if (!isObject(t) || !Array.isArray(t.steps)) return
    t.steps.forEach((step, j) => {
      if (!isObject(step)) return
      const next = t.steps[j + 1]
      const expected = Object.hasOwn(step, 'expect_query') ? step.expect : isObject(next) && Object.hasOwn(step, 'call') && !Object.hasOwn(next, 'expect_query') ? next.expect : undefined
      const name = Object.hasOwn(step, 'expect_query') ? step.expect_query : step.call
      const fn = typeof name === 'string' ? functions.get(name) : null
      if (!fn || !isObject(fn.http) || !isErrorExpect(expected) || typeof expected.error !== 'string' || expected.error === '$any') return
      const listed = Array.isArray(fn.http.errors) ? fn.http.errors : []
      if (!listed.some((e) => isObject(e) && e.code === expected.error)) fail(`correctness[${i}].steps[${j}]`, `expects the error "${expected.error}" from ${name}, which functions[].http.errors of ${name} does not list`)
    })
  })
}

// One chaos test (JUDGE.md 8.10): its events, its traffic shape and its pass criteria. Why every field is checked here: a typo in an event would leave a test that
// injects nothing and so passes every design, and a deadline past the 60 simulated seconds could never be told apart from "never".
const checkChaos = (t, p, obj, fail) => {
  const externals = new Set(Array.isArray(obj.externals) ? obj.externals.filter(isObject).map((x) => x.name) : [])
  if (!Array.isArray(t.events) || !t.events.length || t.events.length > CHAOS_MAX_EVENTS) fail(`${p}.events`, `must be a list of 1 to ${CHAOS_MAX_EVENTS} events`)
  else {
    t.events.forEach((e, j) => {
      const q = `${p}.events[${j}]`
      if (!isObject(e)) return fail(q, 'must be an object')
      for (const key of Object.keys(e)) if (!CHAOS_EVENT_KEYS.includes(key)) fail(`${q}.${key}`, 'is not a field of an event')
      if (!CHAOS_EVENT_KINDS.includes(e.kind)) fail(`${q}.kind`, `must be one of ${CHAOS_EVENT_KINDS.join(', ')}`)
      if (e.at !== undefined && !(Number.isInteger(e.at) && e.at >= 0 && e.at < CHAOS_SECONDS)) fail(`${q}.at`, `must be a whole second from 0 to ${CHAOS_SECONDS - 1}`)
      const at = Number.isInteger(e.at) ? e.at : 0
      if (e.until !== undefined && !(Number.isInteger(e.until) && e.until > at && e.until <= CHAOS_SECONDS)) fail(`${q}.until`, `must be a whole second after "at", up to ${CHAOS_SECONDS}`)
      if (e.kind !== 'split' && !isText(e.target)) fail(`${q}.target`, 'must say what the event hits (a part, a role or block, "each_part", a zone, "busiest_<role>" or an outside service)')
      else if (e.target !== undefined && !isText(e.target)) fail(`${q}.target`, 'must be text')
      if (e.kind === 'timeout' && isText(e.target) && !externals.has(e.target)) fail(`${q}.target`, `must be one of the problem's outside services (${[...externals].join(', ') || 'none'})`)
      if (e.kind === 'slow' && !(isNum(e.factor) && e.factor > 1 && e.factor <= MAX_SLOW_FACTOR)) fail(`${q}.factor`, `must be a number above 1 to ${MAX_SLOW_FACTOR} (how many times slower)`)
      if (e.kind !== 'slow' && e.factor !== undefined) fail(`${q}.factor`, 'is only for a slow event')
    })
  }
  if (t.traffic !== undefined) {
    const shape = isObject(t.traffic) ? t.traffic.shape : undefined
    if (!Object.hasOwn(CHAOS_SHAPES, shape)) fail(`${p}.traffic.shape`, `must be one of ${Object.keys(CHAOS_SHAPES).join(', ')}`)
    else {
      for (const [k, v] of Object.entries(t.traffic)) {
        if (!CHAOS_SHAPES[shape].includes(k)) fail(`${p}.traffic.${k}`, `is not a field of a ${shape} shape`)
        else if (k !== 'shape' && !(isNum(v) && v > 0 && v <= MAX_TRAFFIC_MULTIPLE)) fail(`${p}.traffic.${k}`, `must be a positive number of at most ${MAX_TRAFFIC_MULTIPLE}`)
      }
      if (shape === 'ramp' && !(isNum(t.traffic.from) && isNum(t.traffic.to))) fail(`${p}.traffic`, 'a ramp needs "from" and "to" (times the peak)')
      if (shape === 'spike' && !isNum(t.traffic.at)) fail(`${p}.traffic.at`, 'a spike needs "at" (the second it starts)')
    }
  }
  const pass = t.pass
  if (!isObject(pass)) return fail(`${p}.pass`, 'must be an object with maxErrorRate and recoverWithinS, or drainWithinS')
  for (const key of Object.keys(pass)) if (!CHAOS_PASS_KEYS.includes(key)) fail(`${p}.pass.${key}`, `is not a pass criterion (${CHAOS_PASS_KEYS.join(', ')})`)
  if (pass.maxErrorRate === undefined && pass.drainWithinS === undefined) fail(`${p}.pass`, 'must ask for something: maxErrorRate, drainWithinS or both')
  if (pass.maxErrorRate !== undefined && !(isNum(pass.maxErrorRate) && pass.maxErrorRate >= 0 && pass.maxErrorRate <= 1)) fail(`${p}.pass.maxErrorRate`, 'must be a share from 0 to 1 (0.01 is 1 %)')
  if (pass.recoverWithinS !== undefined && (pass.maxErrorRate === undefined || !(Number.isInteger(pass.recoverWithinS) && pass.recoverWithinS >= 0 && pass.recoverWithinS <= CHAOS_SECONDS))) fail(`${p}.pass.recoverWithinS`, `must be a whole number of seconds up to ${CHAOS_SECONDS}, and goes with maxErrorRate`)
  if (pass.drainWithinS !== undefined) {
    if (!(Number.isInteger(pass.drainWithinS) && pass.drainWithinS >= 1)) fail(`${p}.pass.drainWithinS`, 'must be a whole number of seconds from 1')
    else if (Array.isArray(t.events)) {
      // measured from the end of the last event: it has to be checkable inside the run
      const end = Math.max(...t.events.filter(isObject).map((e) => (Number.isInteger(e.until) ? e.until : Number.isInteger(e.at) ? e.at : 0)))
      if (end + pass.drainWithinS > CHAOS_SECONDS) fail(`${p}.pass.drainWithinS`, `ends at second ${end + pass.drainWithinS}, after the ${CHAOS_SECONDS} simulated seconds`)
    }
  }
}

// the scale tests
const checkScale = (obj, { claimId, fail }) => {
  // Why optional: a file with no `scale` gets the generic five (JUDGE.md 8.9); a present array, even an empty one, is the problem's own choice
  if (obj.scale === undefined) return
  if (!Array.isArray(obj.scale)) fail('scale', 'must be an array (leave it out for the generic scale tests)')
  else {
    if (obj.scale.length > MAX_SCALE_TESTS) fail('scale', `has ${obj.scale.length} tests, at most ${MAX_SCALE_TESTS} are allowed`)
    obj.scale.forEach((t, i) => {
      const p = `scale[${i}]`
      if (!isObject(t)) return fail(p, 'must be an object')
      claimId(t.id, p)
      const allowed = SCALE_KEYS[t.kind]
      if (!allowed) return fail(`${p}.kind`, `must be one of ${Object.keys(SCALE_KEYS).join(', ')}`)
      for (const key of Object.keys(t)) if (!allowed.includes(key)) fail(`${p}.${key}`, `is not a field of a ${t.kind} test`)
      if (t.title !== undefined && (!isText(t.title) || t.title.length > TITLE_MAX)) fail(`${p}.title`, `must be a non-empty string of at most ${TITLE_MAX} characters`)
      if (t.hidden !== undefined && typeof t.hidden !== 'boolean') fail(`${p}.hidden`, 'must be true or false')
      if (t.kind === 'load' || t.kind === 'failure') {
        if (!(isNum(t.scale) && t.scale > 0 && t.scale <= MAX_TRAFFIC_MULTIPLE)) fail(`${p}.scale`, `must be a positive number of at most ${MAX_TRAFFIC_MULTIPLE} (1 = the peak)`)
      }
      if (t.kind === 'load' && t.allowBacklog !== undefined && typeof t.allowBacklog !== 'boolean') fail(`${p}.allowBacklog`, 'must be true or false')
      if (t.kind === 'stress' && !(isNum(t.minHeadroom) && t.minHeadroom >= 1 && t.minHeadroom <= MAX_TRAFFIC_MULTIPLE)) fail(`${p}.minHeadroom`, `must be a number from 1 to ${MAX_TRAFFIC_MULTIPLE} (times the peak)`)
      if (t.kind === 'failure' && !REMOVE_MODES.includes(t.remove)) fail(`${p}.remove`, `must be one of ${REMOVE_MODES.join(', ')}`)
      if (t.kind === 'chaos') checkChaos(t, p, obj, fail)
    })
  }
}

// Checks one judge file and returns every problem, each starting with the file and the path of the field ("x.json: functions[1].share ...").
// file is the path under the judge folder, like "restaurant-search.json"
const validateJudge = (obj, file) => {
  const errors = []
  // every problem is collected with its file and path, so one run of the validator lists all of them
  const fail = (path, msg) => errors.push(`${file}: ${path} ${msg}`)
  if (!isObject(obj)) return [`${file}: must be a JSON object`]
  if (obj.hldHandler !== undefined) checkHldProfile(obj.hldHandler, 'hldHandler', fail)
  for (const key of Object.keys(obj)) if (!TOP_KEYS.includes(key)) fail(key, 'is not a known field')

  // Why checked and not just allowed: a note that is not text, or an empty one, is a note nobody wrote; and a hidden test's reason may name what it guards,
  // so the file must say nothing here that publicJudge would carry out (it copies fields by name, so `_why` never leaves the server)
  if (obj._why !== undefined && (!isObject(obj._why) || !Object.values(obj._why).every(isText))) fail('_why', 'must be an object of non-empty strings, one reason per figure or test')

  const name = file.replace(/\.json$/, '')
  if (!isSlug(obj.slug)) fail('slug', 'must match ^[a-z0-9][a-z0-9-]{0,63}$')
  else if (obj.slug !== name) fail('slug', `"${obj.slug}" must equal the file name "${name}"`)
  if (obj.format !== FORMAT) fail('format', `must be ${FORMAT}`)
  if (!isPositiveInt(obj.version)) fail('version', 'must be a positive integer')
  // JUDGE.md 8.1: Python is the only language until C++ and Java follow
  if (obj.language !== 'python') fail('language', 'must be "python"')

  const types = checkTypes(obj, fail)
  const clientIds = checkClients(obj, fail)
  const externals = checkExternals(obj, fail)
  const functions = checkFunctions(obj, { types, clientIds, fail })

  if (!isObject(obj.traffic) || Object.keys(obj.traffic).some((k) => k !== 'peakRps') || !(isNum(obj.traffic.peakRps) && obj.traffic.peakRps > 0)) fail('traffic', 'must be { peakRps } with a positive number')
  checkTopics(obj, fail)
  checkGeneric(obj, fail)
  checkCaps(obj, fail)
  checkTemplates(obj, fail)

  const testIds = new Set()
  // a test id is unique in the file and never starts with the prefix the judge's own tests use, so a result names exactly one test
  const claimId = (id, p) => {
    if (typeof id !== 'string' || !TEST_ID_REGEX.test(id)) return fail(`${p}.id`, `must match ${TEST_ID_REGEX.source}`)
    if (id.startsWith(GENERIC_ID_PREFIX)) return fail(`${p}.id`, `must not start with "${GENERIC_ID_PREFIX}", which the judge's own tests use`)
    if (testIds.has(id)) return fail(`${p}.id`, `"${id}" is used twice`)
    testIds.add(id)
  }
  checkCorrectness(obj, { functions, externals, claimId, fail })
  checkScale(obj, { claimId, fail })
  return errors
}

// a type text must parse, and every name in it must be a declared type; `types` is the file's (maybe invalid) record types
const typeProblems = (text, types, path, fail) => {
  const parsed = parseType(text)
  if (parsed.error) return fail(path, parsed.error)
  for (const n of namedIn(parsed.type)) if (!Object.hasOwn(types, n)) fail(path, `names the type ${n}, which the file does not declare`)
}

// one test's steps (JUDGE.md 5.3.1): each has exactly the keys its kind takes, calls name contract functions with the right
// number of arguments, and a `$name` refers to a result an earlier call remembered
const validateSteps = (steps, p, { functions, externals, fail, called, visible }) => {
  if (!Array.isArray(steps) || steps.length === 0) return fail(`${p}.steps`, 'must be a non-empty array')
  if (steps.length > MAX_STEPS) return fail(`${p}.steps`, `must have at most ${MAX_STEPS} steps`)
  const remembered = new Set()
  // Why a second set: the runner remembers a result only when the call succeeded, so a name given to a call that is expected to
  // fail never holds anything; it is kept apart only to say that in the message, not "no earlier call" (which is also false)
  const failing = new Set()
  // a `$name` in a step must refer to a name an earlier call remembered, so the mistake is found at load and not when a reader runs it
  const checkRefs = (value, at) =>
    eachString(value, (text) => {
      const m = REF.exec(text)
      if (!m || isTypeWord(text) || remembered.has(m[1])) return
      fail(at, failing.has(m[1]) ? `refers to ${text}, but the call remembered as ${m[1]} is expected to fail, so it returns nothing to remember` : `refers to ${text}, but no earlier call was remembered as ${m[1]}`)
    })
  // a call must name a function of the problem and give as many arguments as it has parameters
  const callOk = (name, args, at) => {
    const fn = typeof name === 'string' ? functions.get(name) : null
    if (!fn) return fail(at, `calls ${JSON.stringify(name)}, which is not one of the problem's functions`)
    if (!Array.isArray(args)) return fail(`${at}.args`, 'must be an array')
    if (Array.isArray(fn.params) && args.length !== fn.params.length) fail(`${at}.args`, `must have ${fn.params.length} argument${fn.params.length === 1 ? '' : 's'}, as ${name} has`)
    checkRefs(args, `${at}.args`)
  }
  // a step has only the keys of its own kind, so a misplaced key is refused instead of ignored
  const only = (step, keys, at) => {
    for (const key of Object.keys(step)) if (!keys.includes(key)) fail(`${at}.${key}`, 'is not a field of this step')
  }
  steps.forEach((step, i) => {
    const at = `${p}.steps[${i}]`
    if (!isObject(step)) return fail(at, 'must be an object')
    // the same rule the runner uses (steps.js); expect_query carries its own `expect`, so that pair is one step
    const { kind, kinds } = stepKind(step)
    if (!kind || kinds.length !== kindKeysOf(kind)) return fail(at, `must be exactly one step (${STEP_KINDS.join(', ')})`)
    switch (kind) {
      case 'call': {
        only(step, ['call', 'args', 'as'], at)
        callOk(step.call, step.args, at)
        // a call is successful unless the very next step expects an error (JUDGE.md 8.1)
        const next = steps[i + 1]
        const expectsError = isObject(next) && Object.hasOwn(next, 'expect') && !Object.hasOwn(next, 'expect_query') && isErrorExpect(next.expect) && next.expect.orOk !== true
        if (step.as !== undefined) {
          if (typeof step.as !== 'string' || !IDENT_REGEX.test(step.as)) fail(`${at}.as`, 'must be a name')
          else if (expectsError) failing.add(step.as)
          else remembered.add(step.as)
        }
        if (visible && functions.has(step.call) && !expectsError) called.add(step.call)
        break
      }
      case 'expect':
        only(step, ['expect'], at)
        checkRefs(step.expect, `${at}.expect`)
        break
      case 'deliver':
        only(step, ['deliver'], at)
        if (step.deliver !== true) fail(`${at}.deliver`, 'must be true')
        break
      case 'advance':
        only(step, ['advance'], at)
        try {
          parseDuration(step.advance)
        } catch (e) {
          fail(`${at}.advance`, 'must be a duration such as "10m", "30s", "1500ms", "2h" or "1d"')
        }
        break
      case 'fault':
        faultProblems(step, at, externals, fail, only)
        break
      case 'expect_external': {
        only(step, ['expect_external', 'times', 'with'], at)
        const [name, fn, ...rest] = typeof step.expect_external === 'string' ? step.expect_external.split('.') : []
        if (!externals.has(name) || !fn || rest.length) fail(`${at}.expect_external`, `must be "outside service.function" of one of the problem's outside services (${[...externals].join(', ') || 'none'})`)
        if (step.times !== undefined && !(Number.isInteger(step.times) && step.times >= 0)) fail(`${at}.times`, 'must be a whole number from 0')
        if (step.with !== undefined && !Array.isArray(step.with)) fail(`${at}.with`, 'must be an array of arguments (null matches any)')
        else checkRefs(step.with, `${at}.with`)
        break
      }
      default: {
        only(step, ['expect_query', 'args', 'expect'], at)
        callOk(step.expect_query, step.args, at)
        checkRefs(step.expect, `${at}.expect`)
        if (visible && functions.has(step.expect_query) && !isErrorExpect(step.expect)) called.add(step.expect_query)
      }
    }
  })
}

// checks one fault step: the object form (a part that fails) or one of the one-word faults with its own keys
const faultProblems = (step, at, externals, fail, only) => {
  // Why an object: `{ "fail": part, "with": how, "calls": n }` says which part fails, how and for how many calls (JUDGE.md 5.3.1); the other faults are one word
  if (isObject(step.fault)) {
    only(step, ['fault'], at)
    const f = step.fault
    const here = `${at}.fault`
    for (const key of Object.keys(f)) if (!['fail', 'with', 'calls'].includes(key)) fail(`${here}.${key}`, 'is not a known field (fail, with, calls)')
    if (f.fail !== '$cache' && f.fail !== '$store' && !(typeof f.fail === 'string' && NAME_REGEX.test(f.fail))) fail(`${here}.fail`, 'must be "$cache", "$store" or the name of a store or cache file')
    if (f.with !== 'error' && f.with !== 'timeout') fail(`${here}.with`, 'must be "error" or "timeout"')
    if (f.calls !== undefined && !isPositiveInt(f.calls)) fail(`${here}.calls`, 'must be a positive integer')
    return
  }
  if (!FAULTS.includes(step.fault)) return fail(`${at}.fault`, `must be one of ${FAULTS.join(', ')}`)
  if (step.fault === 'duplicate_delivery') {
    only(step, ['fault', 'topic', 'count'], at)
    if (typeof step.topic !== 'string' || !NAME_REGEX.test(step.topic)) fail(`${at}.topic`, 'must be the name of a topic file')
    if (step.count !== undefined && !isPositiveInt(step.count)) fail(`${at}.count`, 'must be a positive integer')
  } else if (step.fault === 'external') {
    only(step, ['fault', 'name', 'fn', 'behaviour', 'times'], at)
    if (!externals.has(step.name)) fail(`${at}.name`, `must be one of the problem's outside services (${[...externals].join(', ') || 'none'})`)
    if (typeof step.fn !== 'string' || !step.fn) fail(`${at}.fn`, 'must be a function name')
    if (!(typeof step.behaviour === 'string' || isObject(step.behaviour))) fail(`${at}.behaviour`, 'must be a behaviour name of the mock, or { result } or { error, message }')
    if (step.times !== undefined && !isPositiveInt(step.times)) fail(`${at}.times`, 'must be a positive integer')
  } else only(step, ['fault'], at)
}

// What GET /problems/:slug/judge serves (JUDGE.md 10): everything Run needs for the visible tests, and only { id, title } of the
// hidden ones. Built once at startup. A hidden scale test without a title shows its id.
// Every test carries its `group` ('generic' for the ones the judge derives, JUDGE.md 8.9), so the page can show the two apart; a hidden one is still only { id, title, group }.
const publicJudge = (j) => {
  const scale = scaleOf(j)
  const visibleCorrectness = j.correctness.filter((t) => t.hidden !== true)
  // a test with no group is the problem's own
  const groupOf = (t) => t.group || PROBLEM
  const visibleTests = [...visibleCorrectness, ...scale.filter((t) => t.hidden !== true)].map((t) => ({ ...t, group: groupOf(t) }))
  // the generic correctness tests are hidden and derived from the visible scenarios, so the public file lists them without their steps
  const hiddenTests = [...j.correctness.filter((t) => t.hidden === true), ...genericTests(j, visibleCorrectness), ...scale.filter((t) => t.hidden === true)].map((t) => ({ id: t.id, title: t.title || t.id, group: groupOf(t) }))
  return {
    version: j.version,
    language: j.language,
    types: j.types,
    clients: j.clients,
    functions: j.functions,
    traffic: j.traffic,
    caps: j.caps,
    externals: j.externals,
    // the HLD judge runs in the browser too, so Run needs the consumers' profile (functions carry their own `hld`)
    ...(j.hldHandler && { hldHandler: j.hldHandler }),
    templates: j.templates,
    tests: { visible: visibleTests, hidden: hiddenTests },
  }
}

module.exports = { validateJudge, publicJudge }
