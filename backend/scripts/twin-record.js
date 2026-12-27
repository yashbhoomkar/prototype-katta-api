#!/usr/bin/env node
// Records what the REAL Redis and PostgreSQL answer to the cases of test/twins (42-COMPONENT-ALGORITHMS.md section C).
// Usage: node scripts/twin-record.js [redis|postgres]
// Why our own tiny wire clients: the repo has no Redis or PostgreSQL package and the brief allows no new one.
// Why each recording is made only here: CI compares with the saved files and needs no real product.
const fs = require('node:fs')
const os = require('node:os')
const net = require('node:net')
const path = require('node:path')
const { spawn, execFileSync } = require('node:child_process')
const { PRODUCTS, caseFiles, recordedPath, shorten } = require('../test/twins/cases')

const PG_BIN = process.env.PG_BIN || '/usr/lib/postgresql/16/bin'
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

// Why asked from the system: a fixed port could belong to another session's server.
const freePort = () => new Promise((done) => {
  const server = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address()
    server.close(() => done(port))
  })
})

// Why retried: the server we just started takes a moment to listen.
async function connect(port) {
  for (let i = 0; i < 100; i++) {
    const socket = await new Promise((done) => {
      const s = net.connect(port, '127.0.0.1', () => done(s))
      s.on('error', () => done(null))
    })
    if (socket) return socket
    await sleep(100)
  }
  throw new Error(`nothing listens on port ${port}`)
}

// Why only the child we spawned is signalled: other Redis or PostgreSQL processes are not ours to stop.
const stop = (child, signal) => new Promise((done) => {
  if (child.exitCode !== null) return done()
  child.once('exit', done)
  child.kill(signal)
})

// ---- Redis -------------------------------------------------------------------------------------------------------

// Why an incremental parser: one reply may arrive in many TCP packets (the 1 MB value does).
function parseResp(buf, at) {
  const end = buf.indexOf('\r\n', at)
  if (end < 0) return null
  const type = String.fromCharCode(buf[at])
  const head = buf.toString('utf8', at + 1, end)
  let next = end + 2
  if (type === '+') return [head, next]
  if (type === '-') return [{ redisError: head }, next]
  if (type === ':') return [Number(head), next]
  const n = Number(head)
  if (n < 0) return [null, next]
  if (type === '$') return buf.length < next + n + 2 ? null : [buf.toString('utf8', next, next + n), next + n + 2]
  const items = []
  for (let i = 0; i < n; i++) {
    const item = parseResp(buf, next)
    if (!item) return null
    items.push(item[0])
    next = item[1]
  }
  return [items, next]
}

async function redisClient(port) {
  const socket = await connect(port)
  let buf = Buffer.alloc(0)
  let waiting = null
  socket.on('data', (data) => {
    buf = Buffer.concat([buf, data])
    const reply = waiting && parseResp(buf, 0)
    if (!reply) return
    buf = buf.subarray(reply[1])
    const done = waiting
    waiting = null
    done(reply[0])
  })
  const send = (...args) => new Promise((done) => {
    waiting = done
    socket.write(`*${args.length}\r\n` + args.map((a) => `$${Buffer.byteLength(String(a))}\r\n${a}\r\n`).join(''))
  })
  return { send, close: () => socket.destroy() }
}

// Why this error shape: redis-py (which our client copies) drops the "ERR " code, keeps "WRONGTYPE ..." whole and
// gives OOM its own class.
class RedisError extends Error {
  constructor(text) {
    const [code, ...rest] = text.split(' ')
    super(['ERR', 'OOM', 'NOPERM', 'NOSCRIPT', 'EXECABORT'].includes(code) ? rest.join(' ') : text)
    this.kind = { OOM: 'OutOfMemoryError', NOSCRIPT: 'NoScriptError' }[code] || 'ResponseError'
  }
}

