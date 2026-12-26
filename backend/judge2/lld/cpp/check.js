'use strict'
// Why this file exists: what a C++ file may not write, told in a sentence before the compiler runs. It is for clear
// messages only. The wall against reading files is the compile unit's empty file system: a macro can hide any of these
// from a text check, and then the compiler simply finds nothing there.

// The standard headers a design may include. Why a list of what is allowed: a new header of a new compiler is then refused
// until somebody has looked at it.
const HEADERS = new Set(['algorithm', 'any', 'array', 'bit', 'bitset', 'cassert', 'cctype', 'cfloat', 'charconv', 'chrono', 'climits', 'cmath',
  'compare', 'complex', 'concepts', 'cstddef', 'cstdint', 'cstdio', 'cstdlib', 'cstring', 'ctime', 'deque', 'exception', 'expected', 'format',
  'forward_list', 'functional', 'initializer_list', 'iomanip', 'ios', 'iostream', 'istream', 'iterator', 'limits', 'list', 'map', 'memory',
  'new', 'numbers', 'numeric', 'optional', 'ostream', 'queue', 'random', 'ranges', 'ratio', 'regex', 'set', 'source_location', 'span', 'sstream',
  'stack', 'stdexcept', 'streambuf', 'string', 'string_view', 'system_error', 'tuple', 'type_traits', 'typeindex', 'typeinfo',
  'unordered_map', 'unordered_set', 'utility', 'variant', 'vector', 'version'])

// Why a sentence of their own: a reader reaches for these on purpose, and the reason is part of the lesson
const LOCKS = 'a lock in memory does nothing between two copies of a server; let the store decide, with a transaction or a conditional write'
const REFUSED = Object.freeze({
  mutex: LOCKS, shared_mutex: LOCKS, atomic: LOCKS, condition_variable: LOCKS, semaphore: LOCKS,
  thread: 'a request runs on one thread here; work that takes long belongs in a queue and a worker',
  future: 'a request runs on one thread here; work that takes long belongs in a queue and a worker',
  fstream: 'a server has no files here; keep data in a part of your drawing',
  filesystem: 'a server has no files here; keep data in a part of your drawing',
})

// The words that would reach around the judge's own checks
const WORDS = [
  [/#\s*embed\b/, '#embed is not available'],
  [/\b__has_(include|embed)\b/, '__has_include is not available'],
  [/\b(asm|__asm|__asm__)\b/, 'assembler is not available'],
  [/\b(import_module|import_name|export_name|no_sanitize|disable_sanitizer_instrumentation)\b/, 'this attribute is not available'],
]

// Why so strict: a name goes to the compiler as an argument, where "-o..." is an option and "@..." a file of options
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/

// The text with comments, strings and character constants blanked, line for line. Why: "fork (" in a comment is no call.
function codeOnly(text) {
  const blank = (found) => found.replace(/[^\n]/g, ' ')
  return text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|R"([^\s()\\]{0,16})\([\s\S]*?\)\1"|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])+'/g, blank)
}

// files: { path: text } of one design's .cpp and .h. -> [{ file, line, column, message }]
function checkSources(files) {
  const strange = Object.keys(files).find((f) => !NAME.test(f))
  if (strange !== undefined) return [{ file: strange, line: null, column: null, message: "a C++ file's name has only letters, digits, '_', '-' and '.', and starts with a letter, a digit or '_'" }]
  const found = []
  const own = new Set(Object.keys(files))
  for (const [file, text] of Object.entries(files)) {
    const code = codeOnly(text).split('\n')
    const written = text.split('\n')
    const add = (i, message, column = 1) => found.push({ file, line: i + 1, column, message })
    code.forEach((line, i) => {
      for (const [word, message] of WORDS) {
        const at = line.search(word)
        if (at >= 0) add(i, message, at + 1)
      }
      if (!/^\s*#\s*(include|import)\b/.test(line)) return
      // Why from the written line: the name of a "..." include was blanked with the other strings
      const include = /^\s*#\s*(?:include|import)\s*(?:<([^>]+)>|"([^"]+)")/.exec(written[i])
      if (!include) return add(i, 'write the name of the file, as in #include <vector>')
      const name = include[1] || include[2]
      if (name === 'katta.h' || HEADERS.has(name)) return
      // Why both: an own file is named from the design's folder or from the folder of the file that includes it
      const beside = file.includes('/') ? `${file.slice(0, file.lastIndexOf('/') + 1)}${name}` : name
      if (include[2] && (own.has(name) || own.has(beside))) return
      add(i, REFUSED[name] ? `<${name}> is not available: ${REFUSED[name]}` : `${JSON.stringify(name)} is neither a file of yours nor a header you can use here`)
    })
  }
  return found
}

module.exports = { checkSources, HEADERS, REFUSED }
