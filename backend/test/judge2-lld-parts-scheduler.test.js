// tests: the scheduler simulator (plan phase L4c part 2, 24-FORMATS.md section 13, Decisions B15 and B16): the
// five-field cron dialect and its refusals with their lines, next-fire arithmetic, firing on the simulated clock, the
// at-least-once rules (duplicate fire, skip while running), retries and dead letters, and determinism. The part is
// driven directly (the world's delivery of fires is L6), through the same harness as the front parts.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { front, getPythonRuntime, runWorld } = require('./judge2LldKit')
const { yamlConfig } = require('../judge2/lld/load/workspace')

before(async () => { await getPythonRuntime() })

// Why a helper: most tests build one scheduler from a file and step the clock minute by minute, taking every fire and
// settling it (or not), as the world's delivery step will.
const HELP = `
from katta.parts.scheduler_cron import Cron, days_from_civil, iso_minute
def sched(file="s", sim=None):
    sim = sim or Sim()
    return sim, sim.add("scheduler", "jobs", **FILES[file])
def run_day(sim, part, ms=86_400_000, step=60_000, settle=True):
    got = []
    while sim.clock.now_ms < ms:
        sim.advance(step)
        for f in part.take_fires():
            got.append(f)
            if settle and f["kind"] == "fire" and not f["duplicate"]:
                part.report_result(f["fire_id"], True)
    return got
def nxt(expr, iso):
    d, t = iso.split("T")
    y, m, dd = map(int, d.split("-"))
    hh, mm = map(int, t.split(":"))
    return iso_minute(Cron(expr).next_after(days_from_civil(y, m, dd) * 1440 + hh * 60 + mm))[:16]
`

// Why a builder: every refusal case is one schedule whose `cron:` sits on line 3, so the expected line is the same.
const one = (cron, extra = '') => `schedules:\n  a:\n    cron: ${JSON.stringify(cron)}\n    target: fn\n${extra}`

// Why each refusal and its line: 13.4 says a bad cron (field count, a value out of range) is a create-time error, and
// 13.2 refuses the other dialects' syntax first; the reader must see what to change for which cloud, at the right line.
test('cron refusals: each names the field and the line, with the other clouds\' hints', async () => {
  const files = {
    aws: one('0 3 * * ? *'), azure: one('0 */5 * * * *'), four: one('0 3 * *'), minute: one('60 * * * *'),
    hour: one('0 24 * * *'), dom: one('0 0 0 * *'), month: one('0 0 1 13 *'), dow: one('0 0 * * 8'),
    qmark: one('0 0 ? * MON'), last: one('0 0 L * *'), weekday: one('0 0 15W * *'), nth: one('0 0 * * MON#2'),
    macro: one('@daily'), wrapper: one('cron(0 3 * * ? *)'), back: one('0 5-2 * * *'), step0: one('*/0 * * * *'),
    bare_step: one('5/15 * * * *'), name_min: one('MON * * * *'), bad_name: one('0 0 * FOO *'),
    never: one('0 0 31 2 *'),
  }
  const out = await front(`{k: refusal("scheduler", "jobs", FILES[k]) for k in FILES}`, files)
  const want = {
    aws: 'drop the year', azure: "Azure's NCRONTAB", four: 'five fields (minute hour day-of-month month day-of-week), got 4',
    minute: 'field 1 (minute): 60 is out of range 0 to 59', hour: 'field 2 (hour): 24 is out of range 0 to 23',
    dom: 'field 3 (day-of-month): 0 is out of range 1 to 31', month: 'field 4 (month): 13 is out of range 1 to 12',
    dow: 'field 5 (day-of-week): 8 is out of range 0 to 7', qmark: "'?' is EventBridge's", last: "'L' and 'W'",
    weekday: "'L' and 'W'", nth: "'#'", macro: 'write five fields: 0 0 * * *', wrapper: "EventBridge's wrapper",
    back: 'runs backwards', step0: 'must be a whole number of 1 or more', bare_step: 'write a step on a range, such as 5-59/15',
    name_min: 'names are allowed only in month and day-of-week', bad_name: 'not one of JAN to DEC', never: 'never fires',
  }
  for (const [k, text] of Object.entries(want)) {
    assert.ok(out[k], `${k} was accepted`)
    assert.strictEqual(out[k][0], 3, `${k}: line`)
    assert.ok(out[k][1].includes(text), `${k}: ${out[k][1]}`)
    assert.ok(out[k][1].startsWith("schedule 'a': cron: "), `${k}: names the schedule and field`)
  }
})