// Why these converters: they are redis-py's reply callbacks with decode_responses=True, so both sides speak Python.
const float = (v) => (v === null ? null : { float: v === 'inf' || v === '-inf' ? v : String(Number(v)) })
const bool = (v) => Boolean(v)
const okTrue = (v) => (v === 'OK' ? true : v)
const pairsToDict = (v) => Object.fromEntries(Array.from({ length: v.length / 2 }, (_, i) => [v[2 * i], v[2 * i + 1]]))
const scored = (v) => Array.from({ length: v.length / 2 }, (_, i) => [v[2 * i], float(v[2 * i + 1])])
const flags = (kw, names) => names.filter((n) => kw[n]).map((n) => n.toUpperCase())
const valued = (kw, names) => names.filter((n) => kw[n] !== undefined).flatMap((n) => [n.toUpperCase(), kw[n]])

const sorted = (v) => [...v].sort()
const floats = (v) => (Array.isArray(v) ? v.map(float) : float(v))
const points = (v) => v.map((p) => p && p.map(float))
// Why: redis-py's method options that become command words
const scoreArgs = (name, k, a, b, kw) => [name, k, a, b, ...flags(kw, ['withscores']), ...(kw.start === undefined ? [] : ['LIMIT', kw.start, kw.num])]
const scanArgs = (kw) => valued(kw, ['match', 'count'])
const geoFlags = (kw) => flags(kw, ['withcoord', 'withdist', 'withhash'])
// Why redis-py's shape of a search reply: [name, distance, hash, (lon, lat)], only the parts asked for, or names alone
const found = (kw) => (r) => (!(kw.withdist || kw.withcoord || kw.withhash) ? r : r.map((row) => {
  let at = 1
  return [row[0], ...(kw.withdist ? [float(row[at++])] : []), ...(kw.withhash ? [row[at++]] : []), ...(kw.withcoord ? [row[at].map(float)] : [])]
}))
const zstore = (name) => ([dest, keys], kw) => {
  const names = Array.isArray(keys) ? keys : Object.keys(keys)
  return [[name, dest, names.length, ...names, ...(Array.isArray(keys) ? [] : ['WEIGHTS', ...Object.values(keys)]), ...valued(kw, ['aggregate'])]]
}
const onKeys = (name, shape) => ([a, ...rest]) => [[name, ...(Array.isArray(a) ? a : [a]), ...rest.flat()], shape]

