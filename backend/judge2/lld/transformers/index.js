// The transformers registry (23-LLD-JUDGE-PLAN.md sections 8 and 9): Transformer { id, needs?, appliesTo(test,
// problem), transform(test, { problem, settings }) -> test | [tests] | { skip: reason } }. A transformer makes a generic test
// out of a visible one and never changes it; `skip` says why it cannot be made from this one. `needs` names part kinds without which the generic test does not apply.
// Why a list of tests may come back: a fault "at the next call" is one run per place it can happen.
'use strict'

// Why frozen: the registry is shared by every suite in the process
const TRANSFORMERS = Object.freeze(Object.fromEntries([
  require('./restart'),
  require('./flush_caches'),
  require('./retry'),
  require('./duplicate_message'),
  require('./database_fault'),
  require('./cache_down'),
  require('./server_dies'),
].map((t) => [t.id, t])))

module.exports = { TRANSFORMERS }
