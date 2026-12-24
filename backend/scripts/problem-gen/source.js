'use strict'
// Why this file exists: the statements and tests of the 128 new problems are written in the context repo as Markdown
// (25-MORE-PROBLEMS.md, 26-PROBLEM-BANK.md, 27-BIG-TECH-PROBLEMS.md, problem-tests/NNN-*.md). This reads them once, so nothing is copied by hand.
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

// 25-MORE-PROBLEMS.md, the first 12 problems (numbers 13 to 24 in the list, 1 to 12 in the file), has everything in one file and
// a layout of its own. Why read it into the same shape: the rest of the generator then need not know about it.
const FIRST = { file: '25-MORE-PROBLEMS.md', no: 13, count: 12 }
const table = (text) => text.split('\n').filter((l) => /^\| (\*\*|`)/.test(l)).map((l) => l.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim()))
// Why these three: their designs are described in words, so hld.js grows a start of ours that differs in store and zones
const STARTS = [{ store: 'kv', zones: 3 }, { store: 'sql', zones: 3 }, { store: 'wide', zones: 2 }]

// "**Numbers:** ... Horizon 365 days. ... Targets: at most 0.01 errors, recover in 30 s, queue empty in 60 s. Caps: copies 64, ...".
// Why read: these are the limits the problem was designed against; without them a page gets the generator's defaults.
function readLimits(numbers) {
  const n = (re) => { const m = re.exec(numbers); return m ? number(m[1]) : undefined }
  // Why dropped when absent: a key set to undefined would still replace the default it is spread over
  const given = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))
  const caps = /Caps: ([^\n]+)/.exec(numbers)
  return {
    horizon: n(/Horizon ([\d,]+) days/),
    targets: given({ max_error_rate: n(/at most ([\d.]+) errors/), recover_within_s: n(/recover in (\d+) s/), queue_drain_within_s: n(/queue empty in (\d+) s/) }),
    caps: given(Object.fromEntries(['copies', 'replicas', 'nodes', 'shards', 'parts'].map((k) => [k, caps ? n(new RegExp(`Caps:.*\\b${k} ([\\d,]+)`)) : undefined]))),
  }
}

function readFirst(text, no) {
  const s = text.split(/^(?=## \d+\. Design )/m).find((x) => x.startsWith(`## ${no - FIRST.no + 1}. Design `))
  const [, title, slug] = /^## \d+\. (.+) \(`([a-z0-9-]+)`, tests/.exec(s)
  const [page, hldText, lldText] = s.split(/^### (?:HLD|LLD)$/m)
  // A yaml block follows the name of its file
  const block = (part, file) => { const m = new RegExp(`^\`${file}\`:\\n\\n\`\`\`yaml\\n([\\s\\S]*?)\`\`\``, 'm').exec(part); return m ? YAML.parse(m[1]) : [] }
  const hld = block(hldText, 'hld/hld.yaml')
  const flaws = (part, judge) => table(part).map(([name, flaw, tests]) => ({ judge, name: name.replace(/`/g, ''), flaw, tests: tests.split(', ') }))
  const endpoints = table(page).map(([name, body, success, errors, share, p99]) => {
    const [, method, urlPath] = /`([A-Z]+) ([^`]+)`/.exec(name)
    return {
      key: `${method} ${urlPath}`, method, path: urlPath, body, success, status: Number(/\d{3}/.exec(success)[0]),
      errors: [...errors.matchAll(/(\d{3}) `([a-z0-9_]+)`/g)].map((m) => ({ status: Number(m[1]), code: m[2] })), share: Number(share),
      // Why: each endpoint of this file has its own latency target ("300 ms")
      p99: number(/[\d,]+/.exec(p99)[0]),
    }
  })
  const hit = (hld.hidden || {}).cache_hit_ratio, later = Object.values(hld.costs).flat().some((r) => r.role === 'worker'), peak = number(/peak ([\d,]+) requests/.exec(page)[1])
  return {
    no, title, slug, difficulty: /\*\*Level:\*\* (\w+)/.exec(page)[1], teaches: /\*\*Teaches:\*\* (.+)$/m.exec(page)[1], endpoints,
    rules: [...page.matchAll(/^- Whole service: (.+)$/gm)].map((m) => m[1]).join(' '), numbers: /^\*\*Numbers:\*\* (.+)$/m.exec(page)[1],
    ...readLimits(/^\*\*Numbers:\*\* (.+)$/m.exec(page)[1]),
    hld: { visible: block(hldText, 'hld/tests.visible.yaml'), hidden: block(hldText, 'hld/tests.hidden.yaml') },
    lld: { visible: block(lldText, 'lld/tests.visible.yaml'), hidden: block(lldText, 'lld/tests.hidden.yaml') },
    flaws: [...flaws(hldText, 'hld'), ...flaws(lldText, 'lld')], peak, hitRatio: null, hidden: hld.hidden || {},
    // Why without the server's own row: hldYaml adds it to every endpoint, and twice would charge each server double
    work: Object.fromEntries(Object.entries(hld.costs).map(([key, rows]) => [key, rows.filter((r) => !(r.role === 'server' && r.op === 'handle'))])),
    designs: STARTS.map((d) => ({
      // Why these sizes: one partition for 500 requests a second and one server for 25 are near what the accepted designs of the other problems have; growing adds
      ...d, text: `${d.store}, ${d.zones} zones`, shards: Math.ceil(peak / 500), replicas: d.store === 'sql' ? 1 : 0, cache: hit ? 2 : 0, cdn: 0,
      workers: later ? Math.ceil(peak / 40 / d.zones) : 0, stream: later, servers: Math.ceil(peak / 25 / d.zones),
    })),
  }
}

// Everything the context repo says about problem `no`
function readSource(contextDir, no) {
  const read = (f) => fs.readFileSync(path.join(contextDir, f), 'utf8')
  if (no >= FIRST.no && no < FIRST.no + FIRST.count) return readFirst(read(FIRST.file), no)
  const statement = BANKS.map((f) => readStatement(read(f), no)).find(Boolean)
  if (!statement) throw new Error(`no statement ${no} in ${BANKS.join(' or ')}`)
  const file = fs.readdirSync(path.join(contextDir, 'problem-tests')).find((f) => f.startsWith(`${String(no).padStart(3, '0')}-`))
  return { ...statement, ...readTests(read(path.join('problem-tests', file))) }
}

module.exports = { readSource, readStatement, readFirst, readTests, readDesign, readWork }
