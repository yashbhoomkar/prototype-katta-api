// config: values that are code, not environment, because changing them is a reviewed decision

// the Terms and Privacy Policy version a user must accept to sign in; bump it when the text changes so everyone re-accepts
// the client sends back the version it showed, so we record what the person actually saw
const TERMS_VERSION = '2026-12-13'

// the one canonical form of FRONTEND_ORIGIN, because a browser's Origin header is always scheme://host[:port] in lower case with no
// default port and no slash, while an env value is typed by a person ('https://X.cc:443/'); new URL(...).origin applies exactly the
// browser's rules, so an upper-case host, ':443', a path or a trailing slash all collapse to the form the header will have ('/' alone fails)
// throws, without echoing the value, when it is not a usable origin: a value that does not parse, or one whose origin is the string
// 'null' (e.g. 'localhost:5173', which parses as a scheme), could never equal any real Origin and would refuse every reader
const normaliseOrigin = (value) => {
  let origin
  try {
    origin = new URL(value).origin
  } catch (err) {
    throw new Error('FRONTEND_ORIGIN is not a valid origin (expected something like https://example.com)')
  }
  if (origin === 'null') throw new Error('FRONTEND_ORIGIN is not a valid origin (expected something like https://example.com)')
  return origin
}

// several addresses may share one API (syscode moved to its own domain while the old address stays, owner 2026-12-30): FRONTEND_ORIGIN then
// lists them with commas; every one must be valid, so a typo in the second is not found only by the readers who use it
const normaliseOrigins = (value) => value.split(',').map((one) => normaliseOrigin(one.trim()))

// TRUST_PROXY comes from the environment as text, but Express reads a number as "this many proxies in front" and a string as an address list
// or a name like 'loopback'; so digits become a number, 'false' turns trust off, and anything else is passed on as is (Express rejects a bad
// value at startup, which stops the deploy instead of silently trusting the wrong thing); unset means 'loopback', nginx on the same host
// 'true' is deliberately not special: it would trust any X-Forwarded-For and let a visitor pick their own IP (and so dodge the limiter)
const parseTrustProxy = (value) => {
  if (value === undefined || value.trim() === '') return 'loopback'
  const v = value.trim()
  if (/^\d+$/.test(v)) return Number(v)
  if (v.toLowerCase() === 'false') return false
  return v
}

// AUTH_DISABLED is a per-deployment switch that makes every signed-in-only route run as one fixed test user, so the renovate deployment can be exercised
// without Google (owner decision 2026-12-21); it is NOT a secret and has no hostname check: only deploy-renovate.yml puts it in api.env
// WHY the exact value 'renovate' and not "any truthy value": a typo, '1', 'true' or a value copied from another deployment must leave sign-in on,
// so the one value that turns it off names the one deployment it is meant for; production and the prototype never set it
const AUTH_DISABLED_VALUE = 'renovate'
const resolveAuthDisabled = (env) => env.AUTH_DISABLED === AUTH_DISABLED_VALUE

// contests stay hidden until the owner's go (36-CONTEST-PLAN.md): only the exact value '1' builds them, so a typo or 'true' leaves them off
const resolveContests = (env) => env.CONTESTS === '1'

module.exports = { resolveContests, TERMS_VERSION, normaliseOrigin, normaliseOrigins, parseTrustProxy, resolveAuthDisabled, AUTH_DISABLED_VALUE }
