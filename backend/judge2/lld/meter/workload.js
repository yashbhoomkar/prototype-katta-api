// The sample workload the meter sends (23-LLD-JUDGE-PLAN.md sections 4 step 5 and 6): made once per problem, from
// problem.yaml (traffic mix, key skew, data size) and lld.yaml's sample_workload (what each request looks like).
// Why data and no design: the same requests are sent to every design, so it is built when the suite is, and never per Run.
'use strict'

// Why 500 ms: simulated time after each request, so queued work (100 ms to deliver, 200 ms for a stream) is done
// before the next request and can be counted as that request's; no cache entry of a second or more expires in it.
const SETTLE_MS = 500
// Why one minute more at the end: a job that runs every minute or oftener then fires at least once and is counted.
// Rarer jobs are not measured. Claude's choice, owner to confirm.
const TIMER_WINDOW_MS = 60000
// Why 900 s: the longest an SQS message can be delayed; queued and delayed work is waited for this long and no longer, so
// it is counted for the request that queued it (and a warm record a worker writes is there before it is opened).
const DRAIN_MS = 900000
// Why 10: a path value no request makes (a show's id) is spread over this many, so a design split by it sends to every
// shard, and each still has many records (10 of 100), as one that is opened and listed does.
const GROUPS = 10
// Why these: the placeholders a template may use: a number no other request has, and filler up to the record's size
const PLACEHOLDER = /\{(n|pad)\}/g

// Why its own generator (mulberry32): the draw of keys must be the same in the browser and on the server per seed, and
// Math.random cannot be seeded.
function random(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// The biggest entity's records at the horizon and today, and the size of one.
// Why the biggest: tables and cache keys are the reader's own names, so they cannot be matched to entities; the biggest
// is the one that makes a full read and a small cache hurt. Claude's choice, owner to confirm.
function dataSize(problem) {
  const days = (problem.data && problem.data.horizon_days) || 0
  const sizes = ((problem.data && problem.data.entities) || []).map((e) => ({
    records: (e.initial_records || 0) + (e.growth_per_day || 0) * days,
    // Why the grown count when there is none yet: a new service would else have no keys for a cache to be judged on
    today: e.initial_records || (e.growth_per_day || 0) * days,
    bytes: e.record_bytes || 0,
  }))
  return sizes.reduce((a, b) => (b.records > a.records ? b : a), { records: 0, today: 0, bytes: 0 })
}

// The sample record's text that stands for more than the endpoint takes: { length, bytes } or null. A photo sent as
// 10,000 characters that stands for 200 KB is that case, and the meter counts it at the record's size. Why named in
// lld.yaml (`record.stand_in`) and never guessed: a text written out at its longest is not always a stand-in. The
// checker holds the name to a body field with no placeholder, no longer than the record (load/problemFiles.js).
function standInOf(record, bytes) {
  const length = record.stand_in ? record.body[record.stand_in].length : 0
  return length && length < bytes ? { length, bytes } : null
}

// One value of a template made concrete. `kept` maps a kept field to its capture name; "{field}" as a whole string is
// that record's captured value (katta/testrun.py substitutes "$name").
function fill(value, { n, padTo, kept }) {
  if (typeof value === 'string') {
    const whole = /^\{(\w+)\}$/.exec(value)
    if (whole && kept[whole[1]]) return `$${kept[whole[1]]}`
    // Why padded to the record's size: cache memory and bytes per call then match the problem's data, not the sample's
    const bare = value.replace(PLACEHOLDER, '').length
    return value.replace(PLACEHOLDER, (_, name) => (name === 'n' ? String(n) : 'x'.repeat(Math.max(0, padTo - bare))))
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, { n, padTo, kept }))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, { n, padTo, kept })]))
  return value
}

// One send step from "METHOD /path" and a template's body and query. Why skip_unbound: a design whose create failed
// still gets the rest of the sample measured.
function sendStep(send, template, values) {
  const space = send.indexOf(' ')
  // Why this order: a path value of a certain form (a name with no dash) is written out in the template; then what the
  // request's own set-up made, the record's group, and what the record kept
  const paths = template.paths || {}
  const { own = {}, groups = {}, kept } = values
  const path = send.slice(space + 1).replace(/\{(\w+)\}/g, (all, name) => {
    if (Object.hasOwn(paths, name)) return fill(paths[name], values)
    if (own[name]) return `$${own[name]}`
    return groups[name] || (kept[name] ? `$${kept[name]}` : all)
  })
  const request = { method: send.slice(0, space), path }
  for (const key of ['body', 'query']) if (template[key] !== undefined) request[key] = fill(template[key], values)
  return { send: request, skip_unbound: true }
}