// Why: the rest of 13.5's fields are checked at their own lines too: `every` (minimum one minute, 13.4), exactly one of
// cron or every, a time zone the runtime can compute (Decided by Claude: UTC and fixed offsets only, since Pyodide has
// no tz data), EventBridge's retry ranges, a target name, a true/false switch, and unknown keys as typos.
test('file refusals: every, cron and every together, timezone, retry ranges, target, unknown keys', async () => {
  const s = (body) => `schedules:\n  a:\n${body}`
  const files = {
    seconds: s('    every: 30 seconds\n    target: fn\n'), zero: s('    every: 0 minutes\n    target: fn\n'),
    unitless: s('    every: 5\n    target: fn\n'), rate: s('    every: rate(5 minutes)\n    target: fn\n'),
    both: s('    cron: "0 3 * * *"\n    every: 5 minutes\n    target: fn\n'), neither: s('    target: fn\n'),
    tz: s('    cron: "0 3 * * *"\n    timezone: Europe/London\n    target: fn\n'),
    retry: s('    cron: "0 3 * * *"\n    target: fn\n    retry: {max_attempts: 186}\n'),
    age: s('    cron: "0 3 * * *"\n    target: fn\n    retry:\n      max_age_seconds: 30\n'),
    target: s('    cron: "0 3 * * *"\n    target: ""\n'), dup: s('    cron: "0 3 * * *"\n    target: fn\n    duplicate_fire: yes please\n'),
    unknown: s('    cron: "0 3 * * *"\n    target: fn\n    flexible_window: 5\n'), top: 'jobs: {}\n',
    name: 'schedules:\n  "bad name":\n    cron: "0 3 * * *"\n    target: fn\n',
  }
  const out = await front(`{k: refusal("scheduler", "jobs", FILES[k]) for k in FILES}`, files)
  const want = {
    seconds: [3, 'the finest interval is 1 minute'], zero: [3, 'at least 1 minute'], unitless: [3, 'such as "5 minutes"'],
    rate: [3, "without EventBridge's rate( )"], both: [4, 'exactly one of cron'], neither: [2, 'needs cron'],
    tz: [4, "time zone 'Europe/London' is not available yet"], retry: [5, 'retry.max_attempts must be a whole number from 0 to 185'],
    age: [6, 'retry.max_age_seconds must be a whole number from 60 to 86400'], target: [4, 'target must name'],
    dup: [5, 'duplicate_fire must be true or false'], unknown: [5, "unknown setting 'flexible_window'"],
    top: [1, "the scheduler file holds `schedules:`"], name: [2, 'must be 1 to 64 letters'],
  }
  for (const [k, [line, text]] of Object.entries(want)) {
    assert.ok(out[k], `${k} was accepted`)
    assert.deepStrictEqual([out[k][0], out[k][1].includes(text)], [line, true], `${k}: ${JSON.stringify(out[k])}`)
  }
})

// Why: 21 section 4.1 says the scheduler file starts empty; an empty file (or `schedules:` with nothing under it) must
// load, fire nothing and report zero counters, or every new canvas would start with a Compile Error.
test('an empty file loads and never fires', async () => {
  const out = await front(HELP + `
sim, p = sched("empty"); _, q = sched("bare")
got = run_day(sim, p, ms=3_600_000)
[got, p.snapshot(), q.snapshot(), p.stats()["fires"]]
`, { empty: '', bare: 'schedules:\n' })
  assert.deepStrictEqual(out, [[], { schedules: {}, pending: 0 }, { schedules: {}, pending: 0 }, 0])
})

