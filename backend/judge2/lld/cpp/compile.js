'use strict'
// Why this file exists: a design's C++ files in, one WebAssembly program per code part out, or the compiler's errors with
// the reader's own line. It only runs clang and wasm-ld; who may ask for a compile, and the cache, belong to the compile
// service (backend/compiler), and the walls around the compiler to its unit.
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFile, execFileSync } = require('node:child_process')
const { toolchain, VERSION } = require('./toolchain')
const { checkSources } = require('./check')
const { readLines, strip } = require('./lines')

const INCLUDE = path.join(__dirname, 'include')
const HARNESS = path.join(__dirname, 'harness.cpp')
// Why 20 s for the whole design and not for each file: far above any design (about a second), and one with many files that
// never end must not hold the service for minutes
const TIMEOUT_MS = 20_000
const MAX_ERRORS = 20
const MAX_MESSAGE = 500

// Why -mllvm four times: they are what Emscripten itself passes for this target; without them exceptions do not link
const TARGET = ['-target', 'wasm32-unknown-emscripten', '-mllvm', '-combiner-global-alias-analysis=false', '-mllvm', '-wasm-enable-sjlj',
  '-mllvm', '-wasm-use-legacy-eh', '-mllvm', '-disable-lsr']
const LANGUAGE = ['-std=c++20', '-fwasm-exceptions', '-O1', '-D_LIBCPP_HARDENING_MODE=_LIBCPP_HARDENING_MODE_FAST',
  '-ftemplate-depth=256', `-ferror-limit=${MAX_ERRORS}`, '-fno-caret-diagnostics', '-fno-color-diagnostics']
// The checks inside the reader's code: a mistake stops the program and names its line, and every branch is counted.
// Why no-prune: without it the compiler leaves out counters it can work out from others, and in a loop with no way out
// that is the only one, so the program would never stop
const CHECKS = ['-fsanitize=null,signed-integer-overflow,integer-divide-by-zero,return,bounds', '-fno-sanitize-recover=all',
  '-fsanitize-coverage=trace-pc-guard,no-prune',
  // Why line tables: a failed check inside the standard library is told at the reader's line (lines.js)
  '-gline-tables-only']
// Why these warnings and as errors: each is a mistake that would otherwise only show in a test, far from its line
const WARNINGS = ['-Werror=return-type', '-Werror=uninitialized']
const LINK = ['--entry=_initialize', '--stack-first', '-z', 'stack-size=262144', '--initial-memory=524288', '--max-memory=67108864',
  // Why exported: a race puts back everything that can change, and this is the one changeable value outside the memory
  // The other: where every failed check of the standard library ends (lines.js)
  '--export=__stack_pointer', '--export=katta_library_check', '-mllvm', '-wasm-enable-sjlj', '-mllvm', '-wasm-use-legacy-eh']

const sha256 = (...texts) => texts.reduce((h, t) => h.update(t).update('\0'), crypto.createHash('sha256')).digest('hex')

// Every file of our own that ends up in a program
function libraryFiles(dir = INCLUDE) {
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((e) => (e.isDirectory() ? libraryFiles(path.join(dir, e.name)) : [path.join(dir, e.name)]))
}

// What a compiled program depends on besides the reader's files. Why flags and library too: a program built with an older
// harness would talk an older language to the judge.
function libraryHash() {
  return sha256(VERSION, JSON.stringify([TARGET, LANGUAGE, CHECKS, WARNINGS, LINK]), ...[...libraryFiles(), HARNESS, path.join(__dirname, 'lines.js')].map((f) => fs.readFileSync(f, 'utf8')))
}

// The two things every compile shares, built once per library version and kept beside the compiler: the harness as an
// object, and katta.h read in advance (it cuts a compile to about half).
function prepare(tools = toolchain()) {
  // Why the folder too: a header read in advance names its files by their whole path, and two copies of this code (a new
  // release beside the old one) share one compiler
  // Why a setting: the compile service may write nowhere but into its own cache folder
  const dir = path.join(process.env.KATTA_CPP_PREPARED || path.join(tools.dir, 'prepared'), sha256(libraryHash(), INCLUDE).slice(0, 32))
  const out = { dir, harness: path.join(dir, 'harness.o'), header: path.join(dir, 'katta.pch') }
  if (fs.existsSync(dir)) return out
  const work = `${dir}.${process.pid}.part`
  fs.mkdirSync(work, { recursive: true })
  const run = (args) => execFileSync(tools.clang, [...baseFlags(tools), ...args], { env: {}, stdio: ['ignore', 'ignore', 'pipe'] })
  try {
    run(['-c', HARNESS, '-o', path.join(work, 'harness.o')])
    // Why the checks here too: a header read in advance is only taken by a compile with the same flags
    // Why no times: the folder's name already says the text is the same; a file written again must not refuse every compile
    run([...CHECKS, '-Xclang', '-fno-pch-timestamp', '-x', 'c++-header', path.join(INCLUDE, 'katta.h'), '-o', path.join(work, 'katta.pch')])
    fs.renameSync(work, dir)
  } catch (err) {
    fs.rmSync(work, { recursive: true, force: true })
    // Why allowed when it is there now: another process prepared the same version in the meantime
    if (!fs.existsSync(dir)) throw err
  }
  return out
}

const baseFlags = (tools) => [...TARGET, `--sysroot=${tools.sysroot}`, '-resource-dir', tools.resources, '-Xclang', '-iwithsysroot/include/compat',
  ...LANGUAGE, '-I', INCLUDE]

