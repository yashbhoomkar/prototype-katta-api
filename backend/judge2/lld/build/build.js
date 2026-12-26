// Stage 1, build (21-JUDGE-REWRITE.md section 7.1, 23-LLD-JUDGE-PLAN.md section 4): every part has its file, every
// file parses (.py by the sandbox's parse_files, .yaml and .sql by the loaders in load/), and every part's file
// passes its kind's own checks when the Python world is built. Any finding is a Compile Error, with file and line.
//
// The PythonRuntime and the capacity numbers are passed in (plan section 10, D), so the browser and the server each
// give their own. The one world built here also yields stage 2's findings (katta/entry.py check_design): building it
// imports the reader's code, the costly step, so it is done once and wiring/ reads what it found.
const { loadWorkspace } = require('../load/workspace')
const { readCanvas, partSpecs, frontdoorFromCanvas, entryArrows, CODE_KINDS } = require('./canvas')

// Why one order for every list of findings: the same design must show the same list on every run and on both sides
// (browser and server), and the reader reads a file's mistakes top to bottom. Findings without a file come first.
function sortViolations(list) {
  const key = (v) => [v.file === null || v.file === undefined ? '' : `\u0001${v.file}`, v.line ?? 0, v.column ?? 0]
  return list
    .map((v, i) => ({ v, i, k: key(v) }))
    .sort((a, b) => (a.k[0] < b.k[0] ? -1 : a.k[0] > b.k[0] ? 1 : a.k[1] - b.k[1] || a.k[2] - b.k[2] || a.i - b.i))
    .map((x) => x.v)
}

// What each outside-service stand-in takes, in calls a second, written on its spec for the runtime and the engine.
// Why not from its file: the file is the provider's side, and the reader can edit it, so a raised figure there would make
// their own load fit. `outsideRate` is the problem's figure (lld.yaml outside_service); without one, the capacity table's.
// Why shared out: the figure is what the provider takes in all, so drawing its stand-in twice buys nothing.
function setOutsideRates(parts, outsideRate, latency) {
  const outside = parts.filter((spec) => spec.kind === 'external-service')
  for (const spec of outside) spec.rate_limit_per_s = outsideRate ? outsideRate / outside.length : latency['external-service'].rate_limit_per_s
}

// The reader's files with the problem's own file (lld.yaml outside_service.file) on every outside-service part.
// Why over whatever was sent: it is the other side's contract, so a reader's copy is never read, on Run or on Submit
function withOutsideFile(files, parts, outsideFile) {
  if (!outsideFile) return files
  return { ...files, ...Object.fromEntries(parts.filter((p) => p.kind === 'external-service').map((p) => [p.file, outsideFile])) }
}

// The text of every code file, for the world. Why the C++ files too: the world then knows which files are the reader's
// when a program names one (katta/world.py is_foreign_file)
const sourcesOf = (workspace) => ({ ...Object.fromEntries(Object.entries(workspace.python).map(([path, m]) => [path, m.source])), ...workspace.cpp })

// canvas: see build/canvas.js. files: { path: text }, the reader's files. problem: problem.yaml's data (its endpoints
// and callers build main.py), or null for a design without a front door. runtime: { parseFiles, checkDesign }.
// latency: the capacity table (load/latencyTable.js). Returns { ok, stage, errors, parts, frontdoor, files,
// extraFiles, workspace, wiringFound }; `wiringFound` is what stage 2 reports, and is empty when the build failed.
// language, programs: a C++ design's code files are .cpp, and `programs` ({ file: { hash, wasm } }) holds what the
// compiler made of each part's; the runtime must know them already (runtime.addPrograms).
async function buildDesign({ canvas, files: given, problem = null, runtime, latency, seed = 0, outsideRate = null, outsideFile = null, language = 'python', programs = {} }) {
  const read = readCanvas(canvas, language)
  const files = withOutsideFile(given, read.parts, outsideFile)
  const errors = [...read.errors]
  const partFiles = new Set(read.parts.map((p) => p.file))
  for (const p of read.parts) {
    // Why a missing file fails the build: the editor always writes a part's file (21 section 4.2: never deleted), so
    // one that is missing means the upload is not what the screen showed.
    if (typeof files[p.file] !== 'string') errors.push({ kind: 'missing', verdict: 'Compile Error', file: p.file, line: null, column: null, message: `${p.file} is missing: it is the file of ${p.id} (${p.kind})` })
    // Why an error and no crash: the page compiles before every run, so this is an upload that is not what it showed
    else if (language !== 'python' && CODE_KINDS.has(p.kind) && !Object.hasOwn(programs, p.file)) errors.push({ kind: 'missing', verdict: 'Compile Error', file: p.file, line: null, column: null, message: `${p.file} has not been compiled` })
  }
  const workspace = await loadWorkspace(files, { runtime })
  errors.push(...workspace.errors)
  // Why kept apart: a file of no part is shown as "Unused" by the screen (21 section 4.2), never judged as one; a
  // .py among them may still be a helper a part imports, which the sandbox loads like any module.
  const extraFiles = Object.keys(files).filter((f) => !partFiles.has(f)).sort()
  const { frontdoor, errors: callerErrors } = frontdoorFromCanvas(problem, read.clients, entryArrows(read.parts, read.arrows))
  const result = { ok: false, stage: 'build', errors: [], parts: [], frontdoor, files: Object.fromEntries(read.parts.map((p) => [p.id, p.file])), extraFiles, workspace, wiringFound: [] }
  if (errors.length) return { ...result, errors: sortViolations(errors) }

  const parts = partSpecs(read.parts, read.arrows, workspace, programs)
  setOutsideRates(parts, outsideRate, latency)
  const checked = runtime.checkDesign({ seed, files: sourcesOf(workspace), parts, latency, frontdoor, arrows: read.arrows })
  const built = checked.build.map((v) => ({ kind: 'part', verdict: 'Compile Error', file: v.file ?? null, line: v.line ?? null, column: v.column ?? null, rule: v.rule, message: v.message }))
  if (built.length) return { ...result, parts, errors: sortViolations(built) }
  return { ...result, ok: true, parts, wiringFound: [...callerErrors, ...checked.wiring] }
}

module.exports = { buildDesign, sourcesOf, sortViolations }
