'use strict'
// Why this file exists: "every cache is emptied at the peak" (H-G16): a restart or a bad deploy loses what the cache held, and every
// lookup becomes a miss that goes to the store. Only a cache can be flushed; the engine refills it at the rate hot keys are asked for.
// params: { part | role } (default: every cache, role "cache")
module.exports = {
  id: 'flush',
  apply(engine, params, at) {
    const everyCache = params.part === undefined && params.role === undefined
    // Why a quiet return: "empty every cache" on a drawing with no cache is true already (nothing to lose), not a mistake
    if (everyCache && !engine.parts.some((p) => p.role === 'cache')) return
    const target = everyCache ? { role: 'cache' } : params
    for (const id of engine.select(target)) engine.emptyCache(id, at)
  },
}
