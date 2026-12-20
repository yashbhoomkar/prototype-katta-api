// tests: the HLD judge's route step (backend/judge2/hld/route): each endpoint's path through a drawing. Why: the shape rules, the
// costs and the engine all stand on these paths, and a path that wrongly says "served" or "unreachable" would pass or fail
// a design for the wrong reason. Problems are asserted as DATA, because phase H6 turns them into verdicts.
const { test } = require('node:test')
const assert = require('node:assert')
const { computePaths, pathFor } = require('../judge2/hld/route')
const { tinySpec, client, server, part, arrows, design, realProblem, realDesign, near } = require('./judge2-hld-kit')

const GET = 'GET /items/{id}'
const POST = 'POST /items'
const ids = (nodes) => nodes.map((n) => n.part)
const weight = (path, from, to) => path.edges.find((e) => e.from === from && e.to === to)?.weight

// a drawing with every ingredient: two callers, a balancer, a big server group and a small one that serves only reads, a
// cache and a database below them
function mixed() {
  return design(
    [
      client('u', 'user'),
      client('a', 'admin'),
      part('lb', 'load-balancer', { nodes: 2 }),
      server('big', 22),
      server('small', 11, [GET], 'zone-b'),
      part('cache', 'cache', { nodes: 2 }),
      part('db', 'sql-database', { replicas: 1 }),
    ],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'big'], ['lb', 'small'], ['big', 'cache'], ['big', 'db'], ['small', 'cache'], ['small', 'db']),
  )
}

// Intent: the whole path model in one picture: weights by copies, serving parts by Serves list, calls below them
test('a read goes caller, balancer, the servers that serve it, then what they call', () => {
  const paths = computePaths(tinySpec(), mixed())
  const get = pathFor(paths, GET)
  assert.strictEqual(get.ok, true)
  assert.deepStrictEqual(ids(get.nodes), ['u', 'lb', 'big', 'small'])
  assert.deepStrictEqual(get.nodes.map((n) => n.as), ['client', 'front', 'serving', 'serving'])
  assert.deepStrictEqual(get.callers, [{ id: 'user', clients: ['u'], entry: ['lb'], reached: true }])
  // Why: the balancer spreads over copies, so 22 copies take twice the share of 11 (22/33 and 11/33)
  assert.ok(near(weight(get, 'lb', 'big'), 2 / 3) && near(weight(get, 'lb', 'small'), 1 / 3))
  assert.strictEqual(weight(get, 'u', 'lb'), 1)
  assert.deepStrictEqual(get.serving.map((s) => [s.part, s.calls]), [
    ['big', [{ part: 'cache', depth: 1 }, { part: 'db', depth: 1 }]],
    ['small', [{ part: 'cache', depth: 1 }, { part: 'db', depth: 1 }]],
  ])
  assert.deepStrictEqual(get.problems, [])
})

// Intent: the Serves list decides who handles a request; a server that does not list the endpoint must get none of it
test('a write goes only to the servers whose Serves list names it', () => {
  const post = pathFor(computePaths(tinySpec(), mixed()), POST)
  // Why: `small` serves only GET, so the balancer sends no create to it, and `big` takes all of it
  assert.deepStrictEqual(ids(post.nodes), ['a', 'lb', 'big'])
  assert.strictEqual(weight(post, 'lb', 'big'), 1)
  assert.strictEqual(post.edges.some((e) => e.to === 'small'), false)
  assert.strictEqual(post.ok, true)
})

// Intent: H-G01 and H-G02 need the unreachable caller as data they can list, not an exception that stops the run
test('a caller with no arrow is data, not an exception', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', { nodes: 1 }), server('s', 2)],
    arrows(['u', 'lb'], ['lb', 's']),
  )
  const paths = computePaths(tinySpec(), d)
  assert.strictEqual(pathFor(paths, GET).ok, true)
  const post = pathFor(paths, POST)
  assert.strictEqual(post.ok, false)
  assert.deepStrictEqual(post.callers, [{ id: 'admin', clients: ['a'], entry: [], reached: false }])
  // hasArrow false says "draw an arrow from this caller"; the servers it never reaches are not the issue
  assert.deepStrictEqual(post.problems, [{ code: 'caller_cannot_reach', caller: 'admin', hasArrow: false, reachesNonServing: [] }])
  assert.deepStrictEqual(post.nodes, [])
})

// Intent: the shape rule must be able to say which caller is missing
test('a caller that is not on the canvas at all is reported by name', () => {
  const d = design([client('u', 'user'), server('s', 2)], arrows(['u', 's']))
  const post = pathFor(computePaths(tinySpec(), d), POST)
  assert.deepStrictEqual(post.problems.map((p) => [p.code, p.caller]), [['caller_not_on_canvas', 'admin']])
  assert.strictEqual(post.ok, false)
})