// Why one entry per redis-py method a case uses: [the command redis-py sends, how it turns the reply into Python].
const COMMANDS = {
  set: ([k, v], kw) => [['SET', k, v, ...valued(kw, ['ex', 'px', 'exat', 'pxat']), ...flags(kw, ['nx', 'xx', 'keepttl', 'get'])],
    kw.get ? (r) => r : (r) => (r === 'OK' ? true : null)],
  setnx: (a) => [['SETNX', ...a], bool],
  mget: (a) => [['MGET', ...a.flat()]],
  delete: (a) => [['DEL', ...a]],
  incr: ([k, n = 1]) => [['INCRBY', k, n]],
  decr: ([k, n = 1]) => [['DECRBY', k, n]],
  expire: ([k, t], kw) => [['EXPIRE', k, t, ...flags(kw, ['nx', 'xx', 'gt', 'lt'])], bool],
  hset: ([k, f, v], kw) => [['HSET', k, ...(f === undefined ? [] : [f, v]), ...Object.entries(kw.mapping || {}).flat()]],
  hgetall: (a) => [['HGETALL', ...a], pairsToDict],
  hincrby: ([k, f, n = 1]) => [['HINCRBY', k, f, n]],
  hsetnx: (a) => [['HSETNX', ...a], bool],
  zadd: ([k, mapping], kw) => {
    const argv = ['ZADD', k, ...flags(kw, ['nx', 'xx', 'gt', 'lt', 'ch', 'incr']), ...Object.entries(mapping).flatMap(([m, s]) => [s, m])]
    return [argv, kw.incr ? float : (r) => r]
  },
  zincrby: (a) => [['ZINCRBY', ...a], float],
  zrange: ([k, a, b], kw) => [['ZRANGE', k, a, b, ...(kw.byscore ? ['BYSCORE'] : []), ...(kw.desc ? ['REV'] : []), ...(kw.offset === undefined ? [] : ['LIMIT', kw.offset, kw.num]), ...flags(kw, ['withscores'])], kw.withscores ? scored : (r) => r],
  zrevrange: ([k, a, b], kw) => [['ZREVRANGE', k, a, b, ...flags(kw, ['withscores'])], kw.withscores ? scored : (r) => r],
  zrangebyscore: ([k, a, b], kw) => [scoreArgs('ZRANGEBYSCORE', k, a, b, kw), kw.withscores ? scored : (r) => r],
  zrevrangebyscore: ([k, a, b], kw) => [scoreArgs('ZREVRANGEBYSCORE', k, a, b, kw), kw.withscores ? scored : (r) => r],
  zpopmin: (a) => [['ZPOPMIN', ...a], scored],
  zpopmax: (a) => [['ZPOPMAX', ...a], scored],
  zmscore: ([k, m]) => [['ZMSCORE', k, ...m], floats],
  zunionstore: zstore('ZUNIONSTORE'),
  zinterstore: zstore('ZINTERSTORE'),
  zscore: (a) => [['ZSCORE', ...a], float],
  ltrim: (a) => [['LTRIM', ...a], okTrue],
  lpop: ([k], kw) => [['LPOP', k, ...(kw.count === undefined ? [] : [kw.count])]],
  rpop: ([k], kw) => [['RPOP', k, ...(kw.count === undefined ? [] : [kw.count])]],
  lset: (a) => [['LSET', ...a], okTrue],
  sismember: (a) => [['SISMEMBER', ...a], bool],
  smembers: (a) => [['SMEMBERS', ...a], (r) => [...r].sort()],
  persist: (a) => [['PERSIST', ...a], bool],
  expireat: (a) => [['EXPIREAT', ...a], bool],
  hexists: (a) => [['HEXISTS', ...a], bool],
  incrbyfloat: (a) => [['INCRBYFLOAT', ...a], float],
  getdel: (a) => [['GETDEL', ...a]],
  rename: (a) => [['RENAME', ...a], okTrue],
  setex: ([k, t, v]) => [['SETEX', k, t, v], okTrue],
  mset: ([mapping]) => [['MSET', ...Object.entries(mapping).flat()], okTrue],
  eval: ([script, n, ...rest]) => [['EVAL', script, n, ...rest]],
  publish: (a) => [['PUBLISH', ...a]],
  keys: ([pattern = '*']) => [['KEYS', pattern], sorted],
  psetex: (a) => [['PSETEX', ...a], okTrue],
  getex: ([k], kw) => [['GETEX', k, ...valued(kw, ['ex', 'px']), ...flags(kw, ['persist'])]],
  msetnx: ([mapping]) => [['MSETNX', ...Object.entries(mapping).flat()], bool],
  hincrbyfloat: (a) => [['HINCRBYFLOAT', ...a], float],
  hmget: onKeys('HMGET'),
  hmset: ([k, mapping]) => [['HMSET', k, ...Object.entries(mapping).flat()], okTrue],
  pexpire: ([k, t], kw) => [['PEXPIRE', k, t, ...flags(kw, ['nx', 'xx', 'gt', 'lt'])], bool],
  pexpireat: (a) => [['PEXPIREAT', ...a], bool],
  renamenx: (a) => [['RENAMENX', ...a], bool],
  smove: (a) => [['SMOVE', ...a], bool],
  smismember: onKeys('SMISMEMBER'),
  sinter: onKeys('SINTER', sorted),
  sunion: onKeys('SUNION', sorted),
  sdiff: onKeys('SDIFF', sorted),
  sinterstore: onKeys('SINTERSTORE'),
  sunionstore: onKeys('SUNIONSTORE'),
  sdiffstore: onKeys('SDIFFSTORE'),
  pfmerge: (a) => [['PFMERGE', ...a], okTrue],
  bitop: ([op, dest, ...keys]) => [['BITOP', op, dest, ...keys]],
  scan: ([cursor = 0], kw) => [['SCAN', cursor, ...scanArgs(kw)], (r) => [Number(r[0]), sorted(r[1])]],
  hscan: ([k, cursor = 0], kw) => [['HSCAN', k, cursor, ...scanArgs(kw)], (r) => [Number(r[0]), pairsToDict(r[1])]],
  sscan: ([k, cursor = 0], kw) => [['SSCAN', k, cursor, ...scanArgs(kw)], (r) => [Number(r[0]), sorted(r[1])]],
  zscan: ([k, cursor = 0], kw) => [['ZSCAN', k, cursor, ...scanArgs(kw)], (r) => [Number(r[0]), scored(r[1])]],
  lmove: (a) => [['LMOVE', ...a]],
  geopos: (a) => [['GEOPOS', ...a], points],
  geodist: ([k, a, b, unit]) => [['GEODIST', k, a, b, ...(unit ? [unit] : [])], float],
  geosearch: ([k], kw) => [['GEOSEARCH', k,
    ...(kw.member === undefined ? ['FROMLONLAT', kw.longitude, kw.latitude] : ['FROMMEMBER', kw.member]),
    ...(kw.radius === undefined ? ['BYBOX', kw.width, kw.height, kw.unit || 'm'] : ['BYRADIUS', kw.radius, kw.unit || 'm']),
    ...(kw.sort ? [kw.sort] : []), ...(kw.count === undefined ? [] : ['COUNT', kw.count]), ...geoFlags(kw)], found(kw)],
  script_load: (a) => [['SCRIPT', 'LOAD', ...a]],
  script_exists: (a) => [['SCRIPT', 'EXISTS', ...a], (r) => r.map(Boolean)],
  xadd: ([k, fields]) => [['XADD', k, '1-1', ...Object.entries(fields).flat()]],
  geoadd: ([k, values], kw) => [['GEOADD', k, ...flags(kw, ['nx', 'xx', 'ch']), ...values]],
  pfadd: (a) => [['PFADD', ...a]],
  setbit: (a) => [['SETBIT', ...a]],
}

