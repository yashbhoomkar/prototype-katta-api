// TestKind `probes` (L-G16): requests nobody wrote, made from the written tests and the description's own words, each
// answer judged by the behaviour model. Why: the written tests show each rule once; a wrong design keeps to them and
// breaks past a limit, for another key, on a repeat, on a full page or with a kept copy.
// Why the model decides every answer: no probe states what is right, so a probe can only fail where the description
// (as model.py reads it) does.
'use strict'

const { runTest } = require('../run')
const { pythonSteps } = require('../steps')
const { names } = require('../../contract/shapes')
const { isRead, scenariosOf } = require('./sequences')

// Why these caps: each run is a new world, and judging a design must stay well under a minute
const MAX_PER_FAMILY = { retry: 8, limits: 24, replay: 14, scope: 14, twin: 3, again: 6, bulk: 8, stale: 3 }
// Why eleven: "10" sorts before "2" as text and after it as a number, so an order by the wrong one shows
const BULK = 11

const clone = (v) => (v === undefined ? v : structuredClone(v))
const withStep = (s, patch) => ({ ...s, ...patch })
const literal = (v) => typeof v !== 'string' || !v.startsWith('$')

// The endpoint of a step in problem.yaml and the values its path carries. Why by position: a step has a filled path
function partsOf(problem, step) {
  const ep = problem.endpoints.find((e) => `${e.method} ${e.path}` === step.endpoint)
  if (!ep) return null
  const template = ep.path.split('/')
  const path = step.path.split('/')
  const params = template.flatMap((t, i) => (t.startsWith('{') ? [{ name: t.slice(1, -1), at: i, value: path[i] }] : []))
  return { ep, params }
}

const shapeOf = (ep, where, name) => (where === 'path' ? (ep.request.path_params || {})[name] : where === 'query' ? (ep.request.query || {})[name] : ((ep.request.body || {}).fields || {})[name]) || {}

// Every named value of one request: [{ where, name, value }]
function slotsOf(problem, step) {
  const found = partsOf(problem, step)
  if (!found) return []
  const of = (where, object) => (object && typeof object === 'object' && !Array.isArray(object) ? Object.entries(object).map(([name, value]) => ({ where, name, value })) : [])
  return [...found.params.map((p) => ({ where: 'path', name: p.name, value: p.value, at: p.at })), ...of('body', step.body), ...of('query', step.query)]
}

// The step with one slot set to `value`
function setSlot(step, slot, value) {
  if (slot.where === 'path') {
    const path = step.path.split('/')
    path[slot.at] = typeof value === 'string' && value.startsWith('$') ? value : encodeURIComponent(String(value))
    return withStep(step, { path: path.join('/') })
  }
  return withStep(step, { [slot.where]: { ...step[slot.where], [slot.name]: value } })
}

// Why the slot by its name, wherever it stands: a day added in a body is the day closed and read in a path
function rename(problem, steps, name, from, to) {
  return steps.map((step) => (step.type !== 'send' ? step : slotsOf(problem, step).reduce((s, slot) => (slot.name === name && slot.value === from ? setSlot(s, slot, to) : s), step)))
}

// ---- what the description says ------------------------------------------------------------------------------------

// Every rule of the description: the general ones, then those of each endpoint. Why both: a delay or a limit may be
// written at the endpoint alone, and a probe that misses it does not wait long enough and lets a wrong design pass
function rulesOf(problem) {
  return [...(problem.rules || []), ...(problem.endpoints || []).flatMap((ep) => ep.rules || [])].join(' ')
}

// Whether a rule says that something happens one time only. Why not "at once" (right away) and not "Once a link has
// expired" (after): neither forbids a second time
function saysOnce(problem) {
  return /(?<!at )\bonce\b(?! (?:a|an|the|that|it) )/i.test(rulesOf(problem))
}

// The longest "N seconds" or "N minutes" of the rules, in ms. Why: a kept copy or a queue may be that late, so the
// probes wait it out before they read. Why ten minutes at most: a longer time is a lifetime, not a delay
function lagOf(problem) {
  const text = rulesOf(problem)
  const found = [...text.matchAll(/(\d+)\s*(second|minute)s?/g)].map((m) => Number(m[1]) * (m[2] === 'minute' ? 60 : 1)).filter((s) => s <= 600)
  return (Math.max(0, ...found) + 1) * 1000
}

