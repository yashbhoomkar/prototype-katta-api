'use strict'
// Why this file exists: the browser entry (judge2/hld/browser.js) must give the same answer as the server's Run, never touch hidden
// tests, and stay free of Node-only and non-deterministic APIs, because the frontend copies it as-is (22 section 8, 21 section 6).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { runHld } = require('../judge2/hld/browser')
const { judgeHld } = require('../judge2/hld')
const { createNodeStore } = require('../judge2/hld/load/nodeStore')
const { parseYaml } = require('../judge2/hld/load')
const { render, OUT } = require('../scripts/build-hld-browser-data')

const ROOT = path.join(__dirname, '..', '..', 'content', 'problems2', 'url-shortener')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const inputs = (design) => ({ problemYaml: read('problem.yaml'), hldYaml: read('hld/hld.yaml'), visibleTestsYaml: read('hld/tests.visible.yaml'), design })

// Intent: the browser must reach the same HldResult as the server's Run, for a drawing that passes and for ones that fail in different ways
for (const [kind, name] of [['correct', 'cdn-sql-cache'], ['correct', 'kv-cache-three-zones'], ['wrong', 'single-zone'], ['wrong', 'no-cache-hot-partition'], ['wrong', 'create-not-served']]) {
  test(`runHld gives judgeHld's run-mode result for ${kind}/${name}`, async () => {
    const text = read(`hld/designs/${kind}/${name}.yaml`)
    const expected = await judgeHld({ problem: 'url-shortener', design: parseYaml(text, name), store: createNodeStore(), mode: 'run' })
    assert.deepEqual(await runHld(inputs(text)), expected)
    assert.deepEqual(await runHld(inputs(parseYaml(text, name))), expected, 'a parsed drawing gives the same result as its text')
  })
}

// Intent: a browser build has no hidden file to read, so the result is a run-mode one and a hidden file in the text could not matter
test('runHld is run mode and never asks for the hidden tests', async () => {
  const r = await runHld(inputs(read('hld/designs/correct/cdn-sql-cache.yaml')))
  assert.equal(r.mode, 'run')
  assert.ok(!JSON.stringify(r).includes('tests.hidden'))
  const src = fs.readFileSync(path.join(__dirname, '..', 'judge2', 'hld', 'browser.js'), 'utf8')
  assert.ok(!/readFile|createNodeStore|nodeStore/.test(src.replace(/\/\/.*$/gm, '')), 'the entry has no file read of its own')
})

// Intent: overlapping Runs of different problems must not see each other's files
test('two overlapping runs each get their own files', async () => {
  const good = read('hld/designs/correct/cdn-sql-cache.yaml')
  const bad = read('hld/designs/wrong/create-not-served.yaml')
  const [a, b] = await Promise.all([runHld(inputs(good)), runHld(inputs(bad))])
  assert.notEqual(a.verdict, b.verdict)
})

// Intent: the bundled data must be what capacity.yaml and generic.yaml say now, or the browser would judge on yesterday's numbers
test('browserData.js is up to date (run `npm run build:judge2:hld`)', () => {
  assert.equal(fs.readFileSync(OUT, 'utf8'), render())
})

// Intent: the whole import graph of the entry must run in a browser and give the same answer anywhere: no fs, path, process, clock or random
test('the import graph of browser.js uses no fs, path, process, Date.now or Math.random', () => {
  const seen = new Set()
  const walk = (file) => {
    if (seen.has(file)) return
    seen.add(file)
    // comments are cut so a sentence that names `process` or `fs` is not a finding
    const code = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    assert.ok(!/\brequire\(\s*['"](?:node:)?(?:fs|path|os|crypto|child_process|worker_threads)(?:\/[^'"]*)?['"]\s*\)/.test(code), `${file} requires a Node module`)
    assert.ok(!/\bprocess\b/.test(code), `${file} uses process`)
    assert.ok(!/Date\.now|new Date\(\s*\)|Math\.random|performance\.now/.test(code), `${file} reads a clock or random`)
    for (const m of code.matchAll(/require\(\s*['"](\.[^'"]*)['"]\s*\)/g)) {
      const base = path.resolve(path.dirname(file), m[1])
      walk([base, `${base}.js`, path.join(base, 'index.js')].find((p) => fs.existsSync(p) && fs.statSync(p).isFile()))
    }
  }
  walk(path.join(__dirname, '..', 'judge2', 'hld', 'browser.js'))
  assert.ok(seen.size > 20, `walked ${seen.size} files`)
  assert.ok(![...seen].some((f) => f.endsWith('nodeStore.js')), 'the Node store is not in the graph')
})

// Intent: Run in the browser resolves a vendor kind (aws.rds -> sql-database) from the bundled data, with the same result as the
// server's Run for the same drawing; before, it was refused as an unknown component
test('runHld judges a vendor kind as its block, the same as the server', async () => {
  const text = read('hld/designs/correct/cdn-sql-cache.yaml').replace('kind: sql-database', 'kind: aws.rds')
  assert.ok(text.includes('aws.rds'))
  const expected = await judgeHld({ problem: 'url-shortener', design: parseYaml(text, 'vendor'), store: createNodeStore(), mode: 'run' })
  const got = await runHld(inputs(text))
  assert.deepEqual(got, expected)
  assert.deepEqual(got.designErrors, [])
  assert.equal(got.verdict, (await runHld(inputs(read('hld/designs/correct/cdn-sql-cache.yaml')))).verdict)
})