// Intent: the usual mistake is a forgotten Serves entry; the problem must name the servers that were reached
test('servers that are reached but do not list the endpoint are named, and "nobody serves it" is its own problem', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', {}), server('s', 2, [GET]), server('t', 2, [GET])],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['lb', 't']),
  )
  const post = pathFor(computePaths(tinySpec(), d), POST)
  assert.strictEqual(post.ok, false)
  assert.deepStrictEqual(post.problems, [
    { code: 'no_part_serves', endpoint: POST },
    { code: 'caller_cannot_reach', caller: 'admin', hasArrow: true, reachesNonServing: ['s', 't'] },
  ])
  // the read is untouched by the create's problem
  assert.strictEqual(pathFor(computePaths(tinySpec(), d), GET).ok, true)
})

// Intent: a small design may have no balancer; that is a valid path
test('a caller can reach a server directly, with nothing in front', () => {
  const d = design([client('u', 'user'), client('a', 'admin'), server('s', 3)], arrows(['u', 's'], ['a', 's']))
  const get = pathFor(computePaths(tinySpec(), d), GET)
  assert.deepStrictEqual(ids(get.nodes), ['u', 's'])
  assert.deepStrictEqual(get.callers[0].entry, ['s'])
})

// Intent: the path follows the drawn arrows: a CDN on the read side must not appear on the create's path
test('forwarding parts chain: a CDN, then a balancer, then servers, with weights per step', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('cdn', 'cdn', { copies: 2 }), part('lb', 'load-balancer', {}), server('s', 5)],
    arrows(['u', 'cdn'], ['cdn', 'lb'], ['a', 'lb'], ['lb', 's']),
  )
  const paths = computePaths(tinySpec(), d)
  assert.deepStrictEqual(ids(pathFor(paths, GET).nodes), ['u', 'cdn', 'lb', 's'])
  // the admin never goes through the CDN: the path follows the arrows, not the part kinds
  assert.deepStrictEqual(ids(pathFor(paths, POST).nodes), ['a', 'lb', 's'])
})

// Intent: a part that gets no traffic for the endpoint must not be charged for it
test('a part that is not on the way is not on the path: a cache beside the balancer, a server that serves nothing here', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('lb', 'load-balancer', {}), part('side', 'cache', {}), server('s', 2), server('idle', 2, [])],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 'side'], ['lb', 's'], ['lb', 'idle']),
  )
  const get = pathFor(computePaths(tinySpec(), d), GET)
  assert.deepStrictEqual(ids(get.nodes), ['u', 'lb', 's'])
  assert.strictEqual(weight(get, 'lb', 's'), 1)
})

// Intent: costs map roles to the parts a server calls, including behind a queue; the walk must be ordered and finite
test('what a server calls is found through the arrows, nearest first, and never loops back', () => {
  const d = design(
    [
      client('u', 'user'),
      client('a', 'admin'),
      part('lb', 'load-balancer', {}),
      server('s', 2),
      part('q', 'queue', {}),
      part('w', 'worker', { copies: 2 }),
      part('db', 'sql-database', {}),
    ],
    arrows(['u', 'lb'], ['a', 'lb'], ['lb', 's'], ['s', 'q'], ['q', 'w'], ['w', 'db'], ['s', 'lb'], ['w', 'u']),
  )
  const get = pathFor(computePaths(tinySpec(), d), GET)
  // Why: the queue is called at depth 1, the worker behind it at 2, the database at 3; the arrow back to the balancer and the
  // one to a client are not "calls"
  assert.deepStrictEqual(get.serving[0].calls, [{ part: 'q', depth: 1 }, { part: 'w', depth: 2 }, { part: 'db', depth: 3 }])
})

// Intent: a gateway and a function are as valid an entry and server as a balancer and a server; the route must not assume one shape
test('an API gateway in front of a function serves like a balancer in front of servers', () => {
  const d = design(
    [
      client('u', 'user'),
      client('a', 'admin'),
      part('gw', 'api-gateway', {}),
      { id: 'fn', kind: 'function', name: 'fn', sizes: { copies: 4 }, serves: [GET, POST] },
      { id: 'w', kind: 'worker', name: 'w', sizes: { copies: 2 } },
    ],
    arrows(['u', 'gw'], ['a', 'gw'], ['gw', 'fn'], ['fn', 'w']),
  )
  const get = pathFor(computePaths(tinySpec(), d), GET)
  assert.deepStrictEqual(get.nodes.map((n) => [n.part, n.as]), [['u', 'client'], ['gw', 'front'], ['fn', 'serving']])
  assert.deepStrictEqual(get.serving[0].calls, [{ part: 'w', depth: 1 }])
  assert.strictEqual(get.ok, true)
})

// Intent: a worker never serves an endpoint, so a Serves list on one is a mistake the reader must be told about
test('a worker cannot have a Serves list', () => {
  assert.throws(
    () => design([client('u', 'user'), { id: 'w', kind: 'worker', name: 'w', serves: [GET] }], []),
    (e) => e.problems.some((p) => p.message.includes('only a server or function has a Serves list, not worker')),
  )
})

// Intent: a drawn loop must never hang the judge
test('a loop between forwarding parts does not hang and is reported', () => {
  const d = design(
    [client('u', 'user'), client('a', 'admin'), part('x', 'load-balancer', {}), part('y', 'load-balancer', {}), server('s', 2)],
    arrows(['u', 'x'], ['a', 'x'], ['x', 'y'], ['y', 'x'], ['y', 's']),
  )
  const get = pathFor(computePaths(tinySpec(), d), GET)
  assert.strictEqual(get.ok, true)
  assert.deepStrictEqual(get.problems, [{ code: 'cycle', parts: ['x', 'y'] }])
})