// Why a fallback: most commands are the method name in capitals with the reply unchanged.
const commandOf = (method, args, kw) => {
  const [argv, shape = (r) => r] = COMMANDS[method] ? COMMANDS[method](args, kw) : [[method.toUpperCase(), ...args]]
  return { argv, shape: (reply) => (reply === null ? null : shape(reply)) }
}

async function call(client, argv) {
  const reply = await client.send(...argv)
  if (reply && reply.redisError) throw new RedisError(reply.redisError)
  return reply
}

// Why like redis-py: it names the failing command of a pipeline, and keeps the class of the error
function annotated(reply, number, argv) {
  const err = new RedisError(reply.redisError)
  err.message = `Command # ${number + 1} (${argv.join(' ')}) of pipeline caused error: ${err.message}`
  return err
}

// Why redis-py's pipeline.execute(): MULTI ... EXEC unless transaction=False, a nil EXEC is WatchError, and the
// first failed command is raised
async function runPipeline(pipe) {
  const { client, queue, watching } = pipe
  const transaction = pipe.transaction || pipe.explicit
  Object.assign(pipe, { queue: [], watching: false, explicit: false })
  if (!queue.length && !watching) return []
  let replies = []
  if (transaction) {
    await call(client, ['MULTI'])
    for (const [i, c] of queue.entries()) {
      const reply = await client.send(...c.argv)
      if (reply && reply.redisError) {
        await client.send('DISCARD')
        throw annotated(reply, i, c.argv)
      }
    }
    replies = await call(client, ['EXEC'])
    if (replies === null) throw Object.assign(new RedisError('ERR Watched variable changed.'), { kind: 'WatchError' })
  } else {
    for (const c of queue) replies.push(await client.send(...c.argv))
  }
  return replies.map((reply, i) => {
    if (reply && reply.redisError) throw annotated(reply, i, queue[i].argv)
    return queue[i].shape(reply)
  })
}

