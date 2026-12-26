// tests: the load balancer simulator (plan phase L4d, 24-FORMATS.md section 15, ALB-shaped): rules and actions, the
// algorithms, health checks on the simulated clock (failover timing), 502/503/504, stickiness, slow start, the file
// checks with their lines, and determinism. The balancer forwards to real ServerParts through the fake network.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { front, getPythonRuntime } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

// Why these settings: a 10 s check, 2 failures to remove and 2 successes to restore (24 section 15.5's defaults),
// so detection takes two intervals and the timing assertions below are exact.
const LB = `# lb.yaml
load_balancer:
  timeout_seconds: 5
  rules:
    - match: { method: [GET, HEAD], path: ["/links/*", "/l?/*"] }
      forward_to: app
    - match: { method: POST, path: "/links" }
      forward_to: app
    - match: { path: "/status" }
      fixed_response: { status: 200, body: "ok" }
    - match: { path: "/old/*" }
      redirect: { status: 301, location: "https://new.example.test#{path}?#{query}" }
  target_groups:
    app:
      health_check: { path: /health, interval_seconds: 10, timeout_seconds: 5, healthy_threshold: 2, unhealthy_threshold: 2 }
`
const SETUP = `
def setup(seed=1, copies=2):
    s = Sim(seed)
    srv = s.add("server", "app", copies=copies)
    def who(req, copy):
        copy.memory["n"] = copy.memory.get("n", 0) + 1
        return {"copy": copy.index, "xff": req.headers.get("x-forwarded-for")}
    srv.add_route("GET", "/links/{code}", who)
    srv.add_route("POST", "/links", lambda req, copy: JSONResponse({"copy": copy.index}, 201))
    s.add("load-balancer", "lb", **FILES["lb"])
    s.wire()
    return s, srv
def copies(s, n, path="/links/a"):
    out = []
    for _ in range(n):
        r = s.send("lb", "GET", path)
        out.append(r[2]["copy"] if r[0] == 200 else r[0])
    return out
`
const run = (code, files = { lb: LB }) => front(SETUP + code, files)

// Why: ALB's rule semantics (24 15.2, [S195, S196]): conditions are a method list and up to five path patterns with
// * and ?, the first matching rule wins, fixed responses and redirects answer without a server, the redirect fills
// #{path} and #{query}, an unmatched request gets the default 404, and X-Forwarded-For carries the client IP.
test('rules: conditions, fixed response, redirect placeholders, default 404, X-Forwarded-For', async () => {
  const out = await run(`
s, srv = setup()
[s.send("lb", "GET", "/links/a"), s.send("lb", "GET", "/lx/zz")[0], s.send("lb", "DELETE", "/links/a")[0],
 s.send("lb", "POST", "/links")[0:3:2], s.send("lb", "GET", "/status"),
 s.send("lb", "GET", "/old/page", query={"a": "1"})[0:2], s.send("lb", "GET", "/links/b", client_ip="203.0.113.5")[2]["xff"]]
`)
  assert.deepStrictEqual(out[0], [200, { 'content-type': 'application/json' }, { copy: 1, xff: '192.0.2.10' }])
  assert.strictEqual(out[1], 404)  // matched rule 1 (? is one character) but the server has no /lx route
  assert.strictEqual(out[2], 404)
  assert.deepStrictEqual(out[3], [201, { copy: 1 }])  // the 404 for /lx/zz went to copy 2; DELETE matched no rule
  assert.deepStrictEqual(out[4], [200, { 'content-type': 'text/plain; charset=utf-8' }, 'ok'])
  assert.deepStrictEqual(out[5], [301, { location: 'https://new.example.test/old/page?a=1' }])
  assert.strictEqual(out[6], '203.0.113.5')
})

// Why: round robin sends requests in turn across healthy copies; least outstanding requests picks the copy with the
// fewest requests in progress (24 15.2, [S191]); a nested call while copy 1 is busy must therefore go to copy 2.
test('algorithms: round robin in turn; least outstanding avoids the busy copy', async () => {
  const lor = LB.replace('    app:\n', '    app:\n      algorithm: least_outstanding_requests\n')
  const out = await run(`
s, srv = setup()
rr = copies(s, 4)
s2, srv2 = setup()
seen = []
def nested(req, copy):
    inner = s2.send("lb", "GET", "/links/x")
    seen.append([copy.index, inner[2]["copy"]])
    return {"copy": copy.index}
srv2.add_route("GET", "/nest", nested)
lb2 = s2.parts["lb"]
lb2._rules[0].paths = lb2._rules[0].paths + (__import__("re").compile("/nest"),)
for _ in range(3):
    s2.send("lb", "GET", "/nest")
[rr, seen]
`, { lb: lor })
  assert.deepStrictEqual(out[0], [1, 2, 1, 2])
  for (const [outer, inner] of out[1]) assert.notStrictEqual(outer, inner)
})

