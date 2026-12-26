// The canvas as the LLD judge reads it (plan section 3, DesignGraph): the parts, their files (21 section 4.1: one file
// per part), the arrows, the specs the Python world is built from, and where each caller enters (main.py, section 5).
//
// The canvas is the HLD drawing ({ parts: [{ id, kind, name, zone, sizes, serves, caller }], arrows: [{ from, to }] })
// plus `component`, optional: the drawing part's own component id (its `kind` on the drawing, which the hash covers),
// plus two optional fields per part that the drawing hash never reads (gates/hldPassed.js): `file`, the file name the
// part got when it was added (21 section 4.2: a rename keeps it), and `settings`, the kind's canvas settings that have
// no file (24-FORMATS.md: a function's timeout_seconds and trigger, a worker's source, a stream's partitions).
// Decided by Claude, owner to confirm: a part's name in code and in other parts' files is its `id`, which never
// changes, so code that names a part keeps working when its label is edited.

// Why 'client': the callers' apps, drawn on the canvas, are main.py (D7); they have no file of the reader's.
const CLIENT_KIND = 'client'
// Why these kinds: their file is app code run for the part (21 section 4.1); every other kind is configuration.
const CODE_KINDS = new Set(['server', 'function', 'worker', 'data-pipeline'])
// Why: a SQL schema is .sql and a wide-column one .cql (24-FORMATS.md Decision 6); every other configuration is YAML.
const SCHEMA_EXTENSIONS = Object.freeze({ 'data-warehouse': '.sql', 'sql-database': '.sql', 'wide-column-database': '.cql' })

// Why these sizes only: they are the ones the HLD gate's hash covers (gates/hldPassed.js SIZE_KEYS, listed here because
// the browser bundle cannot load that module; a test compares the two), so capacity is what passed Submit for HLD.
const SIZE_KEYS = Object.freeze(['copies', 'replicas', 'nodes', 'shards'])
// The canvas settings the judge reads. The hash covers none of them, so each must buy no capacity the HLD judge did not see:
const CANVAS_SETTINGS = Object.freeze([
  // which queue or stream a worker or function reads: wiring refuses it without an arrow, and the arrows are hashed
  'source',
  // how a function is started: a label the simulator only checks; the arrows and `source` decide what really runs it
  'trigger',
  // a cut-off within the service's own maximum: it can only stop a run, and wiring holds it to the queue's timeout
  'timeout_seconds',
  // who is let in: a key or a secret admits or refuses a request and changes no rate, size or latency
  'api_key', 'api_keys', 'jwt_secret',
])
// Why dropped, not refused: everything else (batch size, concurrency, warm copies, partitions, a firewall's target) then
// takes its default, or the value the hashed drawing gives it (partSpecs, engine/design.js)
const only = (given, keys) => (isObject(given) ? Object.fromEntries(keys.filter((k) => given[k] !== undefined).map((k) => [k, given[k]])) : {})

// Why its own test: arrays and null are objects to typeof, and neither is a part or a canvas
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
// Why a finding with no file: a canvas mistake is on the drawing, not in a file, and the screen shows it on top
const canvasError = (message) => ({ kind: 'canvas', verdict: 'Compile Error', file: null, line: null, column: null, message })

// The languages of a design's code files. Why the default is Python: a canvas and a job from before C++ say nothing
// The kinds of part a program can be (cpp/include/katta/http.h setup and on_message)
const CPP_KINDS = new Set(['server', 'worker'])
const LANGUAGES = Object.freeze({ python: '.py', cpp: '.cpp' })

// Why: the extension says how the file is read (workspace.js fileKind), so it follows from the part's kind
function fileExtension(kind, language = 'python') {
  return CODE_KINDS.has(kind) ? LANGUAGES[language] : SCHEMA_EXTENSIONS[kind] || '.yaml'
}

// Why made safe (21 section 4.2): the file name is also a Python module name, so only lower-case letters, digits and
// '_' are kept, and a leading digit gets a prefix, as `import 2db` would not parse.
function safeName(id) {
  const name = String(id).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'part'
  return /^[0-9]/.test(name) ? `p_${name}` : name
}

// Why the part's own `file` first: the file keeps the name it got when the part was added (21 section 4.2)
const partFile = (part, language) => (typeof part.file === 'string' && part.file ? part.file : `${safeName(part.id)}${fileExtension(part.kind, language)}`)

// Reads the canvas: { parts (not clients), clients, arrows, errors }. Why every problem is collected, not thrown: the
// reader fixes them on the canvas, and seeing them all at once saves a round trip per mistake.
function readCanvas(canvas, language = 'python') {
  const errors = []
  if (!isObject(canvas) || !Array.isArray(canvas.parts) || !Array.isArray(canvas.arrows)) {
    return { parts: [], clients: [], arrows: [], errors: [canvasError('the canvas must hold parts and arrows')] }
  }
  const parts = []
  const clients = []
  const ids = new Set()
  const files = new Map()
  canvas.parts.forEach((p, i) => {
    if (!isObject(p) || typeof p.id !== 'string' || !p.id || typeof p.kind !== 'string' || !p.kind) {
      errors.push(canvasError(`part ${i + 1} needs an id and a kind`))
      return
    }
    if (ids.has(p.id)) { errors.push(canvasError(`two parts have the id ${JSON.stringify(p.id)}`)); return }
    ids.add(p.id)
    if (p.kind === CLIENT_KIND) { clients.push({ id: p.id, caller: p.caller ?? null }); return }
    // Why said on the canvas: without it the reader would get a compiler's error about a file that can never work
    if (language === 'cpp' && CODE_KINDS.has(p.kind) && !CPP_KINDS.has(p.kind)) {
      errors.push(canvasError(`${p.id} is a ${p.kind}, which cannot be written in C++ yet; use a server or a worker, or write this design in Python`))
      return
    }
    const file = partFile(p, language)
    if (!file.endsWith(fileExtension(p.kind, language))) {
      errors.push(canvasError(`${p.id} is a ${p.kind}, so its file ends in ${fileExtension(p.kind, language)}, not ${JSON.stringify(file)}`))
      return
    }
    // Why refused: two parts sharing a file would each be built from the other's settings or code
    if (files.has(file)) { errors.push(canvasError(`${p.id} and ${files.get(file)} have the same file ${file}`)); return }
    files.set(file, p.id)
    // Why the zone: the re-test loses each zone in turn (L-G15), and a part placed in one goes with it
    const zone = typeof p.zone === 'string' && p.zone ? { zone: p.zone } : {}
    // Why optional: the drawing's component id ("azure.blob-storage") says which cloud a part is, which only the cloud
    // libraries ask (runtime/katta/cloud); a host that does not send it gets no such check
    const component = typeof p.component === 'string' && p.component ? { component: p.component } : {}
    parts.push({ id: p.id, kind: p.kind, file, sizes: only(p.sizes, SIZE_KEYS), settings: only(p.settings, CANVAS_SETTINGS), ...zone, ...component })
  })
  const arrows = []
  for (const a of canvas.arrows) {
    if (!isObject(a) || !ids.has(a.from) || !ids.has(a.to)) {
      errors.push(canvasError(`an arrow ${JSON.stringify(a)} does not join two parts of the canvas`))
      continue
    }
    arrows.push({ from: a.from, to: a.to })
  }
  return { parts, clients, arrows, errors }
}

// The spec of each part for the Python world (katta/world.py _build_parts): its name, kind and file, its canvas
// settings and sizes, what its file holds, and the parts it has arrows to (front.py _check_target holds routing
// rules, DNS records and a firewall's target to them).
// programs: { file: { hash, wasm } }, the compiled programs of a C++ design (cpp/compile.js).
function partSpecs(parts, arrows, workspace, programs = {}) {
  const outgoing = new Map(parts.map((p) => [p.id, []]))
  for (const a of arrows) if (outgoing.has(a.from)) outgoing.get(a.from).push(a.to)
  return parts.map((p) => {
    // Why settings first: the fields the judge sets itself must win over a setting of the same name
    const spec = { ...p.settings, name: p.id, kind: p.kind, file: p.file, arrows: [...new Set(outgoing.get(p.id))].sort() }
    // Why copies on its own: it is the one size a simulator reads (server and worker copies). The rest (shards, nodes,
    // replicas) are for the meter and the engine, which read `sizes` (21 section 4.2)
    spec.sizes = p.sizes
    if (p.zone) spec.zone = p.zone
    if (p.component) spec.component = p.component
    if (p.sizes.copies !== undefined) spec.copies = p.sizes.copies
    // Why from the shards: a stream's partitions are its shards, and the shards are what the HLD drawing gives
    if (p.kind === 'event-stream' && p.sizes.shards !== undefined) spec.partitions = p.sizes.shards
    if (workspace.config[p.file]) Object.assign(spec, { config: workspace.config[p.file].data, lines: workspace.config[p.file].lines })
    // Why only its hash: the program itself lies in foreign/host.js, and a spec is text for every world that is built
    if (Object.hasOwn(programs, p.file)) spec.program = programs[p.file].hash
    if (workspace.sql[p.file]) spec.statements = workspace.sql[p.file].statements
    return spec
  })
}

// The arrows a caller can enter the design by. Why not to a realtime gateway: that arrow is the app's open socket, which
// receives pushes; its requests go by its other arrow.
function entryArrows(parts, arrows) {
  const sockets = new Set(parts.filter((p) => (p.kind || p.block) === 'realtime-gateway').map((p) => p.id))
  return sockets.size ? arrows.filter((a) => !sockets.has(a.to)) : arrows
}

// main.py's input (frontdoor/mainpy.py): the description's endpoints and, for each caller, the one part its app's
// arrow enters. Returns { frontdoor, errors }; the errors are wiring findings (stage 2) on main.py.
// Why a caller with no arrow is left out: main.py reports it with its own words and line ("caller 'x' has no arrow").
function frontdoorFromCanvas(problem, clients, arrows) {
  if (!problem || !Array.isArray(problem.endpoints)) return { frontdoor: null, errors: [] }
  const callers = {}
  const errors = []
  for (const c of clients) {
    if (!c.caller) continue
    const enters = [...new Set(arrows.filter((a) => a.from === c.id).map((a) => a.to))].sort()
    if (enters.length > 1) {
      errors.push({ file: 'main.py', line: 1, column: 0, rule: 'frontdoor', message: `the app ${c.id} (caller ${JSON.stringify(c.caller)}) has arrows to ${enters.join(', ')}; a caller enters your design at one part, so keep one arrow` })
    } else if (enters.length === 1 && !callers[c.caller]) {
      callers[c.caller] = { enter: enters[0] }
    }
  }
  return { frontdoor: { endpoints: problem.endpoints, callers, caller_names: problem.callers || {} }, errors }
}

module.exports = { entryArrows, SIZE_KEYS, CANVAS_SETTINGS, readCanvas, partSpecs, frontdoorFromCanvas, partFile, safeName, fileExtension, LANGUAGES, CLIENT_KIND, CODE_KINDS }