// Intent: every listed caller must have a path (H-G02), not just one
test('an endpoint with two callers needs both of them connected', () => {
  const spec = tinySpec((p) => {
    p.endpoints[0].called_by = ['user', 'admin']
  })
  const d = design([client('u', 'user'), server('s', 2)], arrows(['u', 's']))
  const get = pathFor(computePaths(spec, d), GET)
  assert.deepStrictEqual(get.callers.map((c) => [c.id, c.reached]), [['user', true], ['admin', false]])
  assert.strictEqual(get.ok, false)
})

// Intent: the same input must give the same output, in the browser and on the server
test('paths come out in the problem order, frozen, and the same input gives deep-equal output', () => {
  const a = computePaths(tinySpec(), mixed())
  const b = computePaths(tinySpec(), mixed())
  assert.deepStrictEqual(a, b)
  assert.deepStrictEqual(a.map((p) => p.endpoint), [GET, POST])
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a[0].edges[0]))
  assert.strictEqual(pathFor(a, 'GET /nope'), null)
})

// ---- the URL shortener ---------------------------------------------------------------------------------------------

// Intent: a correct drawing must route cleanly, or the judge would fail designs it must accept
test('the three correct designs: both endpoints reach servers with no problem', async () => {
  const spec = await realProblem()
  const expected = {
    'correct/kv-cache-three-zones': { get: ['phone', 'lb', 'api_a', 'api_b', 'api_c'], post: ['marketing', 'lb', 'api_a', 'api_b', 'api_c'] },
    'correct/cdn-sql-cache': { get: ['phone', 'cdn', 'lb', 'api_a', 'api_b', 'api_c'], post: ['marketing', 'lb', 'api_a', 'api_b', 'api_c'] },
    'correct/sql-replicas-two-zones': { get: ['phone', 'lb', 'api_a', 'api_b'], post: ['marketing', 'lb', 'api_a', 'api_b'] },
  }
  for (const [file, want] of Object.entries(expected)) {
    const paths = computePaths(spec, await realDesign(file))
    const get = pathFor(paths, 'GET /links/{code}')
    const post = pathFor(paths, 'POST /links')
    assert.deepStrictEqual([get.ok, post.ok, get.problems, post.problems], [true, true, [], []], file)
    assert.deepStrictEqual([ids(get.nodes), ids(post.nodes)], [want.get, want.post], file)
  }
})

// Intent: the plan's walk-through splits traffic evenly over equal groups of servers
test('URL shortener design A: the balancer splits evenly over three equal groups, and each calls the cache and the table', async () => {
  const get = pathFor(computePaths(await realProblem(), await realDesign('correct/kv-cache-three-zones')), 'GET /links/{code}')
  for (const s of ['api_a', 'api_b', 'api_c']) assert.ok(near(weight(get, 'lb', s), 1 / 3), s)
  assert.deepStrictEqual(get.serving.map((s) => s.calls.map((c) => c.part)), [['cache', 'store'], ['cache', 'store'], ['cache', 'store']])
})

// Intent: this wrong design must fail H-G01 and H-G02, so route must show it as a caller with no arrow
test('wrong design marketing-no-arrow: the create has no path and the problem says the caller has no arrow', async () => {
  const paths = computePaths(await realProblem(), await realDesign('wrong/marketing-no-arrow'))
  assert.strictEqual(pathFor(paths, 'GET /links/{code}').ok, true)
  const post = pathFor(paths, 'POST /links')
  assert.deepStrictEqual(post.problems, [{ code: 'caller_cannot_reach', caller: 'marketing', hasArrow: false, reachesNonServing: [] }])
})

// Intent: this wrong design must fail H-G02, so route must show which servers were reached without the Serves entry
test('wrong design create-not-served: the create reaches three servers that do not list it', async () => {
  const paths = computePaths(await realProblem(), await realDesign('wrong/create-not-served'))
  assert.strictEqual(pathFor(paths, 'GET /links/{code}').ok, true)
  assert.deepStrictEqual(pathFor(paths, 'POST /links').problems, [
    { code: 'no_part_serves', endpoint: 'POST /links' },
    { code: 'caller_cannot_reach', caller: 'marketing', hasArrow: true, reachesNonServing: ['api_a', 'api_b', 'api_c'] },
  ])
})

// Intent: shape rules must always receive data, whatever is wrong with the drawing
test('every wrong URL shortener design routes without throwing, so the shape rules always get data', async () => {
  const fs = require('fs')
  const path = require('path')
  const spec = await realProblem()
  const dir = path.join(__dirname, '..', '..', 'content', 'problems2', 'url-shortener', 'hld', 'designs', 'wrong')
  for (const f of fs.readdirSync(dir)) {
    const paths = computePaths(spec, await realDesign(`wrong/${f.replace(/\.yaml$/, '')}`))
    assert.strictEqual(paths.length, 2, f)
  }
})