// Why each case: the next fire is found arithmetically (month, day, hour, minute jumps), so the classic traps need a
// fixed answer each: steps, strictly-after, the day-of-month OR day-of-week rule (and its "starts with *" exception),
// Sunday as 0, 7 and SUN, names in any case, months without day 31, February 29 in the next leap year, the year end.
test('next fire: steps, dom/dow OR rule, Sunday 0 and 7, names, end of month, leap year', async () => {
  const cases = [
    ['*/15 * * * *', '2026-01-31T10:07', '2026-01-31T10:15'],
    ['*/15 * * * *', '2026-01-31T10:45', '2026-01-31T11:00'],
    ['0 3 * * *', '2026-01-01T03:00', '2026-01-02T03:00'],
    ['0 9-17/4 * * *', '2026-01-01T10:00', '2026-01-01T13:00'],
    ['15,45 * * * *', '2026-01-01T10:16', '2026-01-01T10:45'],
    ['0 0 13 * FRI', '2026-02-01T00:00', '2026-02-06T00:00'],   // OR: Friday the 6th comes before the 13th
    ['0 0 1 * MON', '2026-01-02T00:00', '2026-01-05T00:00'],
    ['0 0 */2 * MON', '2026-01-06T00:00', '2026-01-19T00:00'],  // `*/2` starts with *: AND, an odd-day Monday
    ['0 8 * * 0', '2026-01-01T00:00', '2026-01-04T08:00'],
    ['0 8 * * 7', '2026-01-01T00:00', '2026-01-04T08:00'],
    ['0 8 * * sun', '2026-01-01T00:00', '2026-01-04T08:00'],
    ['0 8 * * 5-7', '2026-01-03T09:00', '2026-01-04T08:00'],
    ['0 9 * mar mon-fri', '2026-01-01T00:00', '2026-03-02T09:00'],
    ['0 0 31 * *', '2026-04-01T00:00', '2026-05-31T00:00'],
    ['0 0 29 2 *', '2026-01-01T00:00', '2028-02-29T00:00'],
    ['0 0 29 2 *', '2096-03-01T00:00', '2104-02-29T00:00'],    // 2100 is not a leap year
    ['59 23 31 12 *', '2026-12-31T23:59', '2027-12-31T23:59'],
  ]
  const out = await front(HELP + `[nxt(e, f) for e, f in ${JSON.stringify(cases.map((c) => c.slice(0, 2)))}]`)
  assert.deepStrictEqual(out, cases.map((c) => c[2]))
})

// Why exact counts over a simulated day: 13.2 says the judge fires exactly on the scheduled minute; `*/15` fires 96
// times, `every: 5 minutes` 288 times (one interval after the start, Decided by Claude), a nightly job once at 03:00,
// and Etc/GMT-5 (five hours AHEAD of UTC, the tz database's reversed sign) moves 03:00 local to 22:00 UTC.
test('a simulated day: exact fire counts and times, every, time zone offset', async () => {
  const out = await front(HELP + `
sim, p = sched()
got = run_day(sim, p)
by = {}
for f in got:
    by.setdefault(f["schedule"], []).append(f["scheduled_ms"])
st = p.stats()
[{k: len(v) for k, v in by.items()}, by["nightly"], by["five"][:2], by["quarter"][:2], by["local"],
 all(f["at_ms"] == f["scheduled_ms"] for f in got), st["schedules"]["quarter"], p.snapshot()["schedules"]["nightly"]]
`, { s: `schedules:
  quarter: {cron: "*/15 * * * *", target: fn}
  five: {every: 5 minutes, target: fn, payload: {job: tick}}
  nightly: {cron: "0 3 * * *", target: cleanup_q}
  local: {cron: "0 3 * * *", timezone: Etc/GMT-5, target: fn}
` })
  assert.deepStrictEqual(out[0], { quarter: 96, five: 288, nightly: 1, local: 1 })
  assert.deepStrictEqual(out[1], [3 * 3600000])
  assert.deepStrictEqual(out[2], [300000, 600000])
  assert.deepStrictEqual(out[3], [900000, 1800000])
  assert.deepStrictEqual(out[4], [22 * 3600000])
  assert.strictEqual(out[5], true)
  assert.deepStrictEqual(out[6], { fires: 96, duplicates: 0, skipped: 0, retries: 0, succeeded: 96, failed_attempts: 0, dead_lettered: 0, dropped: 0 })
  assert.deepStrictEqual(out[7], { expression: '0 3 * * *', timezone: 'UTC', target: 'cleanup_q', next_fire_ms: 27 * 3600000, next_fire_utc: '2026-01-02T03:00:00Z', running: null, runs: 1 })
})

