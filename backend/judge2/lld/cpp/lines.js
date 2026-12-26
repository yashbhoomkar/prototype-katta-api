'use strict'
// Why this file exists: `v[5]` on a vector of two is stopped inside the standard library, which knows its own line but not
// the reader's. The compiler's line table does. It is far larger than the program and dies with the compile, so what the
// page needs of it is worked out here: for each place that can end in such a stop, the reader's file and line.
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')

// The function of harness.cpp that every failed check of the standard library ends in
const CHECK = 'katta_library_check'
// How far up a library function that was not inlined is followed. Why so few: the reader's own line is one or two away
const DEPTH = 3
const MAX_SITES = 4000

// Reads one LEB128 number, moving `at`
function number(bytes, at) {
  let value = 0
  let shift = 0
  let byte
  do {
    byte = bytes[at.pos++]
    value |= (byte & 0x7f) << shift
    shift += 7
  } while (byte & 0x80)
  return value >>> 0
}

// The module's sections as { id, start (of its head), body, end }
function sections(bytes) {
  const out = []
  const at = { pos: 8 }
  while (at.pos < bytes.length) {
    const start = at.pos
    const id = bytes[at.pos++]
    const size = number(bytes, at)
    out.push({ id, start, body: at.pos, end: at.pos + size })
    at.pos += size
  }
  return out
}

// The function number of an export, -1 when there is none
function exported(bytes, section, wanted) {
  const at = { pos: section.body }
  for (let left = number(bytes, at); left > 0; left--) {
    const size = number(bytes, at)
    const name = bytes.toString('utf8', at.pos, at.pos + size)
    at.pos += size
    const kind = bytes[at.pos++]
    const index = number(bytes, at)
    if (kind === 0 && name === wanted) return index
  }
  return -1
}

// Every function's [first byte, end, number]
function functions(bytes, section, imported) {
  const at = { pos: section.body }
  const out = []
  for (let i = 0, count = number(bytes, at); i < count; i++) {
    const size = number(bytes, at)
    out.push([at.pos, at.pos + size, imported + i])
    at.pos += size
  }
  return out
}

// The places that call function `index`, as [offset, the calling function]. Why by its bytes: the linker writes every
// call it fills in as `call` with a number of exactly five bytes, which nothing else in a program looks like.
function callsOf(bytes, section, all, index) {
  const wanted = Buffer.from([0x10, index & 127 | 128, index >> 7 & 127 | 128, index >> 14 & 127 | 128, index >> 21 & 127 | 128, index >>> 28])
  const out = []
  let next = 0
  for (let at = bytes.indexOf(wanted, section.body); at >= 0 && at < section.end; at = bytes.indexOf(wanted, at + wanted.length)) {
    while (all[next][1] <= at) next++
    out.push([at, all[next][2]])
  }
  return out
}

// { offset of a call: [file, line] } for the places in the reader's `files` that can end in a failed library check.
// `dir`: the folder the files were compiled in.
function readLines({ wasm, symbolizer, dir, files }) {
  const bytes = fs.readFileSync(wasm)
  const parts = sections(bytes)
  const code = parts.find((s) => s.id === 10)
  const imported = WebAssembly.Module.imports(new WebAssembly.Module(bytes)).filter((i) => i.kind === 'function').length
  const all = functions(bytes, code, imported)
  const lines = {}
  const seen = new Set()
  let wave = [exported(bytes, parts.find((s) => s.id === 7), CHECK)]
  let asked = 0
  for (let depth = 0; depth < DEPTH && wave.length; depth++) {
    const calls = wave.flatMap((index) => callsOf(bytes, code, all, index)).slice(0, MAX_SITES - asked)
    if (!calls.length) break
    asked += calls.length
    wave.forEach((index) => seen.add(index))
    // By its place in the file, which is how this tool counts a WebAssembly address
    const answer = JSON.parse(execFileSync(symbolizer, [`--obj=${wasm}`, '--inlines', '--output-style=JSON'],
      { env: {}, input: calls.map(([at]) => `0x${at.toString(16)}\n`).join(''), maxBuffer: 64 * 1024 * 1024 }).toString()
      // Why joined: for addresses it reads one by one, it writes one value per line
      .trim().split('\n').join(',').replace(/^/, '[').replace(/$/, ']'))
    const next = new Set()
    calls.forEach(([at, caller], i) => {
      // Why the first: the innermost of the reader's own, below the library functions that were inlined into it
      const own = (answer[i].Symbol || []).find((s) => s.FileName.startsWith(`${dir}/`) && files.has(s.FileName.slice(dir.length + 1)) && s.Line > 0)
      if (own) lines[at] = [own.FileName.slice(dir.length + 1), own.Line]
      else if (!seen.has(caller)) next.add(caller)
    })
    wave = [...next]
  }
  return lines
}

// The program without its line table and names. Why the offsets above stay right: only what follows the code is dropped.
function strip(bytes) {
  return Buffer.concat([bytes.subarray(0, 8), ...sections(bytes).filter((s) => s.id !== 0).map((s) => bytes.subarray(s.start, s.end))])
}

module.exports = { readLines, strip }