// Why: the failover timing a test teaches (21 7.2 step 3): a copy killed at t=5 s still gets its share (as 502s) until
// two failed checks at t=10 s and t=20 s take it out; then every request goes to copy 1. After a restart it returns
// only after two good checks (t=30 s, t=40 s). Health-check probes never count as requests.
test('health checks: detection after unhealthy_threshold intervals, recovery after healthy_threshold', async () => {
  const out = await run(`
s, srv = setup()
r = {}
s.advance(5000); srv.kill(copy=2)
r["t5"] = copies(s, 2)
s.advance(10000 - s.clock.now_ms)
r["t10"] = copies(s, 2)
s.advance(20000 - s.clock.now_ms)
r["t20"] = copies(s, 3)
srv.restart(copy=2)
s.advance(30000 - s.clock.now_ms)
r["t30"] = copies(s, 2)
s.advance(40000 - s.clock.now_ms)
r["t40"] = copies(s, 2)
st = s.parts["lb"].stats()
r["stats"] = [st["lb_errors"], st["groups"]["app"]["health_changes"], srv.stats()["requests"]]
r
`)
  assert.deepStrictEqual(out.t5, [1, 502])
  assert.deepStrictEqual(out.t10, [1, 502])
  assert.deepStrictEqual(out.t20, [1, 1, 1])
  assert.deepStrictEqual(out.t30, [1, 1])
  assert.deepStrictEqual(out.t40, [2, 1])
  assert.deepStrictEqual(out.stats[0], { 502: 2, 503: 0, 504: 0 })
  assert.strictEqual(out.stats[1], 2)
})

// Why: 24 15.4: a group whose server has no copies answers 503 (nobody to send to); when every copy is unhealthy the
// balancer fails open instead, as ALB does (aws.json of the twins); a long `advance` catches up the checks without probing every interval one by one.
test('503 when the group has no server; long advances catch up', async () => {
  const lone = LB.replace('forward_to: app\n    - match: { method: POST', 'forward_to: ghost\n    - match: { method: POST') +
    '    ghost: {}\n'
  const out = await run(`
s, srv = setup()
srv.kill()
s.advance(20000)
r = [copies(s, 2), s.parts["lb"].stats()["lb_errors"]]
srv.restart()
s.advance(86_400_000)
probes = s.parts["lb"].stats()["groups"]["app"]["probes"]
r += [copies(s, 2), probes < 50, s.send("lb", "GET", "/links/a")[0]]
r
`, { lb: lone })
  assert.deepStrictEqual(out[0], [503, 503])
  assert.deepStrictEqual(out[1]['503'], 2)
  assert.deepStrictEqual(out[2], [503, 503])  // the GET rule now forwards to "ghost", which has no copies
  assert.strictEqual(out[3], true)
})

// Why: 24 15.4 rule 3 and Decision C6: a copy slower than timeout_seconds gives 504 from the balancer, while the
// copy's work stays done (its memory counted the request).
test('504 after timeout_seconds; the copy still did the work', async () => {
  const out = await run(`
s, srv = setup()
srv.slow(6000)
[s.send("lb", "GET", "/links/a"), srv.copies[0].memory, s.parts["lb"].stats()["lb_errors"]["504"]]
`)
  assert.deepStrictEqual(out[0], [504, { 'content-type': 'application/json' }, { error: 'gateway_timeout' }])
  assert.deepStrictEqual(out[1], { n: 1 })
  assert.strictEqual(out[2], 1)
})

