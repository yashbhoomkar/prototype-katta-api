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

// Why two byte flags: a limit is written in MB a second or in Gbps, and the demand must be in the same unit (`megabytes`,
// `gigabits`). A `*bytes` op is the second limit of a call that moves data (costs/ adds the row); it has no time of its own.
const NET = Object.freeze({ limit: 'network_gbps', ms: 0, gigabits: true })
// Why `keyed`: a kind whose data is split by key over its units (cache nodes, table partitions) puts ONE key on ONE unit, so a hot
// key loads that unit alone (22 section 5, "per-key or per-partition limits"). A SQL or document store serves a hot row from any
// replica and writes it on its single primary anyway, so it is not keyed here.
// Why `unitBytes`: these two kinds' capacity is defined per request unit of a fixed size (capacity.yaml: 3,000 reads/s of up to
// 4 KB and 1,000 writes/s of up to 1 KB per partition), so one op on a bigger item spends several (21 section 13, row 73). No other
// kind has it: their numbers are per request (object storage, queues, event streams, whose MB/s limits are separate) or worked
// out from CPU time for small items (SQL, document store, cache), so no provider says how an item's size is charged.
// Why `sharedNodeBudget`: a SQL or document node is one machine that does reads, writes and word searches, and every replica
// replays every write, so these limits are shares of ONE node's time and are added up (engine/steady.js shareNode). Key-value and
// wide-column tables sell read and write capacity apart, so they do not have it. A search node has it too: searches and
// indexing use the same CPU.
// Why `*`: the op name a problem's hld.yaml writes is free text (`get`, `lookup`, `fetch`), and most kinds spend one limit
// whatever it is called, so `*` is the answer for every op not listed by name.
const KIND_OPS = Object.freeze({
  dns: { keyed: false, ops: { '*': { limit: 'queries_per_second', ms: 1 } } },
  waf: { keyed: false, ops: { '*': { limit: 'requests_per_second', ms: 2 } } },
  // Why a `bytes` op: a balancer node also moves only so many bytes a second, the same second limit the LLD judge checks
  load_balancer: { keyed: false, ops: { '*': { limit: 'requests_per_second', ms: 1 }, bytes: { limit: 'throughput_mb_s', ms: 0, megabytes: true } } },
  api_gateway: { keyed: false, ops: { '*': { limit: 'requests_per_second', ms: 5 } } },
  // Why no `bytes`: bandwidth per distribution is an account quota that providers raise on request (AWS default 150 Gbps,
  // adjustable), so it does not tell a good design from a bad one
  cdn: { keyed: false, ops: { '*': { limit: 'requests_per_second', ms: 10 } } },
  function: { keyed: false, ops: { '*': { limit: 'requests_per_second', ms: 20 } } },
  // Why `bytes` on server and worker: each copy has one network card, whatever its request rate
  server: { keyed: false, ops: { '*': { limit: 'requests_per_second', ms: 10 }, bytes: NET } },
  worker: { keyed: false, ops: { '*': { limit: 'messages_per_second', ms: 10 }, bytes: NET } },
  // a cache's gets and sets share one operations budget per node
  // Why `bytes`: a node's network is full long before its operations are when the values are big
  cache: { keyed: true, ops: { '*': { limit: 'ops_per_second', ms: 1 }, bytes: NET } },
  sql_database: {
    keyed: false,
    sharedNodeBudget: true,
    // Why query and index here too: a SQL or document database can search words with its own index, so a problem's search may
    // be answered by it (hld.yaml `or: [db]`). A key-value or wide-column table cannot, so they have neither.
    ops: {
      read: { limit: 'reads_per_second', ms: 8 }, write: { limit: 'writes_per_second', ms: 15 },
      query: { limit: 'search_queries_per_second', ms: 30 }, index: { limit: 'writes_per_second', ms: 15 },
    },
  },
  key_value_store: {
    keyed: true,
    ops: { read: { limit: 'reads_per_second', ms: 8, unitBytes: 4096 }, write: { limit: 'writes_per_second', ms: 12, unitBytes: 1024 } },
  },
  document_store: {
    keyed: false,
    // Why: the same one machine as a SQL node
    sharedNodeBudget: true,
    ops: {
      read: { limit: 'reads_per_second', ms: 8 }, write: { limit: 'writes_per_second', ms: 15 },
      query: { limit: 'search_queries_per_second', ms: 30 }, index: { limit: 'writes_per_second', ms: 15 },
    },
  },
  wide_column_store: {
    keyed: true,
    ops: { read: { limit: 'reads_per_second', ms: 10, unitBytes: 4096 }, write: { limit: 'writes_per_second', ms: 12, unitBytes: 1024 } },
  },
  queue: { keyed: false, ops: { '*': { limit: 'messages_per_second', ms: 10 } } },
  pubsub: { keyed: false, ops: { '*': { limit: 'publish_messages_per_second', ms: 10 } } },
  event_stream: {
    keyed: true,
    // Why the byte ops: a partition takes 1 MB/s in and gives 2 MB/s out (read is shared by all consumers), so big records
    // fill it long before 1,000 records a second do
    ops: {
      read: { limit: 'read_records_per_second', ms: 10 }, write: { limit: 'write_records_per_second', ms: 10 },
      read_bytes: { limit: 'read_mb_per_second', ms: 0, megabytes: true }, write_bytes: { limit: 'write_mb_per_second', ms: 0, megabytes: true },
    },
  },
  object_storage: {
    keyed: false,
    ops: { read: { limit: 'reads_per_second', ms: 30 }, write: { limit: 'writes_per_second', ms: 50 } },
  },
  // Why `read` too: a row may let a search engine or a database answer (hld.yaml `or: [db]`), and a table has no `query`
  // Why a limit of its own for `index`, in one shared budget: adding a document takes far less CPU than a search, but on the
  // same node
  search: { keyed: false, sharedNodeBudget: true, ops: { query: { limit: 'queries_per_second', ms: 30 }, read: { limit: 'queries_per_second', ms: 30 }, index: { limit: 'documents_indexed_per_second', ms: 30 } } },
  // Why `*`: the only work a scheduler does is start runs, whatever the row calls it
  scheduler: { keyed: false, ops: { '*': { limit: 'invocations_per_second', ms: 10 } } },
  // one push to the gateway, to one connection or to a group
  realtime_gateway: { keyed: false, ops: { '*': { limit: 'outbound_messages_per_second', ms: 5 } } },
  // Why no `*`: each channel has its own rate, so an op that names none is reported as not modelled rather than guessed
  notification: {
    keyed: false,
    ops: { push: { limit: 'push_per_second', ms: 10 }, email: { limit: 'emails_per_second', ms: 10 }, sms: { limit: 'sms_per_second', ms: 10 } },
  },
  // Why the times: the LLD judge's study for the same blocks (lld/capacity.yaml), which marks them as estimates
  identity: {
    keyed: false,
    ops: { sign_up: { limit: 'sign_ups_per_second', ms: 50 }, sign_in: { limit: 'sign_ins_per_second', ms: 50 }, read: { limit: 'user_reads_per_second', ms: 50 } },
  },
  secrets: { keyed: false, ops: { read: { limit: 'reads_per_second', ms: 50 }, write: { limit: 'writes_per_second', ms: 50 } } },
  ml_model: { keyed: false, ops: { '*': { limit: 'requests_per_second', ms: 2500 } } },
  monitoring: { keyed: false, ops: { metric: { limit: 'metric_calls_per_second', ms: 50 }, log: { limit: 'log_calls_per_second', ms: 50 } } },
  data_warehouse: {
    keyed: false,
    ops: { read: { limit: 'queries_per_second', ms: 1000 }, query: { limit: 'queries_per_second', ms: 1000 }, write: { limit: 'loads_per_second', ms: 1000 } },
  },
  data_pipeline: { keyed: false, ops: { '*': { limit: 'records_per_second', ms: 1 } } },
  // the call that starts a run; its steps go on after the request
  workflow: { keyed: false, ops: { '*': { limit: 'starts_per_second', ms: 50 } } },
  // the times are the figures of the LLD judge's study for the same block, rounded up to a whole millisecond
  graph_database: { keyed: false, ops: { read: { limit: 'reads_per_second', ms: 10 }, write: { limit: 'writes_per_second', ms: 20 } } },
  time_series_database: {
    keyed: false,
    ops: { read: { limit: 'queries_per_second', ms: 5 }, query: { limit: 'queries_per_second', ms: 5 }, write: { limit: 'points_per_second', ms: 5 } },
  },
  vector_database: {
    keyed: false,
    ops: { read: { limit: 'queries_per_second', ms: 100 }, query: { limit: 'queries_per_second', ms: 100 }, write: { limit: 'vectors_written_per_second', ms: 10 } },
  },
  file_storage: { keyed: false, ops: { read: { limit: 'reads_per_second', ms: 1 }, write: { limit: 'writes_per_second', ms: 3 } } },
  // the loaded averages of etcd's benchmark, the only figures for a busy cluster
  coordination: { keyed: false, ops: { read: { limit: 'reads_per_second', ms: 6 }, write: { limit: 'writes_per_second', ms: 22 } } },
})

