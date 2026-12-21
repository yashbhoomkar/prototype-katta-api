'use strict'
// Why this file exists: DeclaredCosts says "db.read x0.1" by ROLE and OP NAME, and capacity.yaml says "reads_per_second: 5000" by
// LIMIT NAME. Something must say which limit an op spends and how long the op takes when nothing is queued. Keeping that map in
// one data table (and out of the maths) means a new kind or op is a row here, never a change to the engine (22 section 9, O).
// Pure data, no imports: it runs in the browser and in Node alike.
//
// Every `ms` below is an ESTIMATE of an unloaded p99 (the part's own work plus the time inside the provider, network hop not
// included: the engine adds that per hop). They come from typical published figures (a managed key-value read is single-digit
// ms; an object store GET is tens of ms) and are Claude's choice, owner to confirm. Reading rule: the
// numbers are deliberately round, so a reader can check them; they are not measurements.

// Why `keyed`: a kind whose data is split by key over its units (cache nodes, table partitions) puts ONE key on ONE unit, so a hot
// key loads that unit alone (22 section 5, "per-key or per-partition limits"). A SQL or document store serves a hot row from any
// replica and writes it on its single primary anyway, so it is not keyed here.
// Why `*`: the op name a problem's hld.yaml writes is free text (`get`, `lookup`, `fetch`), and most kinds spend one limit
// whatever it is called, so `*` is the answer for every op not listed by name.
const KIND_OPS = Object.freeze({
  dns: { keyed: false, ops: { '*': { limit: 'queries_per_second', ms: 1 } } },
  waf: { keyed: false, ops: { '*': { limit: 'requests_per_second', ms: 2 } } },
  load_balancer: { keyed: false, ops: { '*': { limit: 'requests_per_second', ms: 1 } } },
  api_gateway: { keyed: false, ops: { '*': { limit: 'requests_per_second', ms: 5 } } },
  cdn: { keyed: false, ops: { '*': { limit: 'requests_per_second', ms: 10 } } },
  function: { keyed: false, ops: { '*': { limit: 'requests_per_second', ms: 20 } } },
  server: { keyed: false, ops: { '*': { limit: 'requests_per_second', ms: 10 } } },
  worker: { keyed: false, ops: { '*': { limit: 'messages_per_second', ms: 10 } } },
  // a cache's gets and sets share one operations budget per node
  cache: { keyed: true, ops: { '*': { limit: 'ops_per_second', ms: 1 } } },
  sql_database: {
    keyed: false,
    ops: { read: { limit: 'reads_per_second', ms: 8 }, write: { limit: 'writes_per_second', ms: 15 } },
  },
  key_value_store: {
    keyed: true,
    ops: { read: { limit: 'reads_per_second', ms: 8 }, write: { limit: 'writes_per_second', ms: 12 } },
  },
  document_store: {
    keyed: false,
    ops: { read: { limit: 'reads_per_second', ms: 8 }, write: { limit: 'writes_per_second', ms: 15 } },
  },
  wide_column_store: {
    keyed: true,
    ops: { read: { limit: 'reads_per_second', ms: 10 }, write: { limit: 'writes_per_second', ms: 12 } },
  },
  queue: { keyed: false, ops: { '*': { limit: 'messages_per_second', ms: 10 } } },
  pubsub: { keyed: false, ops: { '*': { limit: 'publish_messages_per_second', ms: 10 } } },
  event_stream: {
    keyed: true,
    ops: { read: { limit: 'read_records_per_second', ms: 10 }, write: { limit: 'write_records_per_second', ms: 10 } },
  },
  object_storage: {
    keyed: false,
    ops: { read: { limit: 'reads_per_second', ms: 30 }, write: { limit: 'writes_per_second', ms: 50 } },
  },
  search: { keyed: false, ops: { query: { limit: 'queries_per_second', ms: 30 } } },
})

// Why a function and not a lookup at the call site: the same answer ("this op spends this limit, takes this long, or the judge
// has no number for it") is needed by the load step and by the latency step, and `*` must be tried after the exact name.
// null means the judge does not model this op: it counts as no load and no time, and the report lists it.
function opFor(capKind, op) {
  if (!Object.hasOwn(KIND_OPS, capKind)) return null
  const { ops } = KIND_OPS[capKind]
  if (Object.hasOwn(ops, op)) return ops[op]
  return Object.hasOwn(ops, '*') ? ops['*'] : null
}

// Why a separate answer: whether a kind is keyed does not depend on the op, and the hot-key step asks it before it looks at ops
function isKeyed(capKind) {
  return Object.hasOwn(KIND_OPS, capKind) && KIND_OPS[capKind].keyed
}

module.exports = { KIND_OPS, opFor, isKeyed }