// Why: Decision B16, a hidden test fires every schedule twice so the target must be idempotent; the copy is the SAME
// delivery (same fire_id, payload equal but not shared), and only the first report settles the run.
test('duplicate_fire: each fire twice with one fire_id; the second report is ignored', async () => {
  const out = await front(HELP + `
sim, p = sched()
sim.advance(60_000)
fs = p.take_fires()
fs[0]["payload"]["n"] = 99
[fs, p.report_result(fs[0]["fire_id"], True), p.report_result(fs[1]["fire_id"], False), p.stats()["duplicates"],
 p.stats()["ignored_reports"]]
`, { s: 'schedules:\n  a: {every: 1 minute, target: fn, payload: {n: 1}, duplicate_fire: true}\n' })
  const [fs, first, second, dups, ignored] = out
  assert.strictEqual(fs.length, 2)
  assert.deepStrictEqual(fs[1], { kind: 'fire', schedule: 'a', target: 'fn', payload: { n: 1 }, scheduled_ms: 60000, at_ms: 60000, attempt: 1, fire_id: 'a/1/1', duplicate: true })
  assert.deepStrictEqual([fs[0].fire_id, fs[0].duplicate], ['a/1/1', false])
  assert.deepStrictEqual([first, second, dups, ignored], ['ok', 'ignored', 1, 1])
})

// Why: Cloud Scheduler never has two runs of a job outstanding [S189]; a fire due while the previous run is unsettled
// is skipped and counted. An unreported attempt fails at the attempt deadline (capacity.yaml, 180 s), and at the same
// millisecond as a due fire the deadline goes first, so that fire runs; a report after the deadline is ignored.
test('skip while running, attempt deadline, a late report is ignored', async () => {
  const out = await front(HELP + `
sim, p = sched()
got = run_day(sim, p, ms=240_000, settle=False)
[[(f["fire_id"], f["scheduled_ms"]) for f in got], p.report_result("a/1/1", True), p.stats()["schedules"]["a"],
 p.snapshot()["schedules"]["a"]["running"]]
`, { s: 'schedules:\n  a: {every: 1 minute, target: fn}\n' })
  assert.deepStrictEqual(out[0], [['a/1/1', 60000], ['a/2/1', 240000]])
  assert.strictEqual(out[1], 'ignored')
  assert.deepStrictEqual(out[2], { fires: 2, duplicates: 0, skipped: 2, retries: 0, succeeded: 0, failed_attempts: 1, dead_lettered: 0, dropped: 1 })
  assert.strictEqual(out[3], 'a/2/1')
})

// Why: EventBridge's RetryPolicy and dead-letter queue [S185, S186]: a failed attempt is retried max_attempts times
// (each a new fire_id, carrying the run's scheduled time), then the run goes to the dead-letter queue with its payload
// and the reason; while it retries, the next scheduled fire is skipped. A run older than max_age_seconds is not retried.
test('retry then dead letter; max_age_seconds stops retries', async () => {
  const out = await front(HELP + `
sim, p = sched()
sim.advance(60_000)
first = p.take_fires()
r1 = p.report_result(first[0]["fire_id"], False, "boom")
sim.advance(30_000)
second = p.take_fires()
r2 = p.report_result(second[0]["fire_id"], False)
third = p.take_fires()
sim.advance(40_000)
r3 = p.report_result(third[0]["fire_id"], False, "boom again")
dl = p.take_fires()
sim2, q = sched("old")
sim2.advance(60_000)
f = q.take_fires()[0]
sim2.advance(61_000)
r4 = q.report_result(f["fire_id"], False)
[first, second, third, dl, [r1, r2, r3, r4], p.stats()["schedules"]["a"], q.stats()["dropped"]]
`, {
    s: 'schedules:\n  a:\n    cron: "* * * * *"\n    target: fn\n    payload: {job: x}\n    retry: {max_attempts: 2}\n    dead_letter: jobs_dlq\n',
    old: 'schedules:\n  b: {every: 1 minute, target: fn, retry: {max_attempts: 5, max_age_seconds: 60}}\n',
  })
  const [first, second, third, dl, results, counts, dropped] = out
  assert.deepStrictEqual(first.map((f) => [f.fire_id, f.attempt]), [['a/1/1', 1]])
  assert.deepStrictEqual(second.map((f) => [f.fire_id, f.attempt, f.scheduled_ms, f.at_ms]), [['a/1/2', 2, 60000, 60000]])
  assert.deepStrictEqual(third.map((f) => [f.fire_id, f.attempt, f.scheduled_ms, f.at_ms]), [['a/1/3', 3, 60000, 90000]])
  assert.deepStrictEqual(dl, [{ kind: 'dead_letter', schedule: 'a', target: 'jobs_dlq', failed_target: 'fn', payload: { job: 'x' }, scheduled_ms: 60000, at_ms: 130000, attempt: 3, fire_id: 'a/1/3', reason: 'boom again' }])
  assert.deepStrictEqual(results, ['retry', 'retry', 'dead_letter', 'dropped'])
  assert.deepStrictEqual(counts, { fires: 1, duplicates: 0, skipped: 1, retries: 2, succeeded: 0, failed_attempts: 3, dead_lettered: 1, dropped: 0 })
  assert.strictEqual(dropped, 1)
})

