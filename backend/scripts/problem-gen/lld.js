'use strict'
// Why this file exists: writes the LLD samples from the author's files and lets the LLD judge fill in what it alone can know:
// which tests each flawed sample fails (calibration.yaml `expected`) and which samples each test catches.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { once } = require('events')
const { Worker } = require('worker_threads')
const { checkProblemFiles } = require('../../judge2/lld/load/problemFiles')
const { checkCanvas, checkFiles } = require('../../judge2/lld/submit/input')
const { loadDesigns } = require('../../judge2/lld/calibrate/designs')
const { failedIds } = require('../../judge2/lld/calibrate/compare')
const { judgeDesign } = require('../../judge2/hld')
const { KINDS, SUFFIX, lbNodes } = require('./drawings')
const { yaml, line } = require('./write')
const { grow, failsOf } = require('./hld')

// Why a comment on each line: a reader's file always says why a setting is there
const CACHE = (id) => `# ${id}.yaml -- Redis settings. Sizes (nodes, replicas) are set on the canvas.
# Why 4gb a node: a node has 6 GB, and the rest is for connections and copies.
maxmemory: 4gb
# Why allkeys-lru: every entry is a copy of the database, so the least recently used can always go.
maxmemory-policy: allkeys-lru
`
const FILE = { sql: '.sql', kv: '.yaml', docs: '.yaml', wide: '.yaml' }

// The canvas every sample is drawn on: a part appears when the sample has its file
function calibrationYaml(spec, expected) {
  const n = spec.name, server = `${n}_server`, worker = `${n}_worker`
  const drawing = {
    parts: [...Object.keys(spec.callers).map((id) => ({ id, kind: 'client', caller: id })), { id: 'lb', kind: 'load-balancer' }, { id: server, kind: 'server', sizes: { copies: 2 } }],
    arrows: [...Object.keys(spec.callers).map((id) => [id, 'lb']), ['lb', server]],
    files: { 'lb.yaml': `load_balancer:\n  rules:\n    - forward_to: ${server}\n  target_groups:\n    ${server}: {}\n` },
    optional: [
      ...Object.entries(SUFFIX).map(([s, end]) => ({ file: `${n}${end}${FILE[s]}`, part: { id: `${n}${end}`, kind: KINDS[s] }, from: [server, worker] })),
      { file: `${n}_cache.yaml`, part: { id: `${n}_cache`, kind: 'cache' }, from: [server, worker] },
      { file: `${n}_jobs.yaml`, part: { id: `${n}_jobs`, kind: 'queue' }, from: [server, worker] },
      { file: `${worker}.py`, part: { id: worker, kind: 'worker', settings: { source: `${n}_jobs` } }, from: [`${n}_jobs`] },
      ...(spec.lld_parts || []),
    ],
  }
  return `# What each sample must get, and the canvas it is drawn on (23-LLD-JUDGE-PLAN.md section 8). Server only: it says what hidden tests catch.
# Why no sizes here: a good sample brings its own in drawing.yaml; a flawed one is judged on its answers, on the smallest canvas.
${yaml({ drawing })}

# Why each: the sample's README says its flaw; every failure below follows from it.
${Object.keys(expected).length ? `expected:\n${Object.keys(expected).sort().map((k) => `  ${k}: { verdict: ${JSON.stringify(expected[k].verdict)}, fails: [${expected[k].fails.join(', ')}] }`).join('\n')}` : 'expected: {}'}
`
}

const storeOf = (name) => { const s = name.split('-')[0]; if (!SUFFIX[s]) throw new Error(`${name}: a sample's name starts with sql, kv, docs or wide`); return s }

// drawing.yaml from the sizes the HLD judge accepted for the same kind of store
function sizesYaml(source, spec, name, d, files) {
  const n = spec.name, s = storeOf(name)
  const out = { lb: { nodes: lbNodes(source) }, [`${n}_server`]: { copies: d.servers * d.zones }, [`${n}${SUFFIX[s]}`]: { shards: d.shards, ...(s === 'sql' || s === 'docs' ? { replicas: Math.max(1, d.replicas) } : {}) } }
  if (files.includes(`${n}_cache.yaml`)) out[`${n}_cache`] = { nodes: Math.max(2, d.cache), replicas: 1 }
  if (files.includes(`${n}_worker.py`)) out[`${n}_worker`] = { copies: Math.max(4, d.workers * d.zones) }
  Object.assign(out, (spec.lld_sizes || {})[name])
  return `# drawing.yaml -- the sizes this sample is judged on. A reader sets them on the canvas; this is not a file of theirs.\n# Why these: both judges accept them, so one drawing passes both; every store has a copy that can take over.\n${Object.entries(out).map(([k, v]) => `${k}: { ${Object.entries(v).map(([a, b]) => `${a}: ${b}`).join(', ')} }`).join('\n')}\n`
}

