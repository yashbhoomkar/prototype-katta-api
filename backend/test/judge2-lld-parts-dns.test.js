// tests: the DNS simulator (plan phase L4d, 24-FORMATS.md section 19, Route 53-shaped): names to parts, the clients'
// TTL caches on the simulated clock, failover on health checks (switch time = detection + TTL, Decision C13),
// weighted routing with a seeded draw, CNAME chains, NXDOMAIN, the record rules checked at load, and determinism.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { front, getPythonRuntime } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

const DNS = `# dns.yaml
dns:
  zone: example.test
  records:
    - { name: "@", type: ALIAS, target: lb_main, ttl_seconds: 300 }
    - { name: www, type: CNAME, target: example.test., ttl_seconds: 120 }
    - { name: static, type: CNAME, target: cdn, ttl_seconds: 60 }
    - name: api
      type: ALIAS
      target: lb_main
      ttl_seconds: 60
      routing: { policy: failover, role: primary, health_check: { path: /health, interval_seconds: 10, failure_threshold: 3 } }
    - name: api
      type: ALIAS
      target: lb_backup
      ttl_seconds: 60
      routing: { policy: failover, role: secondary }
    - { name: canary, type: A, target: lb_main, routing: { policy: weighted, weight: 9 } }
    - { name: canary, type: A, target: lb_backup, routing: { policy: weighted, weight: 1 } }
`
// Why servers as targets: the fake network probes a server's copies, so killing one makes its health check fail.
const SETUP = `
def setup(seed=1, text="dns"):
    s = Sim(seed)
    for n in ("lb_main", "lb_backup", "cdn"):
        s.add("server", n)
    s.add("dns", "dns", **FILES[text])
    s.wire()
    return s
def resolve(s, name, client="c1"):
    try:
        r = s.call("dns", name, op="RESOLVE") if client == "c1" else s.parts["dns"].handle(Request("RESOLVE", (name,), {"client": client}), CallContext(s.clock, s.rand))
    except NameNotFound as e:
        return "NXDOMAIN" if "NXDOMAIN" in str(e) else str(e)
    return [r["target"], r["ttl"], r["cached"]]
`
const run = (code, files = { dns: DNS }) => front(SETUP + code, files)

// Why: names resolve to parts (Decision C12): the apex ALIAS, a relative or absolute or trailing-dot name, a CNAME to
// a name in the zone (TTL = the smallest in the chain), a CNAME to a part outside the zone, and NXDOMAIN; a repeat
// within the TTL comes from the client's own cache at no cost.
test('resolution: apex, relative and absolute names, CNAME chains, NXDOMAIN, client cache', async () => {
  const out = await run(`
s = setup()
r = [resolve(s, "example.test"), resolve(s, "www"), resolve(s, "STATIC.example.test."), resolve(s, "nope")]
t = s.clock.now_ms
r += [resolve(s, "www"), s.clock.now_ms - t, s.parts["dns"].stats()["cached_answers"]]
r
`)
  assert.deepStrictEqual(out, [['lb_main', 300, false], ['lb_main', 120, false], ['cdn', 60, false], 'NXDOMAIN',
    ['lb_main', 119, true], 0, 1])  // a cached answer carries the TTL left (whole seconds)
})

// Why: the number the panel teaches (Decision C13): the primary dies at t=1 s; three failed checks (t=10, 20, 30 s)
// mark it unhealthy; a client that asked at t=0 keeps the cached primary until its 60 s TTL ends; a new client gets
// the secondary from t=30 s; after recovery the primary returns after three good checks.
test('failover: detection + TTL, per-client caches, recovery', async () => {
  const out = await run(`
s = setup()
r = {"t0": resolve(s, "api")}
s.advance(1000); s.parts["lb_main"].kill()
s.advance(29000 - s.clock.now_ms); r["t29_new"] = resolve(s, "api", client="c2")
s.parts["dns"].forget("c2")
s.advance(30000 - s.clock.now_ms); r["t30_new"] = resolve(s, "api", client="c3")
r["t30_old"] = resolve(s, "api")
s.advance(60000 - s.clock.now_ms); r["t60_old"] = resolve(s, "api")
s.parts["lb_main"].restart()
s.advance(80000 - s.clock.now_ms); r["t80"] = resolve(s, "api", client="c4")
s.advance(90000 - s.clock.now_ms); r["t90"] = resolve(s, "api", client="c5")
r["healthy"] = s.parts["dns"].stats()["healthy"]
r
`)
  assert.deepStrictEqual(out.t0, ['lb_main', 60, false])
  assert.deepStrictEqual(out.t29_new[0], 'lb_main')
  assert.deepStrictEqual(out.t30_new[0], 'lb_backup')
  assert.deepStrictEqual(out.t30_old, ['lb_main', 30, true])
  assert.deepStrictEqual(out.t60_old, ['lb_backup', 60, false])
  assert.strictEqual(out.t80[0], 'lb_backup')
  assert.strictEqual(out.t90[0], 'lb_main')
  assert.deepStrictEqual(out.healthy, { 'api.example.test->lb_main': true })
})

