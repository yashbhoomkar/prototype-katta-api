'use strict'
// Why this file exists: a Submit's drawing and files are a stranger's data, so their shape and size are checked here,
// before they are hashed, stored or sent to the runner. Unknown fields are dropped; a field the gate's drawing hash or the
// judge reads is never changed, only accepted or refused, so what is judged is exactly what passed the HLD gate.
// Whether the design makes sense (kinds, arrows, code) is the judge's job and comes back as Compile or Wiring Error.
const { pathError } = require('../load/workspace')
// Why the judge's own lists: Run and Submit then read the same sizes and settings (build/canvas.js says why each is safe)
const { SIZE_KEYS, CANVAS_SETTINGS } = require('../build/canvas')
const limits = require('./limits')

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
// Why absent and null are both allowed: the canvas writes either for "no zone" and "no caller"
const optionalText = (v, max) => v === undefined || v === null || (typeof v === 'string' && v.length <= max)
const isText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max

// Why the extensions of workspace.js fileKind: any other file is never read, so it has no reason to be stored
const EXTENSIONS = /\.(py|yaml|yml|sql|cql)$/
const CPP_EXTENSIONS = /\.(cpp|h|yaml|yml|sql|cql)$/

// Why scalars and short lists of text only: no setting is deeper, and nothing nested reaches the Python world
const settingValue = (v) => typeof v === 'boolean' || Number.isFinite(v) || optionalText(v, 200) ||
  (Array.isArray(v) && v.length <= 20 && v.every((x) => isText(x, 200)))

// One part -> { part } with only the fields the judge reads, or { error }
function checkPart(p, i) {
  const bad = (what) => ({ error: `part ${i + 1}: ${what}` })
  if (!isObject(p) || !isText(p.id, 64) || !isText(p.kind, 64)) return bad('needs an id and a kind of at most 64 characters')
  if (!optionalText(p.zone, 64) || !optionalText(p.caller, 64)) return bad('zone and caller must be short text')
  if (p.file !== undefined && !(isText(p.file, limits.MAX_NAME) && !pathError(p.file))) return bad('its file name is not allowed')
  const part = { id: p.id, kind: p.kind }
  for (const key of ['zone', 'caller', 'file']) if (p[key] !== undefined) part[key] = p[key]
  if (p.serves !== undefined && p.serves !== null) {
    if (!Array.isArray(p.serves) || p.serves.length > limits.MAX_SERVES || !p.serves.every((s) => isText(s, 200))) return bad('serves must be a short list of text')
    part.serves = [...p.serves]
  }
  if (p.sizes !== undefined && p.sizes !== null) {
    if (!isObject(p.sizes)) return bad('sizes must be an object')
    const given = SIZE_KEYS.filter((k) => p.sizes[k] !== undefined)
    if (!given.every((k) => Number.isInteger(p.sizes[k]) && p.sizes[k] >= 0 && p.sizes[k] <= limits.SIZE_MAX)) return bad(`a size must be a whole number from 0 to ${limits.SIZE_MAX}`)
    part.sizes = Object.fromEntries(given.map((k) => [k, p.sizes[k]]))
  }
  if (p.settings !== undefined && p.settings !== null) {
    if (!isObject(p.settings)) return bad('settings must be an object')
    const given = CANVAS_SETTINGS.filter((k) => p.settings[k] !== undefined)
    if (!given.every((k) => settingValue(p.settings[k]))) return bad('a setting must be a number, true or false, or short text')
    part.settings = Object.fromEntries(given.map((k) => [k, p.settings[k]]))
  }
  return { part }
}

// -> { canvas: { parts, arrows } } or { error }
function checkCanvas(canvas) {
  if (!isObject(canvas) || !Array.isArray(canvas.parts) || !Array.isArray(canvas.arrows)) return { error: 'the drawing must have a parts list and an arrows list' }
  if (canvas.parts.length > limits.MAX_PARTS) return { error: `the drawing has more than ${limits.MAX_PARTS} parts` }
  if (canvas.arrows.length > limits.MAX_ARROWS) return { error: `the drawing has more than ${limits.MAX_ARROWS} arrows` }
  const parts = []
  for (const [i, p] of canvas.parts.entries()) {
    const out = checkPart(p, i)
    if (out.error) return out
    parts.push(out.part)
  }
  if (!canvas.arrows.every((a) => isObject(a) && isText(a.from, 64) && isText(a.to, 64))) return { error: 'every arrow needs from and to' }
  return { canvas: { parts, arrows: canvas.arrows.map((a) => ({ from: a.from, to: a.to })) } }
}

// -> { files: { path: text } } or { error }
function checkFiles(files, language = 'python') {
  const extensions = language === 'cpp' ? CPP_EXTENSIONS : EXTENSIONS
  if (!isObject(files)) return { error: 'files must be an object of name to text' }
  const names = Object.keys(files)
  if (names.length > limits.MAX_FILES) return { error: `more than ${limits.MAX_FILES} files` }
  let total = 0
  for (const name of names) {
    // Why the name is not echoed back: it is the reader's text of any length
    if (name.length > limits.MAX_NAME || pathError(name) || !extensions.test(name)) return { error: `a file name is not allowed (${language === 'cpp' ? '.cpp, .h' : '.py'}, .yaml, .sql or .cql, inside the project)` }
    if (typeof files[name] !== 'string') return { error: 'every file must be text' }
    const bytes = Buffer.byteLength(files[name], 'utf8')
    total += bytes
    if (bytes > limits.MAX_FILE_BYTES) return { error: `a file is larger than ${limits.MAX_FILE_BYTES / 1024} KB` }
    if (total > limits.MAX_FILES_BYTES) return { error: `the files together are larger than ${limits.MAX_FILES_BYTES / 1024} KB` }
  }
  // Why fromEntries: it defines own keys, so a file named like an Object.prototype member stays a plain file
  return { files: Object.fromEntries(names.map((n) => [n, files[n]])) }
}

module.exports = { checkCanvas, checkFiles, SIZE_KEYS, CANVAS_SETTINGS }