// Runs one tool until `ends` at the latest; { ok, text, timedOut }. Why no environment: nothing of ours may be read from a compile
function run(file, args, { cwd, ends, signal }) {
  return new Promise((resolve) => {
    // Why at least 1: 0 would mean no limit
    const timeout = Math.max(1, ends - Date.now())
    execFile(file, args, { cwd, env: {}, timeout, killSignal: 'SIGKILL', signal, maxBuffer: 1024 * 1024 }, (err, _out, text) => {
      // Why the clock: a compiler killed for its memory is `killed` in no other way
      resolve({ ok: !err, text, timedOut: Boolean(err) && Date.now() >= ends })
    })
  })
}

const LINE = /^(.+?):(\d+):(\d+): (fatal error|error|note): (.*)$/

// clang's text as [{ file, line, column, message }], each on a line of the reader's.
// Why the note after an error inside our header: a wrong handler is found deep in http.h, and the reader needs the line
// where they wrote it, which clang gives as "requested here".
function readErrors(text, own) {
  const found = []
  let open = null
  const close = () => {
    if (open) found.push(open.at ? { ...open.at, message: open.message } : { file: null, line: null, column: null, message: open.message })
    open = null
  }
  for (const line of text.split('\n')) {
    const m = LINE.exec(line)
    if (!m) continue
    const file = m[1].replace(/^\.\//, '')
    const at = own.has(file) ? { file, line: Number(m[2]), column: Number(m[3]) } : null
    if (m[4] === 'note') {
      if (open && !open.at && at) open.at = at
      continue
    }
    close()
    // Why the text of a static_assert alone: ours are written for the reader
    const ours = /static assertion failed.*?: (katta: .*)$/.exec(m[5])
    open = { at, message: (ours ? ours[1].slice('katta: '.length) : m[5]).slice(0, MAX_MESSAGE) }
  }
  close()
  // Why once each: a wrong type used on one line can be reported for every place that needs it
  const seen = new Set()
  return found.filter((e) => { const key = JSON.stringify(e); return !seen.has(key) && seen.add(key) }).slice(0, MAX_ERRORS)
}

// wasm-ld's text. It knows no lines, only names.
function readLinkErrors(text, partFile) {
  const at = (message) => ({ file: partFile, line: null, column: null, message })
  const out = [...text.matchAll(/undefined symbol: (.*)/g)].map((m) => at(`${m[1]} is declared but never written`))
  out.push(...[...text.matchAll(/duplicate symbol: (.*)/g)].map((m) => at(`${m[1]} is written twice`)))
  return out.length ? out : [at('the program could not be put together')]
}

// files: { path: text }, a design's .cpp and .h files; parts: the part files among them ("stock_server.cpp").
// -> { ok: true, programs: { part file: { hash, wasm (base64), lines (lines.js) } } } or { ok: false, errors: [{ file, line, column, message }], timedOut? }
// signal: an AbortSignal that ends it (the one who asked has gone); then it throws.
async function compileDesign({ files, parts, signal, timeoutMs = TIMEOUT_MS }) {
  const refused = checkSources(files)
  if (refused.length) return { ok: false, errors: refused.slice(0, MAX_ERRORS) }
  const tools = toolchain()
  const ready = prepare(tools)
  const own = new Set(Object.keys(files))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'katta-cpp-'))
  try {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(dir, name)
      // Why again, though the upload was checked: this is the place that would write outside the folder
      if (!file.startsWith(`${dir}${path.sep}`)) throw new Error('a file name leaves the folder')
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, text)
    }
    const limits = { cwd: dir, ends: Date.now() + timeoutMs, signal }
    const sources = Object.keys(files).filter((f) => f.endsWith('.cpp')).sort()
    const objects = new Map()
    const errors = []
    // Why one after another: the service gives a compile one processor
    for (const [i, source] of sources.entries()) {
      const object = path.join(dir, `${i}.o`)
      const done = await run(tools.clang, [...baseFlags(tools), ...CHECKS, ...WARNINGS, '-I', '.', '-include-pch', ready.header, '-c', source, '-o', object], limits)
      if (signal?.aborted) throw new Error('compile_aborted')
      // Why the end here: the files after it have no time left
      if (done.timedOut) return { ok: false, timedOut: true, errors: [{ file: source, line: null, column: null, message: `compiling took longer than ${timeoutMs / 1000} seconds` }] }
      if (!done.ok) errors.push(...orElse(readErrors(done.text, own), { file: source, line: null, column: null, message: 'the compiler stopped without saying why; make this file simpler' }))
      objects.set(source, object)
    }
    if (errors.length) return { ok: false, errors: errors.slice(0, MAX_ERRORS) }
    const shared = sources.filter((s) => !parts.includes(s)).map((s) => objects.get(s))
    const library = libraryHash()
    const programs = {}
    for (const part of parts) {
      const wasm = path.join(dir, 'program.wasm')
      const done = await run(tools.linker, [objects.get(part), ...shared, ready.harness, tools.startFile, `-L${tools.libraries}`,
        ...tools.libraryNames.map((l) => `-l${l}`), ...LINK, '-o', wasm], limits)
      if (signal?.aborted) throw new Error('compile_aborted')
      if (!done.ok) return { ok: false, errors: readLinkErrors(done.text, part) }
      const lines = readLines({ wasm, symbolizer: tools.symbolizer, dir, files: own })
      const bytes = strip(fs.readFileSync(wasm))
      programs[part] = { hash: sha256(library, bytes, JSON.stringify(lines)), wasm: bytes.toString('base64'), lines }
    }
    return { ok: true, programs }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const orElse = (list, item) => (list.length ? list : [item])

module.exports = { compileDesign, prepare, libraryHash, readErrors }