// Why: weighted routing sends each name lookup to a record in proportion to its weight [S258], drawn from the zone's
// own seeded stream (same seed, same answers); a weight of 0 gets traffic only when every other record is unhealthy.
test('weighted routing: proportional, seeded; zero weight as the last resort', async () => {
  const zero = `dns:
  records:
    - name: w
      type: A
      target: lb_main
      routing: { policy: weighted, weight: 5, health_check: { path: /health, interval_seconds: 10, failure_threshold: 1 } }
    - { name: w, type: A, target: lb_backup, routing: { policy: weighted, weight: 0 } }
`
  const code = `
s = setup(11)
picks = []
for i in range(200):
    picks.append(resolve(s, "canary", client=f"c{i}")[0])
z = setup(text="zero")
before = resolve(z, "w", client="a")[0]
z.parts["lb_main"].kill(); z.advance(10000)
[picks.count("lb_backup"), before, resolve(z, "w", client="b")[0]]
`
  const out = await run(code, { dns: DNS, zero })
  assert.ok(out[0] > 5 && out[0] < 40, `backup got ${out[0]} of 200`)
  assert.deepStrictEqual(out.slice(1), ['lb_main', 'lb_backup'])
  assert.deepStrictEqual(await run(code, { dns: DNS, zero }), out)
})

// Why: a stopped zone still lets clients use what they cached, while a new lookup fails (SERVFAIL); unknown ops are a
// programming error, not a reader error.
test('a killed zone: cached answers still work, new lookups fail', async () => {
  const out = await run(`
s = setup()
resolve(s, "www")
s.parts["dns"].kill()
[resolve(s, "www")[0], resolve(s, "static")]
`)
  assert.deepStrictEqual(out[0], 'lb_main')
  assert.match(out[1], /not answering \(SERVFAIL\)/)
})

// Why: the DNS standards and Route 53's rules at load, each at its line: no CNAME at the apex, a CNAME alone at its
// name, unsupported types named, one policy per name, failover with a primary health check, one simple record per
// name, Route 53's check intervals, targets with arrows.
test('file refusals carry their line', async () => {
  const bad = {
    apex: 'dns:\n  records:\n    - { name: "@", type: CNAME, target: lb_main }\n',
    shared: 'dns:\n  records:\n    - { name: a, type: A, target: lb_main }\n    - { name: a, type: CNAME, target: b }\n',
    mx: 'dns:\n  records:\n    - { name: a, type: MX, target: lb_main }\n',
    mixed: 'dns:\n  records:\n    - { name: a, type: A, target: lb_main }\n    - { name: a, type: A, target: lb_backup, routing: { policy: weighted } }\n',
    nohc: 'dns:\n  records:\n    - { name: a, type: A, target: lb_main, routing: { policy: failover, role: primary } }\n',
    simple2: 'dns:\n  records:\n    - { name: a, type: A, target: lb_main }\n    - { name: a, type: A, target: lb_backup }\n',
    interval: 'dns:\n  records:\n    - name: a\n      type: A\n      target: lb_main\n      routing: { policy: failover, health_check: { interval_seconds: 15 } }\n',
    arrow: 'dns:\n  records:\n    - { name: a, type: A, target: elsewhere }\n',
    label: 'dns:\n  records:\n    - { name: "bad name", type: A, target: lb_main }\n',
  }
  const out = await front(`{k: refusal("dns", "dns", FILES[k], arrows=["lb_main", "lb_backup"]) for k in FILES}`, bad)
  assert.deepStrictEqual(out.apex, [3, 'record 1: a CNAME cannot be at the zone apex; use type ALIAS'])
  assert.deepStrictEqual(out.shared, [4, 'a.example.test: a CNAME cannot share its name with another record'])
  assert.deepStrictEqual(out.mx, [3, 'record 1: MX records are not available here; use A, AAAA, CNAME or ALIAS'])
  assert.deepStrictEqual(out.mixed, [4, 'a.example.test: all its records must use the same routing policy'])
  assert.deepStrictEqual(out.nohc, [3, 'a.example.test: the failover primary needs a health_check'])
  assert.deepStrictEqual(out.simple2[0], 4)
  assert.deepStrictEqual(out.interval[0], 6)
  assert.deepStrictEqual(out.arrow[0], 3)
  assert.match(out.label[1], /not a valid DNS label/)
})

// Why: a DNS health check probes the target server as a whole (Network.probe with copy=None); one dead copy leaves the
// record healthy because the other copy still answers.
test('health check of a server target: one dead copy keeps the record healthy', async () => {
  const out = await run(`
s = setup()
s.parts["lb_main"].kill(copy=1); s.advance(60000)
[resolve(s, "www")[0], s.parts["dns"].stats()["healthy"]]
`)
  assert.deepStrictEqual(out, ['lb_main', { 'api.example.test->lb_main': true }])
})
