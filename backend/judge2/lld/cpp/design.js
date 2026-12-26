'use strict'
// Why its own file: which files of a design are compiled, and which of them are parts, is asked by the API, which must not
// load the compiler's side; and the compile service must not need the judge's.
const { readCanvas, CODE_KINDS } = require('../build/canvas')
const { fileKind } = require('../load/workspace')

// A job's canvas and files as what compileDesign takes: { files: its .cpp and .h, parts: the files of its code parts }
function sourcesOf({ canvas, files }) {
  const parts = readCanvas(canvas, 'cpp').parts.filter((p) => CODE_KINDS.has(p.kind) && typeof files[p.file] === 'string').map((p) => p.file)
  return { files: Object.fromEntries(Object.entries(files).filter(([f]) => fileKind(f) === 'cpp')), parts }
}

// Compiles a whole job in this process (calibration and tests; a reader's goes to the compile service).
// Why required inside: see above
const compileCanvas = (job) => require('./compile').compileDesign(sourcesOf(job))

module.exports = { sourcesOf, compileCanvas }
