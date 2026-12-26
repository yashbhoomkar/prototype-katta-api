// Stages 3 and 4 of the LLD judge (21-JUDGE-REWRITE.md section 7.1; 23-LLD-JUDGE-PLAN.md sections 4 and 9): every
// test of a suite through main.py, each in a fresh seeded World, and the LldResult of section 3.
//
// Why every test runs even after one fails: the result shows each endpoint as passed, failed or not tested and every
// visible failure; the verdict is still the first failing stage (verdict/verdict.js). Decided by Claude, owner to
// confirm (the Submit time budget may later stop at the first failing stage).
const { buildDesign, sourcesOf } = require('../build/build')
const { checkWiring } = require('../wiring/wiring')
const { getKind } = require('../tests')
const { testResult } = require('../tests/result')
const { resultVerdict } = require('../verdict/verdict')

// Why these two: Run shows the visible tests (D1, 21 section 11); Submit runs all of them.
const INCLUDE = Object.freeze({ visible: (t) => t.visibility === 'visible', all: () => true })

// Each endpoint as passed, failed or not tested (23 section 3, LldResult). Why "not tested" for an endpoint no test
// that ran sends to: the reader must see it was not judged rather than read silence as a pass.
// ("not written", an empty handler on Run, comes with the screens; L12.)
function endpointStatus(endpoints, results) {
  return Object.fromEntries(endpoints.map((ep) => {
    const mine = results.filter((r) => r.status !== 'skip' && r.endpoints.includes(ep))
    const status = mine.some((r) => r.status === 'fail') ? 'failed' : mine.length ? 'passed' : 'not tested'
    return [ep, status]
  }))
}

// The run_world setup of a built design. Why the same files, parts and front door as the build: the tests must judge
// exactly the world stages 1 and 2 checked (build/build.js hands the Python sources to checkDesign the same way).
function worldSetup(built, latency, seed) {
  return { seed, files: sourcesOf(built.workspace), parts: built.parts, latency, frontdoor: built.frontdoor }
}

// suite: runner/suite.js; built: a buildDesign result that built and wired; runtime: the PythonRuntime; latency: the
// capacity table; include: 'visible' (Run) or 'all' (Submit). Returns the LldResult of stages 3 and 4.
function runSuite({ suite, built, runtime, latency, include = 'visible' }) {
  const ctx = { runtime, model: suite.model, setup: { ...worldSetup(built, latency, suite.seed), limits: suite.limits } }
  const picked = suite.tests.filter(INCLUDE[include])
  // Why every visible test runs before any hidden one: one Python interpreter serves the whole suite, so anything the
  // reader's code managed to keep from a hidden test could otherwise show up in a later visible result. It also makes
  // the server's visible tests run in exactly the order Run uses in the browser. Results stay in suite order.
  const inRunOrder = [...picked.filter(INCLUDE.visible), ...picked.filter((t) => !INCLUDE.visible(t))]
  const ran = new Map(inRunOrder.map((test) => [test, test.skip ? testResult(test, { skip: test.skip }) : testResult(test, getKind(test.kind).run(ctx, test))]))
  const results = picked.map((test) => ran.get(test))
  return {
    ...resultVerdict(results),
    testsVersion: suite.testsVersion,
    results,
    endpoints: endpointStatus(suite.endpoints, results),
    parts: built.files,
    errors: [],
  }
}

// The whole judge as far as L8 goes: build, wiring, then the tests. canvas, files: the reader's (build/build.js).
// Why one function: the calibration and the Submit route ask "what is this design's result?", and the first failing
// stage must stop the later ones (a design that does not build cannot be run).
async function judgeDesign({ canvas, files, suite, runtime, latency, include = 'visible', language = 'python', programs = {} }) {
  // Why before the build: building a world starts the programs
  if (language !== 'python') runtime.addPrograms(programs)
  const built = await buildDesign({ canvas, files, language, programs, problem: suite.problem, runtime, latency, seed: suite.seed, outsideRate: suite.outsideRate, outsideFile: suite.outsideFile })
  const frame = { testsVersion: suite.testsVersion, results: [], endpoints: endpointStatus(suite.endpoints, []), parts: built.files }
  if (!built.ok) return { verdict: 'Compile Error', stage: 'build', ...frame, errors: built.errors }
  const wiring = checkWiring(built)
  if (!wiring.ok) return { verdict: 'Wiring Error', stage: 'wiring', ...frame, errors: wiring.errors }
  return runSuite({ suite, built, runtime, latency, include })
}

module.exports = { runSuite, judgeDesign, endpointStatus }