// Why after watch() and before multi() a command runs at once: redis-py's rule, so the reader can read what it watches
async function pipeStep(pipe, name, args, kw) {
  if (name === 'execute') return runPipeline(pipe)
  if (name === 'watch') {
    await call(pipe.client, ['WATCH', ...args])
    pipe.watching = true
    return true
  }
  if (name === 'multi') {
    pipe.explicit = true
    return null
  }
  const c = commandOf(name, args, kw)
  if (pipe.watching && !pipe.explicit) return c.shape(await call(pipe.client, c.argv))
  pipe.queue.push(c)
  return 'queued'
}

async function redisStep(client, step, pipeFor) {
  const [name, ...args] = step.call
  const kw = step.kw || {}
  // Why a connection of its own per pipeline: WATCH and MULTI belong to the connection
  if (step.p) return pipeStep(await pipeFor(step.p, step.transaction), name, args, kw)
  if (name === 'pipeline') {
    return runPipeline({ client, transaction: true, watching: false, explicit: false, queue: args[0].map(([method, ...a]) => commandOf(method, a, {})) })
  }
  if (name === 'scan_iter') {
    const c = commandOf('scan', [0], { ...kw, count: kw.count || 1000 })
    return c.shape(await call(client, c.argv))[1]
  }
  const c = commandOf(name, args, kw)
  return c.shape(await call(client, c.argv))
}

// Why {"repeat": [text, n]}: a big value is written in a case without writing a megabyte.
const expand = (v) => (v && typeof v === 'object' && v.repeat ? v.repeat[0].repeat(v.repeat[1]) : v)

async function redisCase(client, c, port) {
  const ok = async (...argv) => {
    const reply = await client.send(...argv)
    if (reply && reply.redisError) throw new Error(`${argv.join(' ')}: ${reply.redisError}`)
    return reply
  }
  await ok('FLUSHALL')
  await ok('CONFIG', 'SET', 'maxmemory', '0')
  await ok('CONFIG', 'SET', 'maxmemory-policy', c.policy || 'volatile-lru')
  // Why on top of what the empty server uses: the case's limit then means "room for data", as in our simulator.
  if (c.maxmemory) {
    const used = Number(/used_memory:(\d+)/.exec(await ok('INFO', 'memory'))[1])
    await ok('CONFIG', 'SET', 'maxmemory', String(used + c.maxmemory))
  }
  const results = []
  const pipes = {}
  const pipeFor = async (name, transaction = true) => (pipes[name] ||= { client: await redisClient(port), transaction, watching: false, explicit: false, queue: [] })
  for (const step of c.steps) {
    if (step.wait) {
      await sleep(step.wait)
      continue
    }
    try {
      results.push(shorten(await redisStep(client, { ...step, call: step.call.map(expand) }, pipeFor)))
    } catch (err) {
      if (!(err instanceof RedisError)) throw err
      results.push({ error: err.kind, message: err.message })
    }
  }
  for (const pipe of Object.values(pipes)) pipe.client.close()
  return results
}

async function recordRedis(dir) {
  const port = await freePort()
  const child = spawn('redis-server', ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no', '--dir', dir], { stdio: 'ignore' })
  try {
    const client = await redisClient(port)
    // Why these two: real eviction samples keys and counts LFU hits at random; with many samples and a factor of 0
    // the recording is the same every run.
    await client.send('CONFIG', 'SET', 'maxmemory-samples', '64')
    await client.send('CONFIG', 'SET', 'lfu-log-factor', '0')
    const version = `Redis ${/redis_version:(\S+)/.exec(await client.send('INFO', 'server'))[1]}`
    await writeAll('redis', version, (c) => redisCase(client, c, port))
    client.close()
  } finally {
    await stop(child, 'SIGTERM')
  }
}

// ---- PostgreSQL --------------------------------------------------------------------------------------------------

// Why a message builder: every frontend message is a type byte, a length and a body.
function message(type, ...parts) {
  const body = Buffer.concat(parts)
  const head = Buffer.alloc(5)
  head.write(type)
  head.writeInt32BE(body.length + 4, 1)
  return Buffer.concat([head, body])
}
const cstr = (s) => Buffer.from(`${s}\0`)
const int16 = (n) => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b }
const int32 = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b }

