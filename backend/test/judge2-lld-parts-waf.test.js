// tests: the firewall simulator (plan phase L4d, 24-FORMATS.md section 18, AWS WAF-shaped): rule order by priority,
// allow/block/count, the default action, detection mode, IP/path/method conditions, rate-based rules with their window
// and Retry-After, custom block status, the file checks and determinism.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { front, getPythonRuntime } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

const WAF = `# waf.yaml
waf:
  mode: prevention
  default_action: allow
  rules:
    - priority: 30
      name: protect_admin
      match: { path: { prefix: "/admin" } }
      action: block
    - priority: 10
      name: office
      match: { ip: ["203.0.113.0/24"] }
      action: allow
    - priority: 20
      name: bad_network
      match: { ip: ["198.51.100.0/24", "2001:db8::/32"] }
      action: block
    - priority: 40
      name: watch_posts
      match: { method: POST }
      action: count
    - priority: 50
      name: scrapers
      match: { path: { contains: "/links/" } }
      rate: { limit: 10, window_seconds: 60 }
      action: block
    - priority: 60
      name: teapot
      match: { path: { exact: "/tea" } }
      action: block
      block_status: 418
`
const SETUP = `
def setup(text="waf", seed=1):
    s = Sim(seed)
    srv = s.add("server", "app")
    srv.add_route("GET", "/{p}", lambda req, copy: {"ok": True})
    srv.add_route("GET", "/links/{p}", lambda req, copy: {"ok": True})
    srv.add_route("GET", "/admin/{p}", lambda req, copy: {"admin": True})
    srv.add_route("POST", "/links/{p}", lambda req, copy: {"posted": True})
    s.add("waf", "waf", arrows=["app"], **FILES[text])
    s.wire()
    return s
`
const run = (code, files = { waf: WAF }) => front(SETUP + code, files)

// Why: rules run by priority, not file order (AWS [S244]): the office allow (10) ends evaluation before the admin
// block (30); a bad network is blocked with 403 {"error": "forbidden"}; IPv6 ranges work; an unmatched request gets
// the default action; a custom block status is used as written.
test('priority order, allow ends evaluation, 403 block, IPv6, default allow, custom status', async () => {
  const out = await run(`
s = setup()
[s.send("waf", "GET", "/admin/x", client_ip="203.0.113.9")[2], s.send("waf", "GET", "/admin/x")[0:3:2],
 s.send("waf", "GET", "/home", client_ip="198.51.100.200")[0], s.send("waf", "GET", "/home", client_ip="2001:db8::1")[0],
 s.send("waf", "GET", "/home")[2], s.send("waf", "GET", "/tea")[0:3:2], s.parts["waf"].stats()["rules"]]
`)
  assert.deepStrictEqual(out[0], { admin: true })
  assert.deepStrictEqual(out[1], [403, { error: 'forbidden' }])
  assert.strictEqual(out[2], 403)
  assert.strictEqual(out[3], 403)
  assert.deepStrictEqual(out[4], { ok: true })
  assert.deepStrictEqual(out[5], [418, { error: 'blocked' }])
  assert.deepStrictEqual(out[6], { office: 1, bad_network: 2, protect_admin: 1, watch_posts: 0, scrapers: 0, teapot: 1 })
})

// Why: count is non-terminating (AWS [S244]): a POST is counted and still reaches the server; detection mode turns
// every block into a count (Azure Detection, Cloud Armor preview [S250, S248]); default_action block refuses the rest.
test('count goes on; detection mode only counts; default block', async () => {
  const det = WAF.replace('mode: prevention', 'mode: detection')
  const deny = 'waf:\n  default_action: block\n  rules:\n    - priority: 1\n      match: { path: { exact: "/open" } }\n      action: allow\n'
  const out = await run(`
s = setup()
post = s.send("waf", "POST", "/links/a")[2]
d = setup("det")
r = [post, s.parts["waf"].stats()["counted"], d.send("waf", "GET", "/admin/x")[2], d.parts["waf"].stats()["counted"]]
b = setup("deny")
r + [b.send("waf", "GET", "/open")[0], b.send("waf", "GET", "/closed")[0:3:2]]
`, { waf: WAF, det, deny })
  assert.deepStrictEqual(out, [{ posted: true }, 1, { admin: true }, 1, 200, [403, { error: 'forbidden' }]])
})