// Why: stickiness (24 15.2, [S191]): the first answer sets an AWSALB cookie; requests carrying it stay on that copy;
// when that copy is taken out of rotation the next request moves and gets a new cookie; an expired cookie is ignored.
test('stickiness: AWSALB keeps a user on one copy until it is unhealthy or the cookie expires', async () => {
  const sticky = LB + '      stickiness: { enabled: true, duration_seconds: 60 }\n'
  const out = await run(`
s, srv = setup()
first = s.send("lb", "GET", "/links/a")
cookie = first[1]["set-cookie"].split(";")[0]
same = [s.send("lb", "GET", "/links/a", headers={"Cookie": "x=1; " + cookie})[2]["copy"] for _ in range(3)]
srv.kill(copy=1)
s.advance(20000)
moved = s.send("lb", "GET", "/links/a", headers={"Cookie": cookie})
s2, _ = setup()
c2 = s2.send("lb", "GET", "/links/a")[1]["set-cookie"].split(";")[0]
s2.advance(61000)
late = [s2.send("lb", "GET", "/links/a", headers={"Cookie": c2})[2]["copy"] for _ in range(2)]
[first[2]["copy"], first[1]["set-cookie"], same, moved[2]["copy"], moved[1]["set-cookie"] != first[1]["set-cookie"], late]
`, { lb: sticky })
  assert.strictEqual(out[0], 1)
  assert.match(out[1], /^AWSALB=[A-Za-z0-9_-]+; Expires=Thu, 01 Jan 2026 00:01:00 GMT; Path=\/$/)
  assert.deepStrictEqual(out[2], [1, 1, 1])
  assert.strictEqual(out[3], 2)
  assert.strictEqual(out[4], true)
  assert.deepStrictEqual(out[5], [2, 1])  // expired: round robin again
})

// Why: slow start (24 15.2, [S191]): a copy that comes back ramps its share up linearly over slow_start_seconds
// instead of receiving half the traffic at once.
test('slow start: a recovered copy gets a small, growing share', async () => {
  const slow = LB + '      slow_start_seconds: 100\n'
  const out = await run(`
s, srv = setup()
srv.kill(copy=2); s.advance(20000); srv.restart(copy=2); s.advance(40000 - s.clock.now_ms)
early = copies(s, 20)
s.advance(90000 - s.clock.now_ms)
late = copies(s, 20)
s.advance(150000 - s.clock.now_ms)
after = copies(s, 4)
[early.count(2), late.count(2), after]
`, { lb: slow })
  assert.ok(out[0] <= 2, `early share ${out[0]}`)
  assert.ok(out[1] > out[0] && out[1] < 10, `late share ${out[1]}`)
  assert.deepStrictEqual(out[2], [1, 2, 1, 2])
})

// Why: a broken file stops the world with the line of the mistake (base.py config_line), and every ALB constraint
// the subset depends on is enforced at load: unknown keys, check timeout below the interval, forward_to without a
// group, the default rule last, exactly one action, ALB's ranges, and arrows from the canvas.
test('file refusals carry their line', async () => {
  const bad = {
    unknown: 'load_balancer:\n  timeout: 3\n',
    hc: 'load_balancer:\n  target_groups:\n    app:\n      health_check:\n        interval_seconds: 10\n        timeout_seconds: 10\n',
    group: 'load_balancer:\n  rules:\n    - match: { path: "/x" }\n      forward_to: nope\n',
    order: 'load_balancer:\n  rules:\n    - fixed_response: { status: 200 }\n    - match: { path: "/x" }\n      fixed_response: { status: 200 }\n',
    two: 'load_balancer:\n  rules:\n    - match: { path: "/x" }\n      fixed_response: { status: 200 }\n      redirect: { status: 301, location: "/y" }\n',
    method: 'load_balancer:\n  rules:\n    - match: { method: get }\n      fixed_response: { status: 200 }\n',
    fixed3xx: 'load_balancer:\n  rules:\n    - match: { path: "/x" }\n      fixed_response: { status: 302 }\n',
    algo: 'load_balancer:\n  target_groups:\n    app:\n      algorithm: weighted_random\n',
    slow: 'load_balancer:\n  target_groups:\n    app:\n      slow_start_seconds: 10\n',
    arrow: 'load_balancer:\n  target_groups:\n    other: {}\n',
  }
  const out = await front(`
{k: refusal("load-balancer", "lb", FILES[k], **({"arrows": ["app"]} if k == "arrow" else {})) for k in FILES}
`, bad)
  assert.deepStrictEqual(out.unknown, [2, "load_balancer: unknown setting 'timeout'; known: rules, target_groups, timeout_seconds"])
  assert.deepStrictEqual(out.hc, [6, "target group 'app' health_check: timeout_seconds must be smaller than interval_seconds"])
  assert.deepStrictEqual(out.group, [4, "rule 1: forward_to 'nope' has no target group; add it under target_groups"])
  assert.deepStrictEqual(out.order, [3, 'rule 1: only the last rule may have no match (it is the default rule)'])
  assert.deepStrictEqual(out.two, [3, 'rule 1: give exactly one action: forward_to, fixed_response or redirect'])
  assert.match(out.method[1], /unknown method 'get' \(write it in capitals: GET\)/)
  assert.deepStrictEqual(out.fixed3xx[0], 4)
  assert.match(out.algo[1], /weighted_random is not available yet/)
  assert.match(out.slow[1], /0 \(off\) or from 30 to 900/)
  assert.deepStrictEqual(out.arrow, [3, "'other' is not connected to lb; draw an arrow from lb to it, or name one of: app"])
})

