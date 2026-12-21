'use strict'
// Why this file exists: the browser's one entry to the HLD judge (22 section 8, Environment: the browser passes only the public files;
// 21 section 6: hidden tests never reach the browser). The web app gives it the problem's public text and the drawing, and it builds
// an in-memory ProblemStore and runs judgeHld in Run mode. Plain CommonJS with no `fs`, `path`, `process`, clock or randomness (a test
// checks the whole import graph), like judge/core, so the frontend copies the folder as it copies core/.
const { judgeHld } = require('./judge')
const { parseYaml } = require('./load')
const DATA = require('./browserData')

// Why a constant name: the only hidden file the judge knows; the store refuses it by name so a future change that asks for it fails loudly
const HIDDEN = 'hld/tests.hidden.yaml'

// Why one function: builds the ProblemStore from the four public texts and nothing else. A path outside them answers null ("no such file").
function createBrowserStore(slug, { problemYaml, hldYaml, visibleTestsYaml }) {
  const files = new Map([
    [`${slug}/problem.yaml`, problemYaml],
    [`${slug}/hld/hld.yaml`, hldYaml],
    [`${slug}/hld/tests.visible.yaml`, visibleTestsYaml],
  ])
  return {
    async readText(path) {
      if (path.endsWith(HIDDEN)) throw new Error('the browser has no hidden tests')
      const text = files.get(path)
      return text === undefined ? null : text
    },
    async readJudgeText(name) {
      if (!Object.hasOwn(DATA, name)) throw new RangeError(`the judge has no data file "${name}"`)
      return DATA[name]
    },
  }
}

// Why a queue: judge.js caches the parsed capacity table per store object, so one shared store would avoid reparsing 176 KB on every
// Run; but its files differ per call. Running calls one after another lets one store object be reused with its files swapped safely.
const shared = { files: null }
const store = {
  readText: (p) => shared.files.readText(p),
  readJudgeText: (n) => shared.files.readJudgeText(n),
}
let tail = Promise.resolve()

// Why accept a string or an object for the drawing: the editor may hold either the YAML text or the parsed canvas
async function runOne({ problemYaml, hldYaml, visibleTestsYaml, design }) {
  if (typeof problemYaml !== 'string' || typeof hldYaml !== 'string') throw new TypeError('problemYaml and hldYaml must be strings')
  // Why the slug comes from the file: the judge names the result by it, and the web app should not have to repeat it
  const slug = parseYaml(problemYaml, 'problem.yaml')?.slug ?? 'problem'
  shared.files = createBrowserStore(slug, { problemYaml, hldYaml, visibleTestsYaml: typeof visibleTestsYaml === 'string' ? visibleTestsYaml : null })
  const doc = typeof design === 'string' ? parseYaml(design, 'design.yaml') : design
  // mode is fixed: a browser can never ask for Submit, so it can never ask for the hidden file
  return judgeHld({ problem: slug, design: doc, store, mode: 'run' })
}

function runHld(input) {
  const result = tail.then(() => runOne(input))
  // a failed Run must not block the next one
  tail = result.catch(() => {})
  return result
}

module.exports = { runHld }