// Why: plan section 5, the same file and the same steps give the same fires on every run (no wall clock, no hash
// order); and a world built from a broken scheduler file reports it as a violation with its file and line.
test('determinism, and a broken file reaches the world as a violation with its line', async () => {
  const code = HELP + `
sim, p = sched()
got = run_day(sim, p, ms=7_200_000, settle=False)
[got, p.stats(), p.snapshot()]
`
  const files = { s: 'schedules:\n  b: {cron: "*/7 * * * *", target: fn, duplicate_fire: true, retry: {max_attempts: 1}, dead_letter: d}\n  a: {every: 13 minutes, target: q}\n' }
  const first = await front(code, files)
  const again = await front(code, files)
  assert.deepStrictEqual(first, again)
  assert.ok(first[0].length > 20)
  const bad = yamlConfig('jobs.yaml', 'schedules:\n  a:\n    cron: "0 25 * * *"\n    target: fn\n')
  const part = { name: 'jobs', kind: 'scheduler', file: 'jobs.yaml', config: bad.data, lines: bad.lines }
  const { result } = await runWorld({ code: 'def handle():\n    return 1\n', parts: [part] })
  assert.strictEqual(result.ok, false)
  assert.deepStrictEqual(result.violations.map((v) => [v.file, v.line, v.message.includes('out of range 0 to 23')]), [['jobs.yaml', 3, true]])
})

// Why (PR #151 review): the attempt deadline bounds the target, so it starts when the world TAKES a fire. One long
// tick (15 minutes of `every: 1 minute`) produces 15 fires before any is taken; none is skipped or failed by a
// deadline that never began, and each succeeds when reported. The skip rule still bites on a taken, unsettled run:
// later fires are skipped while it is in flight, and its deadline counts 180 s from the take, not from production.
test('long tick: deadlines start at take; fires produced in one tick all run', async () => {
  const out = await front(HELP + `
sim, p = sched()
sim.advance(900_000)
fs = p.take_fires()
oks = [p.report_result(f["fire_id"], True) for f in fs[:-1]]
mid = dict(p.stats()["schedules"]["a"])
sim.advance(60_000)
sim.advance(119_999)
before = [p.snapshot()["schedules"]["a"]["running"], p.stats()["schedules"]["a"]["failed_attempts"]]
sim.advance(1)
late = p.report_result(fs[-1]["fire_id"], True)
[[(f["fire_id"], f["scheduled_ms"]) for f in fs], oks, mid, before, late, p.stats()["schedules"]["a"],
 [f["fire_id"] for f in p.take_fires()]]
`, { s: 'schedules:\n  a: {every: 1 minute, target: fn}\n' })
  const [fs, oks, mid, before, late, counts, next] = out
  assert.deepStrictEqual(fs, Array.from({ length: 15 }, (_, i) => [`a/${i + 1}/1`, (i + 1) * 60000]))
  assert.deepStrictEqual(oks, Array(14).fill('ok'))
  assert.deepStrictEqual(mid, { fires: 15, duplicates: 0, skipped: 0, retries: 0, succeeded: 14, failed_attempts: 0, dead_lettered: 0, dropped: 0 })
  assert.deepStrictEqual(before, ['a/15/1', 0])
  assert.strictEqual(late, 'ignored')
  assert.deepStrictEqual(counts, { fires: 16, duplicates: 0, skipped: 2, retries: 0, succeeded: 14, failed_attempts: 1, dead_lettered: 0, dropped: 1 })
  assert.deepStrictEqual(next, ['a/16/1'])
})
