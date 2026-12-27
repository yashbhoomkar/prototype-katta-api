// tests: facts the clouds' own documentation states, for the services that exist only in a cloud (42-COMPONENT-ALGORITHMS.md
// C, level 3). Every twins/documents/<cloud>.yaml is read, so another cloud only adds a file. Each fact carries its link, the
// page's own sentence and the day it was read, and one check that runs our part. No cloud account and no network is used.
const { test, before } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const YAML = require('yaml')
const K = require('./judge2LldKit')
const { PARTS_PROGRAM } = require('./twins/frontKit')

const DIR = path.join(__dirname, 'twins/documents')
// Why the two services files are read raw: a documented number is compared with what each judge's engine is given for that service
const yaml = (file) => YAML.parse(fs.readFileSync(path.join(__dirname, '..', 'judge2', file), 'utf8'))
const HLD = yaml('hld/services.yaml').services
const HLD_KINDS = yaml('hld/capacity.yaml').kinds
const LLD = yaml('lld/services.yaml').services
const LLD_KINDS = yaml('lld/capacity.yaml').kinds

before(async () => { await K.getPythonRuntime() })

// One part of a fact: its canvas kind, component id and file text, built the way the loader builds it
function partOf({ kind, name, component, file, ...more }) {
  const text = file || ''
  const made = kind === 'sql-database' || kind === 'data-warehouse' ? K.sqlPart(name, text)
    : kind === 'wide-column-database' ? K.cqlPart(name, text)
      : kind === 'server' ? { name, kind, file: `${name}.py`, ...(text && { source: text }) }
        : K.yamlPart(kind, name, text)
  return { ...made, kind, ...(component && { component }), ...more }
}

// Why one road for code and load errors: both are what a reader of this design would see
async function runFact({ parts = [], files = {}, code, calls }) {
  return K.runWorld({
    code: code || 'def handle():\n    return None\n',
    parts: parts.map(partOf),
    extraFiles: files,
    ...(calls && { calls }),
  })
}

// Why the kind as the fallback: a service with no entry of its own is judged with its kind's number
function hldLimit(service, { kind, limit }) {
  const own = (HLD[service]?.limits || []).find((l) => l.name === limit)
  return own || (kind && HLD_KINDS[kind].limits.find((l) => l.name === limit))
}

// Why both layouts: capacity.yaml groups a kind's numbers (throughput, limits...), services.yaml lists them flat
function lldNumber(service, { kind, number }) {
  const own = LLD[service]?.numbers?.[number]
  if (own || !kind) return own
  return Object.values(LLD_KINDS[kind]).map((g) => g && typeof g === 'object' && g[number]).find(Boolean)
}

const CHECKS = {
  async run(fact, check) {
    const { result } = await runFact(check)
    assert.ok(result.ok, JSON.stringify(result.violations))
    // Why the last request: earlier ones set the scene (a publish, time passing), and deliveries have traces of their own
    const trace = result.traces.filter((t) => !String(t.request_id).startsWith('d')).pop()
    assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
    assert.deepStrictEqual(trace.response, check.expect)
  },
  // Why apart from run: what only the world or a test does to a part (taking a schedule's fire) has no reader code
  async steps(fact, check) {
    const got = await K.front(`${PARTS_PROGRAM}\njson.loads(json.dumps(run(json.loads(${JSON.stringify(JSON.stringify(check))}))))`)
    assert.deepStrictEqual(got, check.expect)
  },
  // Why the message is matched: a design refused for another reason would prove nothing
  async refused(fact, check) {
    const { result } = await runFact(check)
    assert.ok(!result.ok, 'the design was accepted')
    assert.match(result.violations.map((v) => v.message).join('\n'), new RegExp(check.refused))
  },
  async hld(fact, check) {
    const found = hldLimit(fact.service, check.hld)
    assert.ok(found, `no HLD limit ${check.hld.limit}`)
    if (check.hld.unlimited) assert.strictEqual(found.unlimited, true)
    else assert.strictEqual(found.value, check.hld.value)
  },
  async lld(fact, check) {
    const found = lldNumber(fact.service, check.lld)
    assert.ok(found, `no LLD number ${check.lld.number}`)
    if (check.lld.unlimited) assert.strictEqual(found.unlimited, true)
    else assert.strictEqual(found.value, check.lld.value)
  },
}
// Why told apart by key: a fact names exactly one way it is checked
const kindOf = (check) => ['refused', 'hld', 'lld', 'steps'].find((k) => k in check) || 'run'

for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.yaml')).sort()) {
  const facts = YAML.parse(fs.readFileSync(path.join(DIR, file), 'utf8')).facts

  // Why checked: a fact with no page behind it is a guess, and one with no check proves nothing unless it says why
  test(`${file}: every fact has its link, sentence, date and a check or the reason for none`, () => {
    const names = new Set()
    for (const f of facts) {
      const id = `${f.service}: ${f.name}`
      assert.ok(f.service && f.name && f.link?.startsWith('https://') && f.sentence && f.read, id)
      assert.ok(f.check === 'none' ? f.why : typeof f.check === 'object', id)
      assert.ok(!names.has(id), `${id} is listed twice`)
      names.add(id)
    }
  })

  for (const service of [...new Set(facts.map((f) => f.service))]) {
    test(`${file}: ${service} answers as documented`, async () => {
      for (const f of facts.filter((x) => x.service === service && x.check !== 'none')) {
        try {
          await CHECKS[kindOf(f.check)](f, f.check)
        } catch (err) {
          throw new Error(`${f.name} (${f.link}): ${err.message}`)
        }
      }
    })
  }
}
