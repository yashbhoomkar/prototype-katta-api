// Shared helpers for the LLD runtime tests: one Pyodide per test file (the runtime is cached per process) and small
// wrappers that make a test read as "run this reader code, look at the trace".
const { getPythonRuntime } = require('../judge2/lld/env/pyodideNode')
const { loadLatencyTable } = require('../judge2/lld/load/latencyTable')
const { splitStatements } = require('../judge2/lld/load/sqlStatements')
const { yamlConfig } = require('../judge2/lld/load/workspace')

// Runs one function of one reader module in a fresh world and returns its trace (plus the whole result).
async function runOne(code, fn = 'handle', { seed = 1, args = [], kwargs = {}, extraFiles = {} } = {}) {
  const runtime = await getPythonRuntime()
  const result = runtime.runInWorld({
    seed,
    files: { 'app.py': code, ...extraFiles },
    calls: [{ module: 'app', function: fn, args, kwargs }],
  })
  return { result, trace: result.traces[0] || null }
}

// The static-check violations of reader code, without running anything.
async function violationsOf(code) {
  const runtime = await getPythonRuntime()
  const parsed = runtime.parseFiles({ 'app.py': code })
  return parsed['app.py'].violations
}

// Runs reader code that talks to parts (L4): `parts` are built from the problem's files, `latency` is the capacity.yaml
// table loaded here (the Python runtime never reads files), `calls` default to one `app.handle()`.
async function runWorld({ code, parts = [], calls = [{ module: 'app', function: 'handle' }], seed = 1, latency = loadLatencyTable(), extraFiles = {} }) {
  const runtime = await getPythonRuntime()
  const result = runtime.runInWorld({ seed, files: { 'app.py': code, ...extraFiles }, parts, latency, calls })
  return { result, traces: result.traces, trace: result.traces[0] || null }
}

// A SQL part from the text of its `<name>.sql`, split the way the real loader splits it (statements with line numbers).
const sqlPart = (name, schemaText) => ({ name, kind: 'sql-database', file: `${name}.sql`, statements: splitStatements(schemaText).statements })
// A cache part from the parsed `<name>.yaml` settings.
const cachePart = (name, config = {}) => ({ name, kind: 'cache', file: `${name}.yaml`, config })

// A part whose `<name>.yaml` is parsed the way the real loader parses it: data plus the line of every key, so a refusal
// can name its line. Throws on a YAML syntax error (the loader reports those; a part test should never hit one).
function yamlPart(kind, name, text) {
  const { data, lines, errors } = yamlConfig(`${name}.yaml`, text)
  if (errors.length) throw new Error(`bad YAML in test: ${errors[0].message}`)
  return { name, kind, file: `${name}.yaml`, config: data, lines }
}
const kvPart = (name, text) => yamlPart('key-value-store', name, text)
const docsPart = (name, text) => yamlPart('document-database', name, text)
const blobPart = (name, text) => yamlPart('object-storage', name, text)
const searchPart = (name, text) => yamlPart('search-engine', name, text)
// L16b: managed services
const realtimePart = (name, text = '') => yamlPart('realtime-gateway', name, text)
const notificationPart = (name, text = '') => yamlPart('notification', name, text)
const workflowPart = (name, text) => yamlPart('workflow', name, text)
const vectorPart = (name, text = '') => yamlPart('vector-database', name, text)
// Why: the coordination service takes no settings; its members are a canvas size the test sets
const coordinationPart = (name, members, text = '') => ({ ...yamlPart('coordination-service', name, text), ...(members ? { sizes: { nodes: members } } : {}) })
const timeseriesPart = (name, text = '') => yamlPart('time-series-database', name, text)
const graphPart = (name, text = '') => yamlPart('graph-database', name, text)
const filesPart = (name, text = '') => yamlPart('file-storage', name, text)
const identityPart = (name, text = '') => yamlPart('identity', name, text)
const secretsPart = (name, text = '') => yamlPart('secrets', name, text)
const mlPart = (name, text = '') => yamlPart('ml-model', name, text)
const monitoringPart = (name, text = '') => yamlPart('monitoring', name, text)
const warehousePart = (name, text) => ({ ...sqlPart(name, text), kind: 'data-warehouse' })
// L16b: a pipeline's source is a canvas setting, as a worker's
const pipelinePart = (name, source, more = {}) => ({ name, kind: 'data-pipeline', file: `${name}.py`, source, ...more })
// L4c: messaging parts. A stream's partition count is a canvas setting, passed beside its file.
const queuePart = (name, text) => yamlPart('queue', name, text)
const topicPart = (name, text) => yamlPart('pubsub', name, text)
const streamPart = (name, text, partitions = 1) => ({ ...yamlPart('event-stream', name, text), partitions })
// A wide-column part from the text of its `<name>.cql`, split like a .sql file (Decision 6: real CQL, CREATE TABLE only).
const cqlPart = (name, text) => ({ name, kind: 'wide-column-database', file: `${name}.cql`, statements: splitStatements(text).statements })

