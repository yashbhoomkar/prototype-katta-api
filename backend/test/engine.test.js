const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { serveApp, ORIGIN } = require('./helpers')
const { createRuns, askJudge } = require('../engine/runs')
const { createEngine } = require('../engine')

const RESULT = { ending: 'judged', tests: [] }
const BODY = { problem: 'short-links', version: 1, drawing: { boxes: {} } }

const listen = (t, handler) => new Promise((resolve) => {
  const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))
  t.after(() => server.close())
})
const site = async (t, runs, engineLimits) => {
  const servers = []
  t.after(() => servers.forEach((server) => server.close()))
  return serveApp(servers, { engineRuns: runs, engineLimits })
}
const post = (url, body = BODY, origin = ORIGIN) => fetch(`${url}/v1/engine/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body) })
const look = async (url, id) => (await fetch(`${url}/v1/engine/runs/${id}`)).json()
const later = () => new Promise((resolve) => setImmediate(resolve))

test('a drawing is judged and its result can be fetched', async (t) => {
  let sent
  const url = await site(t, createRuns({ judge: async (submission) => { sent = submission; return RESULT } }))
  const res = await post(url)
  assert.equal(res.status, 202)
  const { id } = await res.json()
  assert.deepEqual(await look(url, id), { state: 'done', result: RESULT })
  // exactly the judge's six keys: it refuses any other shape
  assert.deepEqual(sent, { problem: 'short-links', version: 1, cloud: 'aws', settings: {}, files: null, drawing: { boxes: {} } })
})

test('code, a wrong shape and a stranger site are refused', async (t) => {
  const url = await site(t, createRuns({ judge: async () => assert.fail('nothing may reach the judge') }))
  for (const body of [{ ...BODY, drawing: undefined, files: { 'a.py': 'x' } }, { ...BODY, problem: '../x' }, { ...BODY, version: 0 }, { ...BODY, drawing: [] }]) assert.equal((await post(url, body)).status, 400)
  assert.equal((await post(url, BODY, 'https://evil.example')).status, 403)
  assert.equal((await fetch(`${url}/v1/engine/runs/nope`)).status, 404)
})

test('a quick run says so to the judge and has a limit of its own', async (t) => {
  const sent = []
  const url = await site(t, createRuns({ judge: async (submission) => { sent.push(submission.settings); return RESULT } }), { runLimit: 1, quickLimit: 2 })
  const all = []
  for (const quick of [true, true, true, false, 'yes']) all.push((await post(url, { ...BODY, quick })).status)
  assert.deepEqual(all, [202, 202, 429, 202, 429])
  await later()
  assert.deepEqual(sent, [{ quick: true }, { quick: true }, {}])
})

test('a check asks the judge at once, also while a run goes on', async (t) => {
  const check = (url, body = BODY, origin = ORIGIN) => fetch(`${url}/v1/engine/check`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body) })
  const runs = createRuns({ judge: () => new Promise(() => {}), check: async ({ problem }) => ({ problems: [`Api line 2: ${problem}`] }) })
  const url = await site(t, runs, { checkLimit: 4 })
  await post(url)
  assert.deepEqual(await (await check(url)).json(), { problems: ['Api line 2: short-links'] })
  assert.equal((await check(url, { ...BODY, drawing: 'x' })).status, 400)
  assert.equal((await check(url, BODY, 'https://evil.example')).status, 403)
  const silent = await site(t, createRuns({ judge: async () => RESULT, check: async () => { throw new Error('gone') } }))
  assert.equal((await check(silent)).status, 503)
})

test('one address gets only so many runs', async (t) => {
  const url = await site(t, createRuns({ judge: async () => RESULT }), { runLimit: 2 })
  assert.deepEqual([(await post(url)).status, (await post(url)).status, (await post(url)).status], [202, 202, 429])
})

test('without a judge the routes do not exist', async (t) => {
  assert.equal(createEngine({}), null)
  assert.equal((await post(await site(t, null))).status, 404)
})

test('runs go one at a time, in order, and a full queue refuses', async () => {
  const open = []
  const runs = createRuns({ judge: (s) => new Promise((resolve) => open.push([s, resolve])), maxWaiting: 2 })
  const [a, b, c] = [runs.add('a'), runs.add('b'), runs.add('c')]
  assert.equal(runs.add('d'), null)
  assert.equal(runs.look(a).state, 'running')
  assert.deepEqual([runs.look(b), runs.look(c)], [{ state: 'waiting', ahead: 1 }, { state: 'waiting', ahead: 2 }])
  open[0][1](RESULT)
  await later()
  assert.deepEqual(open.map(([s]) => s), ['a', 'b'])
  assert.equal(runs.look(a).state, 'done')
})

// Why: a quick run of seconds waited minutes behind full ones, which nearly every solver complained about
test('a quick run goes before the full ones, and no full one is passed more than twice', async () => {
  const open = []
  const runs = createRuns({ judge: (s) => new Promise((resolve) => open.push([s.name, resolve])) })
  const full = (name) => ({ name, settings: {} })
  const quick = (name) => ({ name, settings: { quick: true } })
  const ids = [full('running'), full('f1'), full('f2'), quick('q1'), quick('q2'), quick('q3')].map((one) => runs.add(one))
  // q3 may not pass f1 and f2 again; `ahead` is what the reader sees
  assert.deepEqual(ids.slice(1).map((id) => runs.look(id).ahead), [3, 4, 1, 2, 5])
  for (let i = 0; i < ids.length; i++) {
    open[i][1](RESULT)
    await later()
  }
  assert.deepEqual(open.map(([name]) => name), ['running', 'q1', 'q2', 'f1', 'f2', 'q3'])
})

test('a waiting run whose reader left is dropped, a finished one is forgotten later', async () => {
  let time = 0
  const open = []
  const runs = createRuns({ judge: () => new Promise((resolve) => open.push(resolve)), goneMs: 100, keepMs: 1000, now: () => time })
  const [a, b, c] = [runs.add('a'), runs.add('b'), runs.add('c')]
  time = 90
  runs.look(c)
  time = 150
  assert.equal(runs.look(b), null)
  assert.deepEqual(runs.look(c), { state: 'waiting', ahead: 1 })
  open[0](RESULT)
  await later()
  assert.equal(runs.look(c).state, 'running')
  time = 1200
  assert.equal(runs.look(a), null)
})

test('a judge that fails is told as a missing result, and the next run goes on', async () => {
  const said = []
  const runs = createRuns({ judge: async (s) => { if (s === 'a') throw new Error('judge answered 500'); return RESULT }, log: (words) => said.push(words) })
  const [a, b] = [runs.add('a'), runs.add('b')]
  await later()
  await later()
  assert.deepEqual([runs.look(a), runs.look(b)], [{ state: 'done', result: null }, { state: 'done', result: RESULT }])
  assert.deepEqual(said, ['engine run failed: judge answered 500'])
})

test('the judge is asked with its key; another answer than 200 is a failure', async (t) => {
  let status = 200
  const url = await listen(t, (req, res) => {
    assert.deepEqual([req.method, req.url, req.headers.authorization], ['POST', '/judge', 'Bearer k'])
    res.writeHead(status).end(JSON.stringify(RESULT))
  })
  const ask = askJudge({ url, key: 'k' })
  assert.deepEqual(await ask(BODY), RESULT)
  status = 503
  await assert.rejects(ask(BODY), /judge answered 503/)
})