// One request of a template with the requests it needs first: { before, step }. `before` is for a success that uses up its
// record or needs another request (a garage exit needs a ticket no exit has used): sent just before, never measured, and
// what they keep is the request's own. Why the same {n} for all of them: one may name what the other made ("p-{n}").
// Why a short wait after each: a worker may write what the next one needs, and a long one would let a hold expire.
function requestSteps(name, template, values) {
  let filled = values
  const before = (template.before || []).flatMap((b, i) => {
    const step = sendStep(b.send, b, filled)
    const captures = (b.keep || []).map((field) => ({ name: `${field}_b${values.n}_${i}`, path: [field] }))
    const own = { ...filled.own, ...Object.fromEntries(captures.map((c) => [c.path[0], c.name])) }
    filled = { ...filled, own, kept: { ...filled.kept, ...own } }
    return [captures.length ? { ...step, captures } : step, { advance_ms: SETTLE_MS }]
  })
  return { before, step: sendStep(name, template, filled) }
}

// The group values of record `k`: the record's path values that nothing makes, as its own request cannot fill them
const groupsOf = (sample, k) => Object.fromEntries((sample.record.send.match(/(?<=\{)\w+(?=\})/g) || []).map((name) => [name, `${name}-${k}`]))

// The endpoints of the sample in a mixed order: each in proportion to its count, without chance.
// Why not shuffled: exact shares make the averages the same for every seed.
function interleave(plans) {
  const total = plans.reduce((sum, p) => sum + p.count, 0)
  const sent = plans.map(() => 0)
  const order = []
  for (let i = 0; i < total; i++) {
    let next = 0
    // Why: the endpoint furthest behind its share goes next
    plans.forEach((p, k) => { if (sent[k] / p.count < sent[next] / plans[next].count) next = k })
    sent[next]++
    order.push(plans[next])
  }
  return order
}

// How many different keys `n` draws by the problem's key skew touch, out of `keys`: its hot keys (skew.topFraction of
// them) take skew.topShare of the draws. Why the problem's real count and not the sample's 100 records: a batch of 100
// opens of 1 million hot links is about 100 links, and drawn over 100 records it would look like 10.
function distinctKeys(n, keys, { topFraction, topShare }) {
  const hot = Math.max(1, Math.round(topFraction * keys))
  const cold = Math.max(0, keys - hot)
  const touched = (count, share) => (count ? count * -Math.expm1(n * Math.log1p(-Math.min(share / count, 1 - 1e-12))) : 0)
  const drawn = touched(hot, cold ? topShare : 1) + touched(cold, 1 - topShare)
  return Math.min(n, Math.max(1, Math.round(drawn)))
}

// The steps of a batch run (meter/batches.js): `plans` is [{ name, template, count }] (which requests queue the work,
// and how many of each), sent over `distinct` records. Returns { setup, sends }: the records made first with their work
// done, then the requests, unmarked, in a mixed order. Why its own records and one group each (a {chat_id} per record, not the sample's
// GROUPS): a batch must hold as many different keys as the skew says, and ten groups would make any batch look alike.
function burstSteps(workload, plans, distinct) {
  const { sample, bytes } = workload.burst
  const keptOf = (k) => Object.fromEntries(sample.record.keep.map((field) => [field, `${field}_${k}`]))
  const setup = []
  for (let k = 0; k < distinct; k++) {
    const step = sendStep(sample.record.send, sample.record, { n: k, padTo: bytes, kept: {}, groups: groupsOf(sample, k) })
    setup.push({ ...step, captures: sample.record.keep.map((field) => ({ name: `${field}_${k}`, path: [field] })) })
  }
  setup.push({ drain_ms: DRAIN_MS })
  const sends = interleave(plans.map((p) => ({ ...p }))).map((plan, i) => {
    const template = sample.endpoints[plan.name][plan.template]
    // Why past the records' numbers: "{n}" must be new, or a create is refused as made before
    const k = i % distinct
    const { before, step } = requestSteps(plan.name, template, { n: distinct + i, padTo: bytes, kept: keptOf(k), groups: groupsOf(sample, k) })
    // Why ahead of all sends: a batch is made of the requests alone, sent close together
    setup.push(...before)
    return step
  })
  return { setup, sends }
}