// Why a time of its own for a call to an outside service: it is not a part the engine sizes (no limit, no queue), but a request
// that waits for it waits that long, so without a time the speed test could not tell "send before answering" from "answer, then
// send". 500 ms is a cautious p99 for a push or payment call: Google's guide to scaling Firebase Cloud Messaging treats a
// 95th percentile above 500 ms as a sign to roll back (https://firebase.google.com/docs/cloud-messaging/scale-fcm, read
// 2026-12-23). An ESTIMATE like the others, owner to confirm.
const EXTERNAL_MS = 500

// Why a function and not a lookup at the call site: the same answer ("this op spends this limit, takes this long, or the judge
// has no number for it") is needed by the load step and by the latency step, and `*` must be tried after the exact name.
// null means the judge does not model this op: it counts as no load and no time, and the report lists it.
function opFor(capKind, op) {
  if (!Object.hasOwn(KIND_OPS, capKind)) return null
  const { ops } = KIND_OPS[capKind]
  if (Object.hasOwn(ops, op)) return ops[op]
  return Object.hasOwn(ops, '*') ? ops['*'] : null
}

// Why here, beside the table that holds the sizes: what one op on an item of `bytes` spends of its limit. A provider bills a part
// of a unit as a whole one, so it rounds up; a row with no size, or a kind charged per request, spends 1 (as before row 73).
function unitsFor(capKind, op, bytes) {
  const entry = opFor(capKind, op)
  // Why no rounding: a limit in MB a second is spent by the bytes themselves
  if (entry?.megabytes) return (bytes ?? 0) / 1e6
  // Why 125e6: 1 Gbps is 1,000 Mbit/s, which is 125 MB a second
  if (entry?.gigabits) return (bytes ?? 0) / 125e6
  const unitBytes = entry?.unitBytes
  return bytes && unitBytes ? Math.ceil(bytes / unitBytes) : 1
}

// Why a separate answer: whether a kind is keyed does not depend on the op, and the hot-key step asks it before it looks at ops
function isKeyed(capKind) {
  return Object.hasOwn(KIND_OPS, capKind) && KIND_OPS[capKind].keyed
}

// Why asked here: both engines must add up the limits of the same kinds, and the kinds are data in the table above
function sharesNode(capKind) {
  return Object.hasOwn(KIND_OPS, capKind) && KIND_OPS[capKind].sharedNodeBudget === true
}

module.exports = { KIND_OPS, EXTERNAL_MS, opFor, isKeyed, unitsFor, sharesNode }
