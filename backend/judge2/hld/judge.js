'use strict'
// Why this file exists: the HLD judge's one entry point (22 section 4, the whole flow; section 10, H6). `judgeHld({ problem, design,
// store, mode })` loads the problem, builds the tests, judges one drawing and returns an HldResult. The same code runs in the browser
// (Run: the visible tests, the public files) and on the server (Submit: every test). It reads files only through the ProblemStore it
// is given, and has no clock and no randomness, so the same drawing gives the same result in both places.
//
// ProblemStore: { readText(path) -> Promise<string | null>, readJudgeText(name) -> Promise<string> }. readText is the problems folder
// (`<slug>/problem.yaml`, `<slug>/hld/...`); readJudgeText gives the judge's own data files ('capacity.yaml', 'services.yaml', 'tests/generic.yaml'),
// which the browser bundles and Node reads (load/nodeStore.js; 'prices/aws.yaml' is the hand-made price table). 'components.json' is the canvas's component list, read only for the
// vendor id -> generic block map (aws.rds -> sql-database), so a vendor part is judged as the block it stands for. The browser's store has no hidden file, and Run never asks for one.
const { buildCapacity, withServices, buildDesignGraph, blocksFromComponents, loadProblemSpec, parseYaml, HldLoadError } = require('./load')
const { buildTestPlan } = require('./tests/plan')
const { connectionNotes } = require('./load/connectionNotes')
const { makeContext } = require('./tests/context')
const { runPlan } = require('./tests/run')
const { buildResult, testResult, peakView } = require('./verdict/result')
const { buildPriceTable, priceDesign, requiredPriceKinds } = require('./price')

const MODES = ['run', 'submit']

// Why cached per store: capacity.yaml is 1,700 lines and generic.yaml is parsed text; neither changes while a process runs, and a
// Submit server judges many drawings. A WeakMap keyed by the store object lets a test hand in a different store without a stale answer.
const configs = new WeakMap()
// Why a function: the judge config (capacity table and generic tests) is the same for every drawing of a store, so it is read and parsed once per store and cached by the caller
function loadConfig(store) {
  if (!configs.has(store)) {
    configs.set(store, Promise.all([store.readJudgeText('capacity.yaml'), store.readJudgeText('tests/generic.yaml'), store.readJudgeText('components.json'), store.readJudgeText('prices/aws.yaml'), store.readJudgeText('services.yaml')]).then(([cap, gen, comps, priceText, serviceText]) => {
      // Why here and once: without this map a vendor kind such as aws.rds is refused as unknown (Design Error H-G00) on Submit and Run
      const blocks = blocksFromComponents(JSON.parse(comps))
      const capacity = withServices(buildCapacity(parseYaml(cap, 'capacity.yaml')), parseYaml(serviceText, 'services.yaml'), blocks)
      return {
        capacity,
        generic: parseYaml(gen, 'tests/generic.yaml'),
        blocks,
        // Why checked against the capacity kinds: a kind the judge knows must have a price row, or its parts would silently cost nothing
        prices: buildPriceTable(parseYaml(priceText, 'prices/aws.yaml'), requiredPriceKinds(capacity)),
      }
    }).catch((e) => {
      // a failed load must not be remembered, or one bad read would break every later judgement
      configs.delete(store)
      throw e
    }))
  }
  return configs.get(store)
}

// Why a reader that tolerates a missing file: a problem need not have hidden tests (or any), and the browser's store has none
async function readRows(store, path) {
  const text = await store.readText(path)
  if (text === null || text === undefined) return []
  const rows = parseYaml(text, path)
  if (rows === null || rows === undefined) return []
  // Why checked here: the plan reads the rows as a list, and an object (a forgotten dash) must say so, not fail with a type error
  if (!Array.isArray(rows)) throw new HldLoadError('invalid_tests', [{ where: path, message: 'expected a list of tests' }])
  return rows
}

