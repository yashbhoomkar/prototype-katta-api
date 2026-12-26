// Loads the reader's files { path: text } into a Workspace (plan section 3): Python modules, configuration per
// kind, SQL/CQL schema statements, and every error found while reading them, each with file and line.
//
// It does not import Pyodide: the PythonRuntime is passed in (plan section 10, D), so the browser and the server
// each give it their own and a test can give it a fake.
const YAML = require('yaml')
const { splitStatements } = require('./sqlStatements')

// Limits on what a reader may upload. A cap protects the parsers and the server; these are well above a real
// design (the biggest of the 12 problems has about 30 small files).
const MAX_FILES = 200
const MAX_FILE_BYTES = 256 * 1024
const MAX_TOTAL_BYTES = 2 * 1024 * 1024

// A path is a relative, forward-slash path inside the reader's project. Anything else (`..`, absolute, backslash,
// control characters) could be used to name a file outside it once a later phase writes files to disk.
function pathError(path) {
  if (typeof path !== 'string' || path === '') return 'the file name is empty'
  if (/[\\\0-\x1f]/.test(path)) return 'the file name has a backslash or control character'
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return 'the file name must be relative'
  if (path.split('/').some((part) => part === '..' || part === '.' || part === '')) return 'the file name has an empty, "." or ".." part'
  return null
}

// What kind of file a path is, from its extension. Unknown extensions are kept (they may be shown as "Unused
// files" later) but never parsed.
function fileKind(path) {
  if (path.endsWith('.py')) return 'python'
  if (path.endsWith('.yaml') || path.endsWith('.yml')) return 'yaml'
  if (path.endsWith('.sql')) return 'sql'
  if (path.endsWith('.cql')) return 'cql'
  if (path.endsWith('.cpp') || path.endsWith('.h')) return 'cpp'
  return 'other'
}