// Why psycopg 3's choice of parameter types: it decides what `%s` means to the server (an int is typed, a str is not).
function param(value) {
  if (value === null) return [0, null]
  if (typeof value === 'boolean') return [16, value ? 't' : 'f']
  if (Array.isArray(value)) {
    const items = value.map((v) => (v === null ? 'NULL' : typeof v === 'string' ? `"${v.replace(/["\\]/g, '\\$&')}"` : String(v)))
    return [value.every(Number.isInteger) && value.length ? 1016 : 0, `{${items.join(',')}}`]
  }
  if (Number.isInteger(value)) return [Math.abs(value) < 2 ** 15 ? 21 : Math.abs(value) < 2 ** 31 ? 23 : 20, String(value)]
  if (typeof value === 'number') return [701, String(value)]
  return [0, value]
}

// Why the extended protocol: it is what psycopg 3 uses, and it gives column types and the SQLSTATE of an error.
async function pgSession(port) {
  const socket = await connect(port)
  let buf = Buffer.alloc(0)
  let pending = null
  const fresh = (done) => ({ done, columns: null, rows: [], rowcount: -1, error: null })
  socket.on('data', (data) => {
    buf = Buffer.concat([buf, data])
    while (buf.length >= 5 && buf.length >= 1 + buf.readInt32BE(1)) {
      const type = String.fromCharCode(buf[0])
      const body = buf.subarray(5, 1 + buf.readInt32BE(1))
      buf = buf.subarray(1 + buf.readInt32BE(1))
      if (type === 'T') {
        let at = 2
        pending.columns = Array.from({ length: body.readInt16BE(0) }, () => {
          const end = body.indexOf(0, at)
          const column = { name: body.toString('utf8', at, end), oid: body.readInt32BE(end + 7) }
          at = end + 19
          return column
        })
      } else if (type === 'D') {
        let at = 2
        pending.rows.push(Array.from({ length: body.readInt16BE(0) }, () => {
          const n = body.readInt32BE(at)
          at += 4
          if (n < 0) return null
          at += n
          return body.toString('utf8', at - n, at)
        }))
      } else if (type === 'C') {
        const words = body.toString('utf8', 0, body.length - 1).split(' ')
        pending.rowcount = /^\d+$/.test(words.at(-1)) ? Number(words.at(-1)) : -1
      } else if (type === 'E') {
        const fields = body.toString('utf8').split('\0')
        pending.error = fields.find((f) => f[0] === 'C').slice(1)
      } else if (type === 'Z') {
        const got = pending
        pending = null
        if (got) got.done(got)
      }
    }
  })
  const request = (bytes) => new Promise((done) => {
    pending = fresh(done)
    socket.write(bytes)
  })
  const startup = Buffer.concat([int32(196608), cstr('user'), cstr('postgres'), cstr('database'), cstr('postgres'), Buffer.from([0])])
  await request(Buffer.concat([int32(startup.length + 4), startup]))
  return {
    // Why a simple Query for scripts: a schema holds several statements and no parameters.
    script: async (sql) => {
      const got = await request(message('Q', cstr(sql)))
      if (got.error) throw new Error(`setup failed with ${got.error}: ${sql}`)
    },
    execute: (sql, params) => {
      // Why rewritten here: psycopg turns its %s placeholders into the server's $1, $2 the same way.
      let n = 0
      const text = params === undefined ? sql : sql.replace(/%%|%s/g, (m) => (m === '%%' ? '%' : `$${++n}`))
      const typed = (params || []).map(param)
      return request(Buffer.concat([
        message('P', cstr(''), cstr(text), int16(typed.length), ...typed.map(([oid]) => int32(oid))),
        message('B', cstr(''), cstr(''), int16(0), int16(typed.length),
          ...typed.map(([, v]) => (v === null ? int32(-1) : Buffer.concat([int32(Buffer.byteLength(v)), Buffer.from(v)]))), int16(0)),
        message('D', Buffer.from('P'), cstr('')),
        message('E', cstr(''), int32(0)),
        message('S'),
      ]))
    },
    close: () => socket.destroy(),
  }
}