module.exports = { runOne, violationsOf, pipelinePart, warehousePart, monitoringPart, mlPart, secretsPart, identityPart, yamlPart, filesPart, graphPart, timeseriesPart, vectorPart, getPythonRuntime, runWorld, sqlPart, cachePart, kvPart, docsPart, cqlPart, blobPart, searchPart, realtimePart, notificationPart, workflowPart, queuePart, topicPart, streamPart, loadLatencyTable, coordinationPart }

// ---- L4d: the front parts, driven directly with a fake network ---------------------------------------------------
// Why a trusted harness (evalTrusted) and a fake network: L4d builds the simulators and the interface they forward
// through; the world's request path is L6. `Sim` mimics World.call_part (clock carry included), `FakeNet` implements
// Network over the parts of one Sim, so a load balancer in front of a real ServerPart behaves as it will in the world.
const FRONT_PRELUDE = `
import json
from katta.clock import Clock
from katta.rand import Rand
from katta.parts.base import PartEnv, Request, CallContext, PartConfigError
from katta.parts.registry import part_class
from katta.parts.http_types import (HttpRequest, Response, JSONResponse, RedirectResponse, HTTPException, Headers,
    TransportSignal, ConnectRefused, NoAnswer, ConnectionClosed, NameNotFound)
from katta.parts.front import Network
import katta.parts

class FakeNet(Network):
    def __init__(self, sim):
        self.sim = sim
    def send(self, part, request, timeout_ms=None, copy=None):
        if part not in self.sim.parts:
            raise ConnectRefused(part)
        return self.sim.call(part, request, timeout_ms, copy)
    def probe(self, part, copy, path, timeout_ms):
        p = self.sim.parts.get(part)
        if p is None:
            return None
        if hasattr(p, "probe"):
            return p.probe(copy, path, timeout_ms)
        return None if p.down else 200
    def check_token(self, part, token):
        p = self.sim.parts.get(part)
        if p is None or p.kind != "identity":
            return NotImplemented
        try:
            return p.check_token(token)
        except Exception:
            return None
    def copies(self, part):
        p = self.sim.parts.get(part)
        return 0 if p is None else len(p.copies) if hasattr(p, "copies") else 1

class Sim:
    def __init__(self, seed=1):
        self.clock = Clock()
        self.rand = Rand(seed)
        self.parts = {}
        self.carry = 0
    def add(self, kind, name, config=None, lines=None, **spec):
        sp = {"name": name, "kind": kind, "config": config, "lines": lines or {}}
        sp.update(spec)
        part = part_class(kind)(name, sp, PartEnv(self.clock, self.rand, LAT[kind], None, None))
        self.parts[name] = part
        return part
    def wire(self):
        for p in self.parts.values():
            if hasattr(p, "wire"):
                p.wire(FakeNet(self))
        return self
    def tick(self):
        for p in self.parts.values():
            if hasattr(p, "tick"):
                p.tick(self.clock.now_ms)
    def advance(self, ms):
        self.clock.advance(ms)
        self.tick()
    def call(self, name, req, timeout_ms=None, copy=None, op="HTTP"):
        ctx = CallContext(self.clock, self.rand)
        kw = {"timeout_ms": timeout_ms}
        if copy is not None:
            kw["copy"] = copy
        try:
            return self.parts[name].handle(Request(op, (req,), kw), ctx)
        finally:
            self.carry += ctx.latency_us
            ms, self.carry = divmod(self.carry, 1000)
            if ms:
                self.clock.advance(ms)
    def send(self, name, method, path, timeout_ms=None, copy=None, **kw):
        """[status, headers, body] or the name of the transport signal the caller would get."""
        try:
            r = self.call(name, HttpRequest(method, path, **kw), timeout_ms, copy)
        except TransportSignal as s:
            return type(s).__name__
        return show(r)

def show(r):
    try:
        body = r.json() if r.body else None
    except ValueError:
        body = r.text
    return [r.status_code, r.headers.to_dict(), body]

def refusal(kind, name, f, **spec):
    try:
        Sim().add(kind, name, **f, **spec)
        return None
    except PartConfigError as e:
        return [e.line, e.message]
`

// Runs `code` after the prelude, with `files` ({name: yamlText}) parsed as the loader parses them into FILES[name]
// ({config, lines}), and returns the last expression as JSON.
async function front(code, files = {}, latency = loadLatencyTable()) {
  const runtime = await getPythonRuntime()
  const parsed = {}
  for (const [name, text] of Object.entries(files)) {
    const { data, lines, errors } = yamlConfig(`${name}.yaml`, text)
    if (errors.length) throw new Error(`bad YAML in test: ${errors[0].message}`)
    parsed[name] = { config: data, lines }
  }
  const head = `LAT = json.loads(${JSON.stringify(JSON.stringify(latency))})\nFILES = json.loads(${JSON.stringify(JSON.stringify(parsed))})\n`
  return runtime.evalTrusted(FRONT_PRELUDE.replace('import katta.parts\n', 'import katta.parts\n' + head) + code)
}
// An outside service part for runWorld (the http client's end-to-end tests).
const outsidePart = (name, text) => yamlPart('external-service', name, text)

Object.assign(module.exports, { front, outsidePart })