// problem (problem.yaml's data), lld (lld.yaml's) -> { seed, steps, endpoints, peakRps, records, recordsToday, skew }.
// Why two counts: query plans must hold as the data grows (`records`), a cache is sized for today's peak.
// A step is { send, captures?, mark? } | { advance_ms } | { drain_ms } | { sizes: true } | { drop: true } |
// { relevel: send step }; `sizes`, `drop` and `relevel` are filled in per design (meter.js), which knows the parts.
function buildWorkload(problem, lld) {
  const sample = lld.sample_workload
  const { records, today, bytes } = dataSize(problem)
  const draw = random(sample.seed)
  const keys = problem.key_skew || { top_fraction: 1, top_share: 1 }
  const hot = Math.max(1, Math.round(keys.top_fraction * sample.warm_records))
  // The warmed record one request is about, by the problem's key skew
  const pick = () => (hot >= sample.warm_records || draw() < keys.top_share
    ? Math.floor(draw() * hot)
    : hot + Math.floor(draw() * (sample.warm_records - hot)))
  const keptOf = (k) => Object.fromEntries(sample.record.keep.map((field) => [field, `${field}_${k}`]))
  const grouped = /\{\w+\}/.test(sample.record.send)
  // Why in turn and not by the skew for such a description: the skew's few hot records would all sit in one group, and
  // the problem's hot shows are hundreds, spread over every shard (the one much-read key is tested apart, L-G15e)
  const turns = new Map()
  const inTurn = (endpoint) => { const k = turns.get(endpoint) || 0; turns.set(endpoint, k + 1); return k % sample.warm_records }
  let n = 0

  const steps = []
  for (let k = 0; k < sample.warm_records; k++) {
    // Why sizes at the half: a table that grows between here and the end holds records or traffic (L-G14)
    if (k === Math.floor(sample.warm_records / 2)) steps.push({ advance_ms: SETTLE_MS }, { sizes: true })
    const step = sendStep(sample.record.send, sample.record, { n: n++, padTo: bytes, kept: {}, groups: groupsOf(sample, k % GROUPS) })
    steps.push({ ...step, captures: sample.record.keep.map((field) => ({ name: `${field}_${k}`, path: [field] })) })
  }
  steps.push({ advance_ms: SETTLE_MS }, { drain_ms: DRAIN_MS })

  const endpoints = problem.endpoints.map((e) => ({
    name: `${e.method} ${e.path}`,
    share: e.traffic_share || 0,
    // Why the description's safe_to_retry: such a GET changes nothing, so it is sent twice to see a miss and a hit
    read: e.method === 'GET' && e.safe_to_retry === true,
  }))
  const plans = endpoints.map((e) => {
    // Why a floor: 1 % of 100 requests is one create, too few to see every kind of create the templates list
    const wanted = Math.max(sample.min_per_endpoint, Math.round(sample.requests * e.share))
    return { ...e, count: e.read ? Math.ceil(wanted / 2) : wanted, sent: 0, templates: sample.endpoints[e.name] }
  })
  for (const plan of interleave(plans)) {
    // Why in turn: every variant is then sent an equal number of times, so its share is exact
    const variant = plan.sent++ % plan.templates.length
    const template = plan.templates[variant]
    // Why the variant too: a batch run sends again the requests that queued work (meter/batches.js)
    const mark = { endpoint: plan.name, template: variant }
    const k = grouped ? inTurn(plan.name) : pick()
    const { before, step } = requestSteps(plan.name, template, { n: n++, padTo: bytes, kept: keptOf(k), groups: groupsOf(sample, k % GROUPS) })
    steps.push(...before)
    if (!plan.read) {
      steps.push({ ...step, mark }, { advance_ms: SETTLE_MS })
      continue
    }
    // Why dropped first: the first send is then a miss and the second, the same request again, a hit
    steps.push({ drop: true }, { ...step, mark }, { advance_ms: SETTLE_MS })
    steps.push({ ...step, mark }, { advance_ms: SETTLE_MS })
    // Why a place only: what is sent again here depends on how many caches the design has (meter.js stepsFor)
    steps.push({ relevel: { ...step, mark } })
  }
  steps.push({ advance_ms: TIMER_WINDOW_MS }, { drain_ms: DRAIN_MS }, { sizes: true })

  return {
    seed: sample.seed,
    steps,
    endpoints: endpoints.map(({ name, share }) => ({ name, share })),
    peakRps: (problem.traffic && problem.traffic.peak_rps) || 0,
    records,
    recordsToday: today,
    standIn: standInOf(sample.record, bytes),
    // Why the templates kept: meter/batches.js makes its batches of requests from them
    burst: { sample, bytes },
    skew: { topFraction: keys.top_fraction, topShare: keys.top_share },
  }
}

module.exports = { buildWorkload, burstSteps, distinctKeys, dataSize, standInOf, SETTLE_MS, GROUPS }
