// Fault `stand_in` (21-JUDGE-REWRITE.md: an outside service's behaviour is scripted by the tests): the design's outside
// service refuses calls, does not answer in time, or is out (the `stand_in` step of a test).
// Why only applyToWorld: it is a problem test's step; the engine's design re-test never scripts a provider.
'use strict'

// Why a minute: no client the judge offers waits longer by default (httpx 5 s), so the call times out, and it still ends
// within a test's steps for a reader who waits for ever
const NO_ANSWER_MS = 60_000

// What each form of the step does to one stand-in. Why `timeout` does the work: a time out tells the caller nothing, and
// the worst case is that the provider did act, which only an idempotency key makes safe to try again.
function actionsFor(part, params) {
  if (params.down !== undefined) return { part, action: params.down ? 'kill' : 'restart' }
  // Why apart: the provider does the work and the answer is lost, which only a key that stays the same makes safe
  if (params.drop !== undefined) return { part, action: 'script', args: { times: params.drop, drop: 'after' } }
  if (params.timeout !== undefined) return { part, action: 'script', args: { times: params.timeout, latency_ms: NO_ANSWER_MS } }
  return { part, action: 'script', args: { times: params.refuse, status: params.status ?? 503 } }
}

module.exports = {
  id: 'stand_in',
  // Why every outside service: a test names no part; the reader chose the names
  applyToWorld: (world, params) => world.parts.filter((p) => p.kind === 'external-service').map((p) => actionsFor(p.name, params)),
}