// Why: a killed balancer refuses connections at once (the caller's client sees ConnectError), and the same seed
// gives the same sequence of copies, statuses and times.
test('kill refuses; same seed, same trace', async () => {
  const code = `
s, srv = setup(seed=3)
srv.kill(copy=1)
r = [s.send("lb", "GET", "/links/a") for _ in range(3)]
s.advance(25000)
r += [s.send("lb", "GET", "/links/a") + [s.clock.now_ms] for _ in range(3)]
s.parts["lb"].kill()
r + [s.send("lb", "GET", "/links/a")]
`
  const a = await run(code)
  assert.strictEqual(a[a.length - 1], 'ConnectRefused')
  assert.deepStrictEqual(a, await run(code))
})

// Why: Decision C8: behind a load balancer the server's TCP peer is the balancer, so `request.client.host` is the
// forwarding part's fixed internal address and the end client shows only in X-Forwarded-For.
test('forwarding: client.host is the balancer, the end client only in X-Forwarded-For', async () => {
  const out = await run(`
s, srv = setup()
srv.add_route("GET", "/who", lambda req, copy: {"host": req.client.host, "xff": req.headers.get("x-forwarded-for")})
s.parts["lb"]._rules[0].paths += (__import__("re").compile("/who"),)
s.send("lb", "GET", "/who", client_ip="203.0.113.5")[2]
`)
  assert.deepStrictEqual(out, { host: '10.0.0.2', xff: '203.0.113.5' })
})

// Why: a server runs at least 2 copies even when the canvas says 1 (21 7.2), and the balancer must spread over all of
// them (Network.copies is the real count), so "data kept in one copy's memory" shows behind a load balancer too.
test('a canvas count of 1 still spreads over the two copies the server runs', async () => {
  const out = await run(`
s, srv = setup(copies=1)
[copies(s, 4), [c.memory["n"] for c in srv.copies]]
`)
  assert.deepStrictEqual(out, [[1, 2, 1, 2], [2, 2]])
})

// Why: a drawing with two server groups behind one balancer must be judged with both (a `forward_to` list).
test('a forward to several groups takes them in turn, leaves out one with no healthy copy, and refuses a repeat', async () => {
  const both = LB.replace(/forward_to: app/g, 'forward_to: [app, app_b]') + '    app_b: { health_check: { path: /health, interval_seconds: 10 } }\n'
  const out = await run(`
s = Sim(1)
def named(name):
    srv = s.add("server", name, copies=1)
    srv.add_route("GET", "/links/{code}", lambda req, copy: {"copy": name})
    return srv
a, b = named("app"), named("app_b")
s.add("load-balancer", "lb", **FILES["lb"])
s.wire()
first = copies(s, 4)
b.kill()
s.advance(60000)
[first, copies(s, 3)]
`, { lb: both })
  assert.deepStrictEqual(out[0], ['app', 'app_b', 'app', 'app_b'])
  assert.deepStrictEqual(out[1], ['app', 'app', 'app'])
  await assert.rejects(run('s, srv = setup()', { lb: LB.replace('forward_to: app', 'forward_to: [app, app]') }), /list of different servers/)
})

// Why: a test of several days with an idle stream reader ticks thousands of times; settled targets take one round each
test('health checks that agree with every target\'s state are not repeated after a long wait', async () => {
  const out = await run(`
s, srv = setup()
s.advance(86_400_000)
s.parts["lb"].stats()["groups"]["app"]["probes"]
`)
  assert.strictEqual(out, 2)
})