// Why: a rate-based rule (24 18.2, [S246]) matches only once one client IP sent more than `limit` matching requests in
// the sliding window: the 11th answers 429 with Retry-After until the oldest request leaves the window; another IP has
// its own count; non-matching paths do not count.
test('rate-based rule: per-IP sliding window, 429 with Retry-After, recovery', async () => {
  const out = await run(`
s = setup()
codes = []
for i in range(11):
    codes.append(s.send("waf", "GET", "/links/a")[0])
    s.clock.advance(1000)
s.clock.advance(9000)
blocked = s.send("waf", "GET", "/links/a")
other_ip = s.send("waf", "GET", "/links/a", client_ip="192.0.2.99")[0]
other_path = s.send("waf", "GET", "/home")[0]
s.clock.advance(60000)
later = s.send("waf", "GET", "/links/a")[0]
[codes, blocked, other_ip, other_path, later]
`)
  // Why the 11th passes: the rate is looked at every 10 s, and the check at second 10 still saw only 10
  assert.deepStrictEqual(out[0], [200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200])
  assert.strictEqual(out[1][0], 429)
  assert.deepStrictEqual(out[1][2], { error: 'too_many_requests' })
  assert.ok(Number(out[1][1]['retry-after']) >= 1 && Number(out[1][1]['retry-after']) <= 60, out[1][1]['retry-after'])
  assert.deepStrictEqual(out.slice(2), [200, 200, 200])
})

// Why: the file follows AWS WAF's own rules at load, each at its line: unique priorities, the rate windows AWS offers,
// a rule with something to match, exactly one path test, a valid CIDR, block_status only on a block, one arrow.
test('file refusals carry their line', async () => {
  const bad = {
    prio: 'waf:\n  rules:\n    - { priority: 1, match: { method: GET }, action: count }\n    - { priority: 1, match: { method: POST }, action: count }\n',
    window: 'waf:\n  rules:\n    - priority: 1\n      rate: { limit: 100, window_seconds: 30 }\n      action: block\n',
    empty: 'waf:\n  rules:\n    - priority: 1\n      action: block\n',
    path: 'waf:\n  rules:\n    - priority: 1\n      match: { path: { prefix: "/a", exact: "/b" } }\n      action: block\n',
    cidr: 'waf:\n  rules:\n    - priority: 1\n      match: { ip: ["300.1.1.1/8"] }\n      action: block\n',
    status: 'waf:\n  rules:\n    - priority: 1\n      match: { method: GET }\n      action: count\n      block_status: 429\n',
    mode: 'waf:\n  mode: block\n',
  }
  const out = await front(`{k: refusal("waf", "waf", FILES[k], arrows=["app"]) for k in FILES}`, bad)
  assert.deepStrictEqual(out.prio, [4, 'rule 2: priority 1 is already used by rule 1'])
  assert.deepStrictEqual(out.window, [4, 'rule 1 rate: window_seconds must be one of 60, 120, 300, 600, got 30'])
  assert.deepStrictEqual(out.empty, [3, 'rule 1: a rule needs a match (ip, path or method) or a rate'])
  assert.deepStrictEqual(out.path[0], 4)
  assert.deepStrictEqual(out.cidr[0], 4)
  assert.deepStrictEqual(out.status, [6, 'rule 1: block_status applies only to action: block'])
  assert.deepStrictEqual(out.mode[0], 2)
  const noTarget = await front(`refusal("waf", "waf", {"config": None, "lines": {}}, arrows=["a", "b"])`)
  assert.match(noTarget[1], /exactly one arrow/)
})

// Why: allowed traffic carries the protected part's own answers and failures (the firewall adds none, 24 18.4), and the
// same seed gives the same trace.
test('passes the protected part through; determinism', async () => {
  const out = await run(`
s = setup()
s.parts["app"].kill()
s.send("waf", "GET", "/home")
`)
  assert.strictEqual(out, 'ConnectRefused')
  const code = `
s = setup(seed=4)
[s.send("waf", "GET", "/links/a", client_ip=ip)[0:2] + [s.clock.now_ms] for ip in ["192.0.2.1"] * 12 + ["198.51.100.1"]]
`
  assert.deepStrictEqual(await run(code), await run(code))
})
