// Small helpers every check shares: captures in parameters, and "the same value" for JSON.
// Why one file: each check is its own file (23 section 10, S), but all of them must read "$a" and compare bodies the
// same way, or two checks could disagree about one response.

// Why the tests' own capture syntax: a parameter "$a" means the value a step captured (tests.schema.json), "$$x" is
// the literal "$x".
const VAR_RE = /^\$([a-z_][a-z0-9_]*)$/

// `value` with every "$name" replaced from `bindings`; a name never captured stays undefined, which a check reports.
function resolve(value, bindings) {
  if (typeof value === 'string') {
    if (value.startsWith('$$')) return value.slice(1)
    const m = VAR_RE.exec(value)
    return m ? bindings[m[1]] : value
  }
  if (Array.isArray(value)) return value.map((v) => resolve(v, bindings))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v, bindings)]))
  return value
}

// A canonical JSON text: keys sorted, so two bodies with the same fields in another order are the same value.
// Why text: one comparison for every JSON value, and the text is also what a failure message shows.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`
  return value === undefined ? 'undefined' : JSON.stringify(value)
}

// Why through canonical(): one definition of "same" for expects and checks alike
const sameValue = (a, b) => canonical(a) === canonical(b)

// A response's status is a success: the given one, or any 2xx when none is given.
// Why 2xx by default: a check does not know the endpoint; a test that means one success status names it.
const isSuccess = (response, status) => !!response && (status === undefined ? response.status >= 200 && response.status < 300 : response.status === status)

module.exports = { VAR_RE, resolve, canonical, sameValue, isSuccess }