// Why by type OID: these are the Python types psycopg would hand the reader, in the tagged form both sides use.
function pgValue(text, oid) {
  if (text === null) return null
  if (oid === 16) return text === 't'
  if ([20, 21, 23, 26].includes(oid)) return /^-?\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : { bigint: text }
  if (oid === 700 || oid === 701) return { float: { Infinity: 'inf', '-Infinity': '-inf', NaN: 'nan' }[text] || String(Number(text)) }
  if (oid === 1700) return { decimal: text }
  // Why fractions are tagged: the same tag ours gets, so 2.5 inside JSON is not reported as a difference
  if (oid === 114 || oid === 3802) return JSON.parse(text, (_, v) => (typeof v === 'number' && !Number.isInteger(v) ? { float: String(v) } : v))
  // Why UTC: the server runs in UTC, so "+00" is the only offset it prints.
  if (oid === 1184) return { datetime: text.replace(' ', 'T').replace(/\+00$/, '+00:00') }
  if (oid === 1114) return { datetime: text.replace(' ', 'T') }
  if (oid === 1082) return { date: text }
  if (oid === 2950) return { uuid: text }
  if (oid === 17) return { bytes: text.slice(2) }
  if (oid === 1186) return { interval: text }
  const element = { 1000: 16, 1005: 21, 1007: 23, 1016: 20, 1009: 25, 1015: 1043 }[oid]
  if (element) return text === '{}' ? [] : text.slice(1, -1).split(',').map((v) => (v === 'NULL' ? null : pgValue(v.replace(/^"|"$/g, ''), element)))
  return text
}

const pgReply = (got) => (got.error ? { error: got.error } : shorten({
  columns: got.columns && got.columns.map((c) => c.name),
  rows: got.columns && got.rows.map((row) => row.map((v, i) => pgValue(v, got.columns[i].oid))),
  // Why -1 for rows-less statements: psycopg's rowcount, which our cursor copies.
  rowcount: got.rowcount,
}))

// Why 400 ms: longer than deadlock_timeout and any statement here, so "no answer yet" means "waiting for a lock".
const WAITS_AFTER_MS = 400