// Why prepared once and reused: calibrating a problem judges 15 drawings of it, and the problem, its rows and the plan are the same
// for all of them. Returns everything judgeDesign needs.
async function prepareProblem({ problem, store, mode }) {
  if (!MODES.includes(mode)) throw new RangeError(`mode must be "run" or "submit", got ${JSON.stringify(mode)}`)
  const [config, spec, visibleRows, hiddenRows] = await Promise.all([
    loadConfig(store),
    loadProblemSpec(store, problem),
    readRows(store, `${problem}/hld/tests.visible.yaml`),
    // Why only on Submit: a hidden test must never be read where it could reach a browser
    mode === 'submit' ? readRows(store, `${problem}/hld/tests.hidden.yaml`) : [],
  ])
  const plan = buildTestPlan({ spec, generic: config.generic, visibleRows, hiddenRows, mode })
  return { slug: problem, mode, spec, capacity: config.capacity, blocks: config.blocks, prices: config.prices, plan }
}

// Why separate: the drawing is the one untrusted input, and a drawing that cannot even be read must still end in a verdict (a Design
// Error that lists every problem at once), not an exception the screen has to explain.
function unreadableDrawing(prepared, error) {
  const read = {
    id: 'H-G00',
    title: 'The drawing can be read',
    layer: 'generic',
    shown: 'visible',
    stage: 'shape',
  }
  const text = error.problems.map((p) => `${p.where}: ${p.message}`).join(' ')
  const first = testResult(read, { status: 'fail', safe: text, text, data: { findings: error.problems.map((p) => ({ code: 'unreadable', where: p.where, message: `${p.where}: ${p.message}` })) } })
  const rest = prepared.plan.map((e) => testResult(e, { status: 'skip', safe: 'Not run: the drawing could not be read.' }))
  return buildResult({
    slug: prepared.slug,
    mode: prepared.mode,
    testsVersion: prepared.spec.hld.testsVersion,
    problemVersion: prepared.spec.version,
    tests: [first, ...rest],
    designErrors: error.problems.map((p) => ({ rule: 'H-G00', title: read.title, where: p.where, message: `${p.where}: ${p.message}` })),
  })
}

// Why synchronous: once the files are loaded the judging is pure computation. `doc` is the drawing in the judged format
// (parts, arrows, zone, sizes, Serves: design.schema.json). `options.blocks` resolves vendor ids (load/designGraph.js).
function judgeDesign(prepared, doc, options = {}) {
  const { spec, capacity, plan, blocks, prices } = prepared
  let design
  try {
    // Why before ...options: the map comes from the store by default, and a caller (a test) may still hand in its own
    design = buildDesignGraph(doc, capacity, { endpointKeys: spec.endpoints.map((e) => e.key), blocks, ...options })
  } catch (e) {
    if (e instanceof HldLoadError && e.code === 'invalid_design') return unreadableDrawing(prepared, e)
    throw e
  }
  const ctx = makeContext({ spec, design, capacity })
  const { tests, designErrors, shape, shapeFailed } = runPlan(plan, ctx)
  // Why from the shape rules: the unused-part warning (21 row 5) is a warning rule, so it is read from its findings, with the
  // loader's own warnings (a size with no effect, an arrow drawn twice) and the connection notes, so Run and Submit say the same
  const warnings = [
    ...design.warnings.map((w) => ({ code: w.code, part: w.part ?? null, message: w.message })),
    ...connectionNotes(design, capacity),
    ...shape.filter((s) => s.rule.severity === 'warning').flatMap((s) => s.findings.map((f) => ({ code: f.code, part: f.part ?? null, message: f.message }))),
  ]
  // the peak figures need paths that exist; a drawing with Design Errors has none worth showing
  const peak = shapeFailed ? null : peakView(ctx.steady({ multiplier: 1 }))
  // Why from the same context: the meter prices the same costs, so its total is this number. Information only: no test, stage or verdict reads it (22 section 10, H9b)
  const baseCost = priceDesign({ design, costs: ctx.costs, spec }, prices)
  return buildResult({ slug: prepared.slug, mode: prepared.mode, testsVersion: spec.hld.testsVersion, problemVersion: spec.version, tests, designErrors, warnings, peak, baseCost })
}

// Why this signature (the task's): one call for a caller that judges one drawing, such as the Run screen or the Submit route
async function judgeHld({ problem, design, store, mode }) {
  return judgeDesign(await prepareProblem({ problem, store, mode }), design)
}

module.exports = { judgeHld, prepareProblem, judgeDesign, MODES }
