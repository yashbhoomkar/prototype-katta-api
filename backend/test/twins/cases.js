// Shared by the recorder and the test, so both read the same cases and shape long values the same way.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const PRODUCTS = ['redis', 'postgres']

// Why sorted: the same order in every run, whatever the file system gives.
const caseFiles = (product) => fs.readdirSync(path.join(__dirname, product))
  .filter((f) => f.endsWith('.json') && !f.endsWith('.recorded.json')).sort()
  .map((f) => path.join(__dirname, product, f))

// Why names must be unique: differences.yaml points at a case by its name alone.
function loadCases(product) {
  const all = caseFiles(product).flatMap((file) => JSON.parse(fs.readFileSync(file, 'utf8')).map((c) => ({ ...c, file })))
  const names = new Set(all.map((c) => c.name))
  if (names.size !== all.length) throw new Error(`two ${product} cases share a name`)
  return all
}

const recordedPath = (file) => file.replace(/\.json$/, '.recorded.json')

// Why a digest for long text: a 1 MB value must be compared, not stored in the recording.
function shorten(value) {
  if (typeof value === 'string' && value.length > 200) {
    return { long: value.length, sha: crypto.createHash('sha1').update(value).digest('hex').slice(0, 12) }
  }
  if (Array.isArray(value)) return value.map(shorten)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shorten(v)]))
  return value
}

module.exports = { PRODUCTS, caseFiles, loadCases, recordedPath, shorten }