// Writes lld/designs/ from the author's folder: correct/<name>/ as files, wrong.yaml as changes of a correct one
function writeSamples(author, lldDir, source, spec, wrongs) {
  const out = path.join(lldDir, 'designs')
  fs.rmSync(out, { recursive: true, force: true })
  const names = fs.readdirSync(path.join(author, 'correct')).sort()
  for (const name of names) {
    const from = path.join(author, 'correct', name), to = path.join(out, 'correct', name)
    fs.mkdirSync(to, { recursive: true })
    fs.cpSync(from, to, { recursive: true })
    const code = fs.readdirSync(from).filter((f) => f.endsWith('.py')).map((f) => fs.readFileSync(path.join(from, f), 'utf8')).join('\n')
    const cache = `${spec.name}_cache`
    if (code.includes(`redis("${cache}")`) && !fs.existsSync(path.join(to, `${cache}.yaml`))) fs.writeFileSync(path.join(to, `${cache}.yaml`), CACHE(cache))
    if (!(spec.designs || {})[name]) throw new Error(`spec.designs needs one line about ${name}`)
    fs.writeFileSync(path.join(to, 'README'), `Correct: ${spec.designs[name]}\n`)
  }
  for (const [name, w] of Object.entries(wrongs)) {
    const to = path.join(out, 'wrong', name)
    fs.cpSync(path.join(out, 'correct', w.base), to, { recursive: true })
    const known = source.flaws.find((f) => f.judge === 'lld' && f.name === name)
    if (!known && !w.flaw) throw new Error(`wrong.yaml ${name}: not in the context repo's table, so it needs "flaw" and "tests"`)
    fs.writeFileSync(path.join(to, 'README'), `Wrong: ${w.flaw || known.flaw}\nOtherwise as correct/${w.base}.\n`)
    for (const sub of w.subs) {
      const file = path.join(to, sub.file || `${spec.name}_server.py`)
      const text = fs.readFileSync(file, 'utf8')
      if (text.split(sub.old).length !== 2) throw new Error(`wrong.yaml ${name}: the old text is ${text.split(sub.old).length - 1} times in ${path.basename(file)}: ${sub.old.slice(0, 80)}`)
      fs.writeFileSync(file, text.replace(sub.old, () => sub.new))
    }
    // Why the first line changes: the file must not claim to be the good sample
    const main = path.join(to, `${spec.name}_server.py`)
    fs.writeFileSync(main, fs.readFileSync(main, 'utf8').replace(/^# Sample \(correct\).*$/m, `# Sample (wrong): ${w.flaw || known.flaw}`))
  }
  return names
}

const errorLine = (e) => `${e.file}${e.line ? `:${e.line}` : ''}: ${e.message}`

// Why at most four: each lane is a thread with its own Python, and more would only wait for a processor
const LANES = Math.min(4, os.availableParallelism())

// Judges the named samples side by side -> Map(name, the LLD result)
async function judgeAll(root, slug, names, log) {
  const f = checkProblemFiles(slug, { root })
  // Why before judging, which takes minutes. Why these two files only: the tests' `catches` are filled in afterwards
  const broken = f.errors.filter((e) => /(problem|lld)\.yaml$/.test(e.file))
  if (broken.length) throw new Error(broken.map(errorLine).join('\n'))
  const data = { problem: f.problem, lld: f.lld, visible: f.visible, hidden: f.hidden, model: fs.readFileSync(path.join(root, slug, 'lld', 'model.py'), 'utf8') }
  const designs = loadDesigns(slug, { root })
  const results = new Map(), waiting = [...names]
  await Promise.all(Array.from({ length: Math.min(LANES, names.length) }, async () => {
    const lane = new Worker(path.join(__dirname, '..', '..', 'judge2', 'lld', 'calibrate', 'nodeLane.js'))
    try {
      while (waiting.length) {
        const name = waiting.shift()
        const { canvas, files } = designs.design(name)
        const drawing = checkCanvas(canvas), upload = checkFiles(files)
        if (drawing.error || upload.error) throw new Error(`${name}: ${drawing.error || upload.error}`)
        const started = Date.now()
        lane.postMessage({ kind: 'lld', data, canvas: drawing.canvas, files: upload.files })
        const [m] = await once(lane, 'message')
        if (m.error) throw new Error(`${name}: ${m.error}`)
        log(`${name}: ${m.result.verdict} (${((Date.now() - started) / 1000).toFixed(1)} s)${m.result.results ? '' : ` ${JSON.stringify(m.result).slice(0, 1200)}`}`)
        results.set(name, m.result)
      }
    } finally {
      await lane.terminate()
    }
  }))
  return results
}

// The same canvas on the HLD judge
function hldResult(prepared, root, slug, name, source) {
  const { canvas } = loadDesigns(slug, { root }).design(name)
  const serves = source.endpoints.map((e) => e.key)
  const parts = canvas.parts.map(({ settings, ...p }) => ({ name: p.id, zone: null, ...p, ...(p.kind === 'server' ? { serves } : {}) }))
  return judgeDesign(prepared, { parts, arrows: canvas.arrows })
}

function reasons(result, sized) {
  const seen = new Set(), out = []
  for (const x of result.results || []) {
    if (x.status !== 'fail' || seen.has(x.id) || (!sized && /^L-G15/.test(x.id))) continue
    seen.add(x.id)
    out.push(`   ${x.id}  ${String(x.reason || x.summary || '').slice(0, 260)}`)
  }
  return out
}

// Judges the samples. `only`: names to look at while writing them; then nothing is filled in.
async function fillLld({ root, author, source, spec, wrongs, hld, only, log }) {
  const lldDir = path.join(root, source.slug, 'lld')
  for (const n of only) if (!wrongs[n.replace(/^wrong\//, '')] && !fs.existsSync(path.join(author, n))) throw new Error(`there is no sample ${n}`)
  const names = writeSamples(author, lldDir, source, spec, wrongs)
  fs.writeFileSync(path.join(lldDir, 'calibration.yaml'), calibrationYaml(spec, {}))
  const notes = []
  const wanted = (n) => !only.length || only.includes(n)
  for (const name of names.filter((n) => wanted(`correct/${n}`))) {
    const dir = path.join(lldDir, 'designs', 'correct', name), files = fs.readdirSync(dir)
    const cached = files.includes(`${spec.name}_cache.yaml`), same = hld.designs.filter((x) => x.d.store === storeOf(name))
    // Why the like-for-like sizes first: a store behind a cache may be far smaller than one without
    const start = (same.find((x) => (x.d.cache > 0) === cached) || same[0] || hld.designs[0]).d
    const write = (d) => fs.writeFileSync(path.join(dir, 'drawing.yaml'), sizesYaml(source, spec, name, d, files))
    let last
    const d = grow(start, (x) => { write(x); last = hldResult(hld.prepared, root, source.slug, `correct/${name}`, source); return last.verdict === 'design_accepted' })
    if (!d) notes.push(`correct/${name} on the HLD judge: ${failsOf(last).map((t) => `${t.id} ${t.text || t.safe}`).join('; ')}`)
  }
  const results = await judgeAll(root, source.slug, [...names.map((n) => `correct/${n}`), ...Object.keys(wrongs).map((n) => `wrong/${n}`)].filter(wanted), log)
  for (const [name, r] of results) if (name.startsWith('correct/') && r.verdict !== 'Accepted') notes.push(`${name}: ${r.verdict}`, ...reasons(r, true))
  const expected = {}
  for (const name of Object.keys(wrongs).filter((n) => wanted(`wrong/${n}`))) {
    const r = results.get(`wrong/${name}`)
    if (!r.results) { notes.push(`wrong/${name}: could not be judged`); continue }
    // Why drawing.yaml goes: a flawed sample is about its answers; its sizes are those of the good one
    const fails = failedIds(r, false)
    expected[`wrong/${name}`] = { verdict: r.verdict, fails }
    const must = wrongs[name].tests || source.flaws.find((f) => f.judge === 'lld' && f.name === name).tests
    for (const id of must) if (!fails.includes(id)) notes.push(`wrong/${name}: ${id} does not notice it (it fails ${fails.join(', ') || 'nothing'})`)
  }
  if (!only.length) {
    fs.writeFileSync(path.join(lldDir, 'calibration.yaml'), calibrationYaml(spec, expected))
    for (const t of [...source.lld.visible, ...source.lld.hidden]) {
      t.catches = Object.keys(expected).filter((n) => expected[n].fails.includes(t.id)).sort()
      if (!t.catches.length) notes.push(`LLD ${t.id} (${t.title}): no flawed sample fails it; add one`)
    }
  }
  return notes
}

// What `npm run judge2:lld:check` says about the finished problem
const fileErrors = (root, slug) => checkProblemFiles(slug, { root }).errors.map(errorLine)

module.exports = { fileErrors, fillLld, calibrationYaml }