// Same module naming as the Python sandbox (`lib/util.py` -> `lib.util`), so a name clash is found here, early.
function moduleName(path) {
  let name = path.slice(0, -3)
  if (name.endsWith('/__init__')) name = name.slice(0, -'/__init__'.length)
  return name.replace(/\//g, '.')
}

// The `yaml` package puts "at line 3, column 1:" and a code excerpt into error messages; the position is already in
// our record, so only the first sentence is kept.
function shortYamlMessage(message) {
  return message.split(/ at line \d+, column \d+/)[0].split('\n')[0]
}

// Dotted path ("tables.sessions.partition_key", list items by index) -> 1-based line, for every key and list item.
// Why: the parts check the meaning of a YAML file in Python, which sees only the parsed data; this map lets a part say
// "line 4" for a setting it refuses (base.py config_line), without a second YAML parser in Python.
function yamlLines(doc, lineCounter) {
  const lines = {}
  const lineOf = (node) => (node && node.range ? lineCounter.linePos(node.range[0]).line : null)
  const walk = (node, prefix) => {
    if (YAML.isMap(node)) {
      for (const pair of node.items) {
        const key = YAML.isScalar(pair.key) ? String(pair.key.value) : String(pair.key)
        const path = prefix ? `${prefix}.${key}` : key
        const line = lineOf(pair.key)
        if (line) lines[path] = line
        walk(pair.value, path)
      }
    } else if (YAML.isSeq(node)) {
      node.items.forEach((item, i) => {
        const path = prefix ? `${prefix}.${i}` : String(i)
        const line = lineOf(item)
        if (line) lines[path] = line
        walk(item, path)
      })
    }
  }
  walk(doc.contents, '')
  return lines
}

// Parses one YAML file: its data, the line of every key (yamlLines) and the syntax errors, each with its line.
function yamlConfig(path, text) {
  const out = []
  const lineCounter = new YAML.LineCounter()
  // uniqueKeys: a duplicated key silently drops the first value in most parsers, which hides a copy-paste mistake.
  const doc = YAML.parseDocument(text, { uniqueKeys: true, lineCounter })
  for (const err of doc.errors) {
    const pos = err.linePos && err.linePos[0]
    out.push({ kind: 'yaml', verdict: 'Compile Error', file: path, line: pos ? pos.line : 1, column: pos ? pos.col : 1, message: shortYamlMessage(err.message) })
  }
  let data = null
  let lines = {}
  if (out.length === 0) {
    try {
      data = doc.toJS()
      lines = yamlLines(doc, lineCounter)
    } catch (err) { // an alias to an anchor that does not exist throws here, not in doc.errors
      out.push({ kind: 'yaml', verdict: 'Compile Error', file: path, line: 1, column: 1, message: shortYamlMessage(String(err.message)) })
    }
  }
  return { data, lines, errors: out }
}

// files: { path: text }. runtime: { parseFiles(files) } (the PythonRuntime). Returns the Workspace:
// { ok, python: {path: {moduleName, source}}, config: {path: {data, lines}}, sql: {path: {dialect, statements}},
//   cpp: {path: text}, other: [path], errors: [{ kind, verdict, file, line, column, message, rule? }] }
async function loadWorkspace(files, { runtime }) {
  const workspace = { ok: true, python: {}, config: {}, sql: {}, cpp: {}, other: [], errors: [] }
  const addError = (e) => workspace.errors.push(e)
  const paths = Object.keys(files)

  if (paths.length > MAX_FILES) addError({ kind: 'size', verdict: 'Compile Error', file: null, line: null, column: null, message: `more than ${MAX_FILES} files` })
  let total = 0
  const pythonSources = {}
  const seenModules = new Map()

  for (const path of paths.sort()) { // sorted: the same files give the same error order on every run
    const problem = pathError(path)
    if (problem) { addError({ kind: 'path', verdict: 'Compile Error', file: path, line: null, column: null, message: problem }); continue }
    const text = files[path]
    if (typeof text !== 'string') { addError({ kind: 'path', verdict: 'Compile Error', file: path, line: null, column: null, message: 'the file is not text' }); continue }
    const bytes = Buffer.byteLength(text, 'utf8')
    total += bytes
    if (bytes > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES) {
      addError({ kind: 'size', verdict: 'Compile Error', file: path, line: null, column: null, message: bytes > MAX_FILE_BYTES ? `the file is larger than ${MAX_FILE_BYTES / 1024} KiB` : `the files together are larger than ${MAX_TOTAL_BYTES / 1024 / 1024} MiB` })
      continue
    }

    const kind = fileKind(path)
    if (kind === 'python') {
      const name = moduleName(path)
      if (seenModules.has(name)) {
        addError({ kind: 'path', verdict: 'Compile Error', file: path, line: null, column: null, message: `${path} and ${seenModules.get(name)} are the same module "${name}"` })
        continue
      }
      seenModules.set(name, path)
      pythonSources[path] = text
      workspace.python[path] = { moduleName: name, source: text }
    } else if (kind === 'yaml') {
      const { data, lines, errors } = yamlConfig(path, text)
      errors.forEach(addError)
      workspace.config[path] = { data, lines }
    } else if (kind === 'sql' || kind === 'cql') {
      const { statements, errors } = splitStatements(text)
      errors.forEach((e) => addError({ kind: 'sql', verdict: 'Compile Error', file: path, ...e }))
      workspace.sql[path] = { dialect: kind, statements }
    } else if (kind === 'cpp') {
      // Why nothing is checked here: the compiler has read it already, and the judge runs what the compiler made of it
      workspace.cpp[path] = text
    } else {
      workspace.other.push(path)
    }
  }

  // One Pyodide call for every .py file: a call crosses into WebAssembly and costs more than parsing a small file.
  if (Object.keys(pythonSources).length > 0) {
    const parsed = runtime.parseFiles(pythonSources)
    for (const path of Object.keys(pythonSources)) {
      const result = parsed[path]
      if (result.syntax) {
        addError({ kind: 'compile', verdict: 'Compile Error', file: path, line: result.syntax.line, column: result.syntax.column, message: result.syntax.message })
        delete workspace.python[path] // a file that does not parse is not a module
      }
      for (const v of result.violations) {
        addError({ kind: 'rule', verdict: 'Compile Error', file: v.file, line: v.line, column: v.column, rule: v.rule, message: v.message })
      }
    }
  }

  workspace.ok = workspace.errors.length === 0
  return workspace
}

module.exports = { loadWorkspace, yamlConfig, pathError, fileKind, moduleName, MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES }
