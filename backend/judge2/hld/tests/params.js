'use strict'
// Why this file exists: 22 section 8 says a test's parameters are checked when the problem loads, not in the middle of a run, so a
// typo in a hld.yaml setting or a test row fails CI and the Run screen at once, with a message that names the field, instead of
// quietly using a default and giving a wrong verdict. A kind declares its parameters as data (`paramsSchema`); this one small
// checker reads that data. It is not ajv because the judge also runs in the browser, and the checks needed are few.
//
// A parameter is { type, required?, default?, min?, exclusiveMin?, max?, integer?, enum?, of?, fields? }:
//   type 'number' | 'boolean' | 'string' | 'endpoint' (an endpoint key of the problem) | 'list' (items from `of`) | 'object' (`fields`)
// Unknown parameters are errors: a misspelt setting must not be ignored.
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// Why a function per type: each says what is wrong in the words an author uses ("a number above 0"), and the list is the one
// place that knows what the types are
function checkOne(def, value, where, ctx, problems) {
  switch (def.type) {
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return problems.push({ where, message: 'expected a number' })
      if (def.integer && !Number.isInteger(value)) return problems.push({ where, message: 'expected a whole number' })
      if (def.min !== undefined && value < def.min) return problems.push({ where, message: `expected a number from ${def.min}` })
      if (def.exclusiveMin !== undefined && !(value > def.exclusiveMin)) return problems.push({ where, message: `expected a number above ${def.exclusiveMin}` })
      if (def.max !== undefined && value > def.max) return problems.push({ where, message: `expected a number up to ${def.max}` })
      return undefined
    }
    case 'boolean':
      return typeof value === 'boolean' ? undefined : problems.push({ where, message: 'expected true or false' })
    case 'string':
      if (typeof value !== 'string' || value === '') return problems.push({ where, message: 'expected text' })
      if (def.enum && !def.enum.includes(value)) return problems.push({ where, message: `expected one of ${def.enum.join(', ')}` })
      return undefined
    case 'endpoint':
      return typeof value === 'string' && ctx.endpointKeys.includes(value) ? undefined : problems.push({ where, message: `"${value}" is not an endpoint of the problem (${ctx.endpointKeys.join(', ')})` })
    case 'list':
      if (!Array.isArray(value) || value.length === 0) return problems.push({ where, message: 'expected a non-empty list' })
      for (const [i, item] of value.entries()) if (!def.of.includes(item)) problems.push({ where: `${where}[${i}]`, message: `expected one of ${def.of.join(', ')}` })
      return undefined
    case 'object':
      if (!isObject(value)) return problems.push({ where, message: 'expected an object' })
      for (const p of checkParams(def.fields, value, ctx, where).problems) problems.push(p)
      return undefined
    default:
      throw new Error(`params: unknown parameter type "${def.type}"`)
  }
}

// Why returns problems instead of throwing: the loader collects everything wrong in every test and throws once (21 section 6.1).
// `value` is the params with defaults filled in, so a kind reads `params.multiplier` and never has to default it again.
function checkParams(schema, params, ctx, where = 'params') {
  const problems = []
  const value = {}
  const given = params ?? {}
  if (!isObject(given)) return { value, problems: [{ where, message: 'expected an object' }] }
  for (const key of Object.keys(given)) {
    if (!Object.hasOwn(schema, key)) problems.push({ where: `${where}.${key}`, message: `is not a setting of this test (expected ${Object.keys(schema).join(', ') || 'none'})` })
  }
  for (const [key, def] of Object.entries(schema)) {
    const w = `${where}.${key}`
    if (given[key] === undefined) {
      if (def.required) problems.push({ where: w, message: 'is required' })
      else if (def.default !== undefined) value[key] = structuredClone(def.default)
      continue
    }
    const before = problems.length
    checkOne(def, given[key], w, ctx, problems)
    if (problems.length === before) value[key] = def.type === 'object' ? { ...(checkParams(def.fields, given[key], ctx, w).value) } : structuredClone(given[key])
  }
  return { value, problems }
}

module.exports = { checkParams }