// Whole numbers of the rules that can be the size of a page or of a list. Why from 4 to 60: smaller ones are reached
// by the written tests, larger ones would make a run too long. Why "5th" too: "the 5th wrong try locks" is a limit of
// 5. Why not "6 digits": that is the length of a code
function sizesOf(problem) {
  const text = rulesOf(problem)
  const found = [...text.matchAll(/\b(\d+)(?:st|nd|rd|th)?\b(?!\s*(?:second|minute|hour|day|ms|cents|year|digit))/g)].map((m) => Number(m[1])).filter((n) => n >= 4 && n <= 60)
  // Why "at most N" up to a hundred too: a list that is never cut shows only past its limit
  const most = [...text.matchAll(/at most (\d+)(?!\s*(?:second|minute|hour|day|cents))/gi)].map((m) => Number(m[1])).filter((n) => n > 60 && n <= 100)
  return [...new Set([...most.slice(0, 1), ...found])].slice(0, 2)
}

const DATE = /^\d{4}-\d{2}-\d{2}$/

// The values just inside (`ok`) and outside what a `when` of the endpoint says about this field: [{ v, ok }].
// Why from the words: "below 1 or above 1000000" is the only place most limits are written
function edgesOf(ep, slot) {
  const errors = (ep.errors || []).filter((e) => e.status >= 400 && e.status < 500)
  const named = errors.filter((e) => names(String(e.when), slot.name))
  // Why clause by clause: "metres is below 0 or above 2000, or part_no is below 1" says two things of two fields
  const text = named.flatMap((e) => {
    let mine = false
    // Why a clause without a subject belongs to the one before: "starts_on is not a date, or is after 2100-12-31"
    return String(e.when).replace(/(\d),(\d)/g, '$1$2').split(/, (?:or |and )|; /).filter((c) => { mine = names(c, slot.name) || (mine && /^(is|are|has)\b/.test(c)); return mine })
  }).join(' ; ')
  if (!text) return []
  const out = []
  // Why apart: a value outside is refused and may keep its key; a value inside is applied, so it needs a key of its own
  const bad = (...values) => out.push(...values.map((v) => ({ v, ok: false })))
  const good = (...values) => out.push(...values.map((v) => ({ v, ok: true })))
  const v = slot.value
  if (typeof v === 'number') {
    for (const m of text.matchAll(/below (-?\d+|zero)/g)) { const n = m[1] === 'zero' ? 0 : Number(m[1]); bad(n - 1); good(n) }
    for (const m of text.matchAll(/above (\d+)/g)) { bad(Number(m[1]) + 1); good(Number(m[1])) }
    for (const m of text.matchAll(/(-?\d+) to (-?\d+)/g)) { bad(Number(m[1]) - 1, Number(m[2]) + 1); good(Number(m[1]), Number(m[2])) }
  }
  if (typeof v === 'string') {
    if (DATE.test(v) || /YYYY-MM-DD|year-month-day/.test(text)) bad('2026-02-30', '2026-13-01', '20261201', '2026-2-3')
    for (const m of text.matchAll(/after (\d{4}-\d{2}-\d{2})/g)) { good(m[1]); bad(new Date(Date.parse(`${m[1]}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) }
    if (/x_y/.test(text)) { bad('01_2', '10000_1', '1_2_3', '1'); good('9999_0') }
    if (/empty|spaces|no letter|nothing/.test(text)) bad('', '   ')
    for (const m of text.matchAll(/(?:longer|more) than (\d+)/g)) { const n = Number(m[1]); if (n <= 20000) { good('a'.repeat(n)); bad('a'.repeat(n + 1)) } }
    for (const m of text.matchAll(/(\d+) to (\d+) (?:letters|digits|characters)/g)) {
      const of = (n) => (/digits/.test(m[0]) ? '7' : 'a').repeat(n)
      const [lo, hi] = [Number(m[1]), Number(m[2])]
      if (hi < 2000) { good(of(lo), of(hi)); bad(of(hi + 1), ...(lo > 1 ? [of(lo - 1)] : [])) }
    }
  }
  if (Array.isArray(v)) {
    const item = (i) => {
      const first = v[0]
      if (typeof first === 'string') return /^\d+_\d+$/.test(first) ? `${i}_${i}` : `${first}${i}`
      if (first && typeof first === 'object') return Object.fromEntries(Object.entries(first).map(([k, x]) => [k, typeof x === 'string' ? `${x}${i}` : x]))
      return first ?? i
    }
    const many = (n) => Array.from({ length: n }, (_, i) => item(i))
    for (const m of text.matchAll(/(?:more than|over) (\d+)/g)) if (Number(m[1]) <= 3000) { good(many(Number(m[1]))); bad(many(Number(m[1]) + 1)) }
    for (const m of text.matchAll(/(\d+) to (\d+) (?:different )?(?:options|names|entries)/g)) { good(many(Number(m[1])), many(Number(m[2]))); bad(many(Number(m[1]) - 1), many(Number(m[2]) + 1)) }
    good([])
    if (v.length) good([...v, v[0]])
    // Why the items too: a limit on one item of a list is stated on the list
    if (/x_y/.test(text)) bad(['01_2'], ['10000_1'], ['1_2_3'], [...v, 'x'])
  }
  return [...new Map(out.map((x) => [JSON.stringify(x.v), x])).values()].filter((x) => JSON.stringify(x.v) !== JSON.stringify(v))
}

// ---- other values ---------------------------------------------------------------------------------------------------

function fits(shape, v) {
  if (typeof v === 'string') return (!shape.pattern || new RegExp(shape.pattern).test(v)) && v.length <= (shape.max_length ?? 1e9) && (!shape.enum || shape.enum.includes(v))
  return v >= (shape.min ?? -Infinity) && v <= (shape.max ?? Infinity)
}

// The i-th other value of a string, or null. Why by its form: a date stays a date and a digit string stays digits
function other(shape, value, i) {
  if (typeof value !== 'string' || !literal(value)) return null
  let out
  if (shape.enum) out = shape.enum[(shape.enum.indexOf(value) + i) % shape.enum.length]
  else if (DATE.test(value) && !Number.isNaN(Date.parse(value))) out = new Date(Date.parse(`${value}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10)
  else if (/^\d+_\d+$/.test(value)) out = value.replace(/\d+$/, (d) => String((Number(d) + i) % 10000))
  else if (/^\d+$/.test(value)) out = String((BigInt(value) + BigInt(i)) % 10n ** BigInt(value.length)).padStart(value.length, '0')
  else out = /\d+$/.test(value) ? value.replace(/\d+$/, (d) => String(Number(d) + i)) : `${value}${i + 1}`
  if (out !== value && fits(shape, out)) return out
  const short = value.slice(0, -1) + String((i + 1) % 10)
  return short !== value && fits(shape, short) ? short : null
}

// A number near `value` that the description still allows. Why near: it must reach the same branch
function nudge(ep, slot, step) {
  const shape = shapeOf(ep, slot.where, slot.name)
  const outside = (n) => (ep.errors || []).some((e) => names(String(e.when), slot.name)
    && [...String(e.when).replace(/(\d),(\d)/g, '$1$2').matchAll(/above (\d+)/g)].some((m) => n > Number(m[1])))
  for (const n of [slot.value + step, slot.value - step]) if (n >= 0 && fits(shape, n) && !outside(n)) return n
  return slot.value
}

// The step with every number of its body changed by `by`
const otherNumbers = (problem, step, by) => slotsOf(problem, step).filter((s) => s.where === 'body' && typeof s.value === 'number')
  .reduce((out, slot) => setSlot(out, slot, nudge(partsOf(problem, step).ep, slot, by)), step)

// Why these names: what tells one thing from another, as against what it holds
const KEY_NAME = /(^|_)(id|key|name|code|product|person|driver|guest|viewer|friend|customer|day|no|number)$/

// The slots of a write that can name a second thing of the same kind
function keySlots(problem, step) {
  const found = partsOf(problem, step)
  if (!found) return []
  const all = slotsOf(problem, step).filter((s) => typeof s.value === 'string' && literal(s.value) && s.where !== 'query')
  const keys = all.filter((s) => KEY_NAME.test(s.name))
  const last = all.filter((s) => s.where === 'path').slice(-1)
  return [...new Map([...keys, ...last].map((s) => [`${s.where}.${s.name}`, s])).values()]
}

// ---- the probes -----------------------------------------------------------------------------------------------------

function families(problem, scenarios) {
  // Why the whole description: what a refusal or a repeat does is often said at the endpoint, not among the rules
  const rules = JSON.stringify(problem)
  // Why only when the description says so: otherwise a repeat with other content is outside the contract, and two
  // right designs may answer it differently
  const changedRepeats = /even (with|if|when)|another (time|amount|value|seller)|gets the first|the first \w+ (again|counts|wins)/i.test(rules)
  const refusedRetries = /refus|retry|not remembered/i.test(rules)
  const wait = { type: 'advance', ms: lagOf(problem) }
  const out = { retry: [], limits: [], replay: [], scope: [], twin: [], again: [], bulk: [], stale: [] }
  const sends = (s) => s.filter((x) => x.type === 'send')
  const writesOf = (s) => sends(s).filter((x) => !isRead(x))
  const readsOf = (s) => [...new Map(sends(s).filter(isRead).map((x) => [JSON.stringify([x.path, x.query]), x])).values()]
  // Why the other scenarios' reads too: a test of one write may read nothing back
  const allReads = readsOf(scenarios.flat()).filter((r) => !JSON.stringify([r.path, r.query, r.body]).includes('"$') && !r.path.includes('$'))
  const reads = (s) => [...new Map([...readsOf(s), ...allReads].map((r) => [JSON.stringify([r.path, r.query]), r])).values()].slice(0, 8)
  const endOf = (s) => [wait, ...reads(s)]
  // The first write of each endpoint and the scenario it stands in
  const firsts = new Map()
  for (const s of scenarios) s.forEach((x, i) => {
    if (x.type !== 'send') return
    const seen = firsts.get(x.endpoint) || []
    // Why two places per endpoint: the first test often sends into an empty service, a later one into a filled one
    if (seen.length < 2 && !seen.some((f) => f.s === s)) firsts.set(x.endpoint, [...seen, { s, i }])
  })

  for (const [, places] of firsts) {
    const { s, i } = places[0]
    const step = s[i]
    const found = partsOf(problem, step)
    if (!found) continue
    for (const slot of slotsOf(problem, step)) {
      // Why without a key value the test itself sends: that item would get a second content, which no rule covers
      const used = KEY_NAME.test(slot.name) ? s.filter((x) => x.type === 'send').flatMap((x) => slotsOf(problem, x)).filter((x) => x.name === slot.name).map((x) => x.value) : []
      const edges = edgesOf(found.ep, slot).filter((e) => !e.ok || !used.includes(e.v))
      if (edges.length) {
        const bad = edges.filter((e) => !e.ok).map((e) => setSlot(step, slot, e.v))
        // Why new keys for the values inside: the same key again would be a repeat with other content. A value inside
        // is left out when no new key can be given: a PUT sets, a key is its own, and a create without any id is new
        const nameless = !slotsOf(problem, step).some((x) => x.name !== slot.name && (x.where === 'path' || /(^|_)(id|key|no)$/.test(x.name)))
        const good = edges.filter((e) => e.ok).flatMap((e, k) => {
          if (step.method === 'PUT' || KEY_NAME.test(slot.name) || nameless) return [setSlot(step, slot, e.v)]
          const moved = keySlots(problem, step).filter((x) => x.name !== slot.name)
            .reduce((item, x) => { const v = other(shapeOf(found.ep, x.where, x.name), x.value, k + 1); return v === null ? item : setSlot(item, x, v) }, step)
          return moved === step ? [] : [setSlot(moved, slot, e.v)]
        })
        // Why the refused ones before the request itself: a refused request must leave its key free
        out.limits.push([...s.slice(0, i), ...bad, step, ...endOf(s), ...good.flatMap((item) => [item, ...endOf(s)]), ...s.slice(i + 1), ...endOf(s)])
      }
      // Why the largest amount the field takes first: more than there is must be refused and must not be remembered,
      // and only an endpoint that can refuse so (409) has something to remember
      if (refusedRetries && typeof slot.value === 'number' && slot.where === 'body' && (found.ep.errors || []).some((e) => e.status === 409)) {
        const huge = shapeOf(found.ep, 'body', slot.name).max ?? slot.value + 1_000_000
        // Why refused twice: each of the two server copies then has refused it, whichever one the retry reaches
        if (huge > slot.value) out.retry.push([...s.slice(0, i), setSlot(step, slot, huge), setSlot(step, slot, huge), step, ...s.slice(i + 1), ...endOf(s)])
      }
    }
  }

  for (const s of scenarios) {
    const writes = writesOf(s)
    if (!writes.length) continue
    // Why the same writes again after all of them, with other numbers, and after a write of another key: a repeat
    // gives the first answer, whatever happened since
    out.replay.push([...s, wait, ...writes, ...endOf(s), ...(changedRepeats ? [...writes.map((w) => otherNumbers(problem, w, 1)), ...endOf(s)] : [])])
    const fresh = writes.flatMap((w) => keySlots(problem, w).slice(0, 2).flatMap((slot) => {
      const v = other(shapeOf(partsOf(problem, w).ep, slot.where, slot.name), slot.value, 3)
      return v === null ? [] : [setSlot(otherNumbers(problem, w, 1), slot, v)]
    }))
    if (fresh.length) out.replay.push([...s, ...fresh, wait, ...writes, ...endOf(s)])
    for (const w of writes) {
      for (const slot of keySlots(problem, w)) {
        const shape = shapeOf(partsOf(problem, w).ep, slot.where, slot.name)
        const values = [other(shape, slot.value, 1), slot.value.toUpperCase()].filter((v) => v !== null && v !== slot.value && fits(shape, v))
        for (const v of values) {
          const twin = rename(problem, s, slot.name, slot.value, v)
          out.scope.push({ key: `${w.endpoint} ${slot.name} ${v === slot.value.toUpperCase()}`, steps: [...s, wait, ...twin, ...endOf(twin), ...reads(s)] })
        }
      }
    }
    // Why the whole test twice with new captures: the same names under a second thing the service made (another card)
    const captured = sends(s).flatMap((x) => x.captures.map((c) => c.name))
    if (captured.length) {
      const again = s.map((x) => {
        if (x.type !== 'send') return x
        const text = JSON.stringify({ path: x.path, body: x.body, query: x.query }).replace(/\$([a-z_][a-z0-9_]*)/g, (m, n) => (captured.includes(n) ? `$${n}_2` : m))
        return { ...x, ...JSON.parse(text), captures: x.captures.map((c) => ({ ...c, name: `${c.name}_2` })) }
      })
      out.twin.push([...s, ...again, ...endOf(s), ...endOf(again)])
    }
  }

  // Why six times with another string, then the right request: tries are counted, and a count must block only what
  // the description says
  for (const [, places] of firsts) {
    for (const { s, i } of places) {
      const step = s[i]
      // Why only where the description refuses for tries or for who asks: elsewhere a repeat with another string is
      // outside the contract
      if (isRead(step) || !partsOf(problem, step) || !partsOf(problem, step).ep.errors?.some((e) => [401, 403, 423, 429].includes(e.status))) continue
      for (const slot of slotsOf(problem, step).filter((x) => x.where === 'body' && typeof x.value === 'string')) {
        const v = literal(slot.value) ? other(shapeOf(partsOf(problem, step).ep, 'body', slot.name), slot.value, 1) : '0000'
        if (v === null) continue
        const bad = setSlot(step, slot, v)
        out.again.push([...s.slice(0, i), step, bad, step, ...Array(6).fill(bad), step, bad, ...endOf(s)])
      }
    }
  }

  const sizes = [BULK, ...sizesOf(problem)]
  for (const [, places] of firsts) {
    const { s, i } = places[places.length - 1]
    const step = s[i]
    if (isRead(step)) continue
    const found = partsOf(problem, step)
    if (!found) continue
    for (const slot of keySlots(problem, step).slice(0, 2)) {
      const shape = shapeOf(found.ep, slot.where, slot.name)
      for (const n of sizes) {
        const many = []
        for (let k = 1; k <= n + 1; k++) {
          const v = other(shape, slot.value, k)
          if (v === null) break
          // Why numbers in pairs: two equal times test the order of a tie, and unequal amounts the rounding
          let item = setSlot(step, slot, v)
          for (const x of slotsOf(problem, step).filter((y) => y.where === 'body' && typeof y.value === 'number')) item = setSlot(item, x, nudge(found.ep, x, k % 3 === 0 ? -1 : 0 + Math.floor(k / 2) * (/(^|_)(at|time)$/.test(x.name) ? 1 : 0)))
          many.push(item)
        }
        if (!many.length) continue
        const looks = reads(s).flatMap((r, at) => {
          const ep = partsOf(problem, r)
          const next = ep && ((ep.ep.response.body || {}).fields || {}).next
          const by = ep && Object.keys(ep.ep.request.query || {})[0]
          // Why the next page too: the second page begins where the first ended
          return next && by ? [{ ...r, captures: [{ name: `pg_${at}_${n}`, path: ['next'], unless: 'end' }] }, { ...r, captures: [], query: { ...r.query, [by]: `$pg_${at}_${n}` } }] : [r]
        })
        // Why read at n and at n + 1: a page that is just full and one with one more
        out.bulk.push({ key: `${step.endpoint} ${slot.name} ${n}`, steps: [...s.slice(0, i + 1), ...many.slice(0, -2), wait, ...looks, many[many.length - 2] || step, wait, ...looks, many[many.length - 1], step, wait, ...looks, ...s.slice(i + 1), wait, ...looks] })
      }
    }
  }

  // Why every read twice before and after each write: each of the two server copies then has its own look
  for (const s of scenarios) {
    if (!writesOf(s).length) continue
    const looks = reads(s).flatMap((r) => [r, r])
    out.stale.push(s.flatMap((x) => (x.type === 'send' && !isRead(x) ? [...looks, x, wait, ...looks] : [x])))
  }
  return out
}

// Why spread: the cap must not leave whole endpoints out, so one of each key first
function capped(list, max) {
  const seen = new Set()
  const first = []
  const rest = []
  for (const item of list) {
    const key = item.key || JSON.stringify(item)
    if (seen.has(key)) continue
    seen.add(key)
    first.push(item.steps || item)
  }
  if (first.length <= max) return [...first, ...rest]
  return Array.from({ length: max }, (_, i) => first[Math.floor((i * first.length) / max)])
}

const rowOf = (steps, check = { name: 'model_probe', params: {} }) => ({ id: 'L-G16', steps, atOnceIndex: null, lastSendIndex: null, check, python: pythonSteps(steps), endpoints: [...new Set(steps.map((x) => x.endpoint).filter(Boolean))] })

// Values the service picks, asked for several times. Why only when the description says so (anywhere in it, a field's
// words too): otherwise a counter is fine
function idRuns(problem, scenarios) {
  if (!/guess|at random|work out/i.test(JSON.stringify(problem))) return []
  const out = new Map()
  for (const s of scenarios) s.forEach((step, i) => {
    if (step.type !== 'send' || isRead(step) || out.has(step.endpoint)) return
    const found = partsOf(problem, step)
    const picked = found ? Object.keys((found.ep.response.body || {}).fields || {}).filter((f) => /(^|_)(id|code|key|token|secret|number)$/.test(f) && !slotsOf(problem, step).some((x) => x.name === f)) : []
    if (!picked.length) return
    const vary = (slots, k) => slots.reduce((x, slot) => { const v = other(shapeOf(found.ep, slot.where, slot.name), slot.value, k + 1); return v === null ? x : setSlot(x, slot, v) }, step)
    // Why every text of the body when no key can change: a body like { long_url } names nothing by our key names
    const texts = slotsOf(problem, step).filter((x) => x.where === 'body' && typeof x.value === 'string' && literal(x.value))
    const items = [keySlots(problem, step), texts].map((slots) => Array.from({ length: 6 }, (_, k) => vary(slots, k)))
      .find((list) => new Set(list.map((x) => JSON.stringify(x))).size === list.length)
    // Why skipped: six equal requests may rightly get one value, so they prove nothing
    if (!items) return
    const copies = items.map((item, k) => {
      // Why another caller's values each time: a repeat of one request may rightly give the same value
      return { ...item, captures: picked.map((f, n) => ({ name: `picked_${n}_${k}`, path: [f] })) }
    })
    // Why one row for each value the service picks: an id may be new each time while the code is always the same
    out.set(step.endpoint, picked.map((_, n) => rowOf([...s.slice(0, i), ...copies], { name: 'unguessable', params: { values: copies.map((_c, k) => `$picked_${n}_${k}`) } })))
  })
  return [...out.values()].flat()
}

module.exports = {
  lagOf,
  saysOnce,
  // Why shown: a reworded description must not quietly change what the probes send
  sizesOf,
  // Why shown: its choice of requests is tested without a world
  idRuns,
  id: 'probes',
  paramsSchema: { type: 'object' },
  generate({ problem, written, hasModel }) {
    // Why skipped without the model: it is server-only, so the browser cannot judge these
    if (!hasModel) return [{ visibility: 'hidden', runs: [], skip: 'checked on Submit' }]
    const scenarios = scenariosOf(written)
    const made = families(problem, scenarios)
    const runs = [...idRuns(problem, scenarios), ...Object.entries(made).flatMap(([family, list]) => capped(list, MAX_PER_FAMILY[family]).map((steps) => rowOf(steps)))]
    return [{ visibility: 'hidden', runs, none: 'the description has no writing endpoint' }]
  },
  // Why on two copies, whatever the drawing says: a copy a server keeps in its own memory is met again only when the
  // same copy answers again, which with forty copies no short run reaches. A right design works with any number (L-G03)
  run: (ctx, test) => runTest({ ...ctx, setup: { ...ctx.setup, parts: ctx.setup.parts.map((p) => (p.kind === 'server' ? { ...p, copies: 2, sizes: { ...p.sizes, copies: 2 } } : p)) } }, test),
}