async function pgCase(port, admin, c) {
  await admin.script('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
  if (c.schema) await admin.script(c.schema)
  for (const sql of c.setup || []) await admin.script(sql)
  const sessions = { a: await pgSession(port), b: await pgSession(port) }
  const depth = { a: 0, b: 0 }
  const results = []
  const waiting = {}   // session -> { promise, index, got }
  // Why after every step: the step just made may be the one that freed a waiting session.
  const settle = async (by) => {
    for (const [name, w] of Object.entries(waiting)) {
      await Promise.race([w.promise, sleep(WAITS_AFTER_MS)])
      if (!w.got) continue
      results[w.index] = { waited: true, freed_by: by, then: pgReply(w.got) }
      delete waiting[name]
    }
  }
  // Why these statements for a block: they are what psycopg's `with db.transaction():` sends.
  const block = (name, action) => {
    if (action === 'begin') return depth[name]++ ? `SAVEPOINT s${depth[name]}` : 'BEGIN'
    const level = depth[name]--
    if (level === 1) return action.toUpperCase()
    return action === 'commit' ? `RELEASE s${level}` : `ROLLBACK TO s${level}; RELEASE s${level}`
  }
  for (const step of c.steps) {
    if (step.wait) {
      await sleep(step.wait)
      continue
    }
    const name = step.s || 'a'
    if (waiting[name]) throw new Error(`${c.name}: session ${name} is still waiting`)
    const index = results.length
    let promise
    if (step.tx) {
      const statements = block(name, step.tx).split('; ')
      promise = statements.reduce((p, s) => p.then((prev) => sessions[name].execute(s).then((got) => (prev && prev.error ? prev : got))), Promise.resolve(null))
      // Why no rows: entering or leaving a block returns nothing to the reader
      promise = promise.then((got) => ({ ...got, columns: null, rowcount: -1 }))
    } else {
      promise = sessions[name].execute(step.sql, step.params)
    }
    const w = { promise, index }
    promise.then((got) => { w.got = got })
    await Promise.race([promise, sleep(WAITS_AFTER_MS)])
    results.push(w.got ? (step.tx && !w.got.error ? 'ok' : pgReply(w.got)) : null)
    if (!w.got) waiting[name] = w
    await settle(index)
  }
  for (const [, w] of Object.entries(waiting)) results[w.index] = { waited: true, freed_by: null }
  for (const s of Object.values(sessions)) s.close()
  // Why a pause: the server must drop the closed sessions' locks before the next case drops the schema.
  await sleep(50)
  return results
}

async function recordPostgres(dir) {
  // Why the postgres user: the server refuses to run as root.
  const user = process.getuid() === 0
    ? { uid: Number(execFileSync('id', ['-u', 'postgres'])), gid: Number(execFileSync('id', ['-g', 'postgres'])) }
    : {}
  if (user.uid) fs.chownSync(dir, user.uid, user.gid)
  const data = path.join(dir, 'data')
  execFileSync(path.join(PG_BIN, 'initdb'), ['-D', data, '-U', 'postgres', '--auth=trust', '-E', 'UTF8', '--locale=C.UTF-8'], { ...user, cwd: dir, stdio: 'ignore' })
  const port = await freePort()
  const settings = { listen_addresses: '127.0.0.1', unix_socket_directories: dir, timezone: 'UTC', deadlock_timeout: '100ms', fsync: 'off' }
  const child = spawn(path.join(PG_BIN, 'postgres'), ['-D', data, '-p', String(port), ...Object.entries(settings).flatMap(([k, v]) => ['-c', `${k}=${v}`])], { ...user, cwd: dir, stdio: 'ignore' })
  try {
    // Why retried: the port opens a little before the server accepts logins.
    let admin
    for (let i = 0; i < 50 && !admin; i++) {
      const s = await pgSession(port)
      try {
        await s.script('SELECT 1')
        admin = s
      } catch { s.close(); await sleep(100) }
    }
    const version = `PostgreSQL ${String(execFileSync(path.join(PG_BIN, 'postgres'), ['--version'])).match(/\d+\.\d+/)[0]}`
    await writeAll('postgres', version, (c) => pgCase(port, admin, c))
    admin.close()
  } finally {
    // Why SIGINT: PostgreSQL's "fast" shutdown, which does not wait for clients
    await stop(child, 'SIGINT')
  }
}

// ---- files -------------------------------------------------------------------------------------------------------

// Why one recording file per case file, with one line per case: a re-record then shows which case changed.
async function writeAll(product, version, run) {
  for (const file of caseFiles(product)) {
    const lines = []
    for (const c of JSON.parse(fs.readFileSync(file, 'utf8'))) lines.push(`    ${JSON.stringify(c.name)}: ${JSON.stringify(await run(c))}`)
    fs.writeFileSync(recordedPath(file), `{\n  "version": ${JSON.stringify(version)},\n  "cases": {\n${lines.join(',\n')}\n  }\n}\n`)
    console.log(`${version}: ${lines.length} cases from ${path.basename(file)}`)
  }
}

async function main() {
  const wanted = process.argv[2] ? [process.argv[2]] : PRODUCTS
  for (const product of wanted) {
    // Why a fresh temp folder, removed after: nothing of one recording reaches the next.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `twin-${product}-`))
    try {
      await (product === 'redis' ? recordRedis(dir) : recordPostgres(dir))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
