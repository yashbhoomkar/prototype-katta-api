'use strict'
// Why this file exists: what the compile service does with one request: look in its cache, else run the compiler. It is
// the only place that writes the cache, so a program found there was made by our compiler from exactly these files.
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { compileDesign, libraryHash } = require('../judge2/lld/cpp/compile')

// Why 200 MB: about 700 designs, and the server's disk is small
const MAX_CACHE_BYTES = 200 * 1024 * 1024
// Why 3 MB: the programs travel to the runner in one message of at most 4 MB beside the problem's files. A design's four
// programs are about 1 MB.
const MAX_PROGRAMS_BYTES = 3 * 1024 * 1024

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isText = (v) => typeof v === 'string'

// Finished compiles, one file each, the least used deleted first.
function createCache({ dir, maxBytes = MAX_CACHE_BYTES }) {
  fs.mkdirSync(dir, { recursive: true })
  const fileOf = (key) => path.join(dir, `${key}.json`)
  const trim = () => {
    const all = fs.readdirSync(dir).map((name) => { const s = fs.statSync(path.join(dir, name)); return { name, size: s.size, used: s.mtimeMs } })
      .sort((a, b) => b.used - a.used)
    let sum = 0
    for (const { name, size } of all) {
      sum += size
      if (sum > maxBytes) fs.rmSync(path.join(dir, name), { force: true })
    }
  }
  return {
    get(key) {
      try {
        const found = JSON.parse(fs.readFileSync(fileOf(key), 'utf8'))
        // its time says when it was last used, which trim() goes by
        fs.utimesSync(fileOf(key), new Date(), new Date())
        return found
      } catch {
        // not there, or cut off by a full disk: then it is made again
        return null
      }
    },
    put(key, value) {
      // Why renamed: a reader of a half-written file would take it for a result
      const part = path.join(dir, 'new.part')
      fs.writeFileSync(part, JSON.stringify(value))
      fs.renameSync(part, fileOf(key))
      trim()
    },
  }
}

// -> run(request, { signal }) for judge/runner/server.js. request: { files: { path: text }, parts: [path], cachedOnly }.
// Resolves with compileDesign's answer and `cached`, or { missing: true } (cachedOnly, and it is not there), or { bad: true }.
function createCompileService({ cacheDir, maxBytes, compile = compileDesign, library = libraryHash() }) {
  const cache = createCache({ dir: cacheDir, maxBytes })
  return async (request, { signal } = {}) => {
    const { files, parts, cachedOnly } = request
    // Why checked though the API did: the walls of this service must not rest on another program's care
    if (!isObject(files) || !Object.values(files).every(isText) || !Array.isArray(parts) || !parts.every((p) => isText(p) && p.endsWith('.cpp') && Object.hasOwn(files, p))) return { bad: true }
    const names = Object.keys(files).sort()
    // Why the library in it: its hash holds the compiler's version, the flags, katta.h and the harness, so none of them
    // can change under a kept program
    const key = crypto.createHash('sha256').update(JSON.stringify([library, names.map((n) => [n, files[n]]), [...new Set(parts)].sort()])).digest('hex')
    const found = cache.get(key)
    if (found) return { ...found, cached: true }
    if (cachedOnly) return { missing: true }
    const made = await compile({ files, parts: [...new Set(parts)], signal })
    const size = made.ok ? Object.values(made.programs).reduce((sum, p) => sum + p.wasm.length, 0) : 0
    const answer = size > MAX_PROGRAMS_BYTES
      ? { ok: false, errors: [{ file: null, line: null, column: null, message: 'the compiled programs are too large; make the files smaller' }] }
      : made
    // Why not when it ran out of time: on a quieter server the same files may be fine
    if (!made.timedOut) cache.put(key, answer)
    return { ...answer, cached: false }
  }
}

module.exports = { createCompileService, createCache, MAX_PROGRAMS_BYTES }
