'use strict'
// Why this file exists: the statements and tests of the 128 new problems are written in the context repo as Markdown
// (26-PROBLEM-BANK.md, 27-BIG-TECH-PROBLEMS.md, problem-tests/NNN-*.md). This reads them once, so nothing is copied by hand.
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')

// Why these two: every problem from 25 to 140 has its statement in one of them
const BANKS = ['26-PROBLEM-BANK.md', '27-BIG-TECH-PROBLEMS.md']
const number = (s) => Number(String(s).replace(/,/g, ''))

// The section of `text` from the heading that matches `start` to the next heading of its level or higher
function section(text, start) {
  const at = text.search(start)
  if (at < 0) return null
  const rest = text.slice(at)
  const level = /^#+/.exec(rest)[0].length
  // Why from the second line: the heading itself must not end its section
  const body = rest.indexOf('\n') + 1
  const end = rest.slice(body).search(new RegExp(`^#{1,${level}} `, 'm'))
  return end < 0 ? rest : rest.slice(0, body + end)
}

// "| `POST /cards` | cents 500-50000 | 201 card_code, cents | 400 `invalid_amount`<br>... | 0.10 |" -> one endpoint
function readEndpoint(line) {
  const [, name, body, success, errors, share] = line.split(/(?<!\\)\|/).map((s) => s.trim())
  const [method, urlPath] = name.replace(/`/g, '').split(' ')
  return {
    key: `${method} ${urlPath}`, method, path: urlPath, body, success, status: Number(/\d{3}/.exec(success)[0]),
    errors: [...errors.matchAll(/(\d{3}) `([a-z0-9_]+)`/g)].map((m) => ({ status: Number(m[1]), code: m[2] })),
    share: Number(share),
  }
}

function readStatement(text, no) {
  const s = section(text, new RegExp(`^### ${no}\\. `, 'm'))
  if (!s) return null
  const [, title, slug] = /^### \d+\. (.+) \(`([a-z0-9-]+)`\)/.exec(s)
  const bullet = (name) => (new RegExp(`^- \\*\\*${name}:\\*\\* (.+)$`, 'm').exec(s) || [])[1] || ''
  return {
    no, title, slug,
    difficulty: /\*\*Level:\*\* (\w+)/.exec(s)[1],
    teaches: (/\*\*Teaches:\*\* (.+)$/m.exec(s) || [])[1],
    endpoints: s.split('\n').filter((l) => /^\| `(GET|POST|PUT|PATCH|DELETE) /.test(l)).map(readEndpoint),
    rules: bullet('Rules'), numbers: bullet('Numbers'),
  }
}

// "key-value store with 12 partitions, cache of 2 nodes, CDN of 2, 8 servers in each of 3 zones: accepted"
const STORES = { SQL: 'sql', 'key-value store': 'kv', 'document store': 'docs', 'wide-column store': 'wide' }
function readDesign(line) {
  const n = (re) => { const m = re.exec(line); return m ? number(m[1]) : 0 }
  const store = Object.keys(STORES).find((k) => line.startsWith(`- ${k} `))
  if (!store) return null
  return {
    store: STORES[store], text: line.slice(2).replace(/: accepted.*$/, ''),
    shards: n(/with ([\d,]+) partition/), replicas: n(/and ([\d,]+) read cop/), cache: n(/cache of ([\d,]+) node/),
    cdn: n(/CDN of ([\d,]+)/), workers: n(/and ([\d,]+) workers? in each zone/), stream: /event stream/.test(line),
    servers: n(/([\d,]+) servers? in each/), zones: n(/in each of (\d+) zones/),
  }
}

// "db read x misses of 100 bytes" -> an hld.yaml cost row. Why "misses": it follows the hidden hit ratio.
function readWork(text) {
  return text.split(' + ').map((part) => {
    const m = /^(\w+) (\w+)(?: x (misses|[\d.,]+))?(?: of ([\d,]+) bytes)?( \(after the answer\))?$/.exec(part.trim())
    if (!m) throw new Error(`unknown work "${part}"`)
    const [, role, op, times, bytes, later] = m
    return {
      role, op, count: times === 'misses' ? { factor: 'cache_hit_ratio', complement: true } : times ? number(times) : 1,
      ...(bytes ? { bytes: number(bytes) } : {}), ...(later ? { later: true } : {}),
    }
  })
}

function readTests(text) {
  // Why [] without a block: a file says "None." when a problem has no tests of that sort
  const block = (heading) => {
    const s = section(text, new RegExp(`^## ${heading}`, 'm'))
    if (!s) throw new Error(`no section "${heading}"`)
    const m = /```yaml\n([\s\S]*?)```/.exec(s)
    return m ? YAML.parse(m[1]) : []
  }
  const flaws = [...text.matchAll(/^\| `(hld|lld)\/designs\/wrong\/([a-z0-9-]+)` \| (.+?) \| (.+?) \|$/gm)]
    .map((m) => ({ judge: m[1], name: m[2], flaw: m[3], tests: m[4].split(', ') }))
  const run = section(text, /^## Designs that were run/m)
  const peak = /peak ([\d,]+) requests a second(?:, (\d+) % of the reads)?/.exec(run)
  return {
    hld: { visible: block('HLD, visible'), hidden: block('HLD, hidden') }, lld: { visible: block('LLD, visible'), hidden: block('LLD, hidden') },
    flaws, peak: number(peak[1]), hitRatio: peak[2] ? Number(peak[2]) / 100 : null,
    designs: run.split('\n').map((l) => /accepted/.test(l) && readDesign(l)).filter(Boolean),
    work: Object.fromEntries([...run.matchAll(/^- `((?:GET|POST|PUT|PATCH|DELETE) [^`]+)`: (.+)$/gm)].map((m) => [m[1], readWork(m[2])])),
  }
}

// Everything the context repo says about problem `no`
function readSource(contextDir, no) {
  const read = (f) => fs.readFileSync(path.join(contextDir, f), 'utf8')
  const statement = BANKS.map((f) => readStatement(read(f), no)).find(Boolean)
  if (!statement) throw new Error(`no statement ${no} in ${BANKS.join(' or ')}`)
  const file = fs.readdirSync(path.join(contextDir, 'problem-tests')).find((f) => f.startsWith(`${String(no).padStart(3, '0')}-`))
  return { ...statement, ...readTests(read(path.join('problem-tests', file))) }
}

module.exports = { readSource, readStatement, readTests, readDesign, readWork }
