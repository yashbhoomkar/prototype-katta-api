// Builds the latency table the Python runtime needs from capacity.yaml (23-LLD-JUDGE-PLAN.md section 5).
// Why in JavaScript: the runtime must not read files (the same Python runs in the browser, where there are none), so
// the host loads the numbers and passes them in when it builds a World.
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')
const { SERVICES } = require('../engine/services')

const CAPACITY_FILE = path.join(__dirname, '..', 'capacity.yaml')

// The client-side timeouts and the refused-connection cost are not in capacity.yaml (they are a client's own settings,
// not what a unit can do), so they are named here once, where a reader of the table will look.
// Why 5 s: psycopg has no statement timeout by default; managed PostgreSQL commonly sets one of seconds, and the
// failure the tests need ("a slow database is cancelled") must happen within a short simulated time.
// Why 1 s: redis-py's default socket timeout is none; production clients set one of about a second, which is also
// the point where a slow cache starts to hurt a request more than a database read would.
// Why 1 ms: a refused connection on a reachable host answers at once (one round trip, not a timeout).
// Why 60 s: botocore's default read_timeout; DynamoDB code rarely changes it, so a slow table waits that long.
// Why 5 s (document): pymongo has no socket timeout by default; production clients set socketTimeoutMS of seconds, and
// a "slow database" test must end in NetworkTimeout within a short simulated time (the same reasoning as SQL above).
// Why 30 s: pymongo's default serverSelectionTimeoutMS, how long a call waits before saying no server is reachable.
// Why 5 s and 2 s (wide-column): Cassandra's default read_request_timeout and write_request_timeout; the replicas'
// timeouts end a slow request before the driver's own 10 s timeout, as in production.
const SQL_STATEMENT_TIMEOUT_MS = 5000
const CACHE_SOCKET_TIMEOUT_MS = 1000
const KV_READ_TIMEOUT_MS = 60000
const DOCS_SOCKET_TIMEOUT_MS = 5000
const DOCS_SERVER_SELECTION_TIMEOUT_MS = 30000
const CQL_READ_TIMEOUT_MS = 5000
const CQL_WRITE_TIMEOUT_MS = 2000
// Why 60 s (object storage): the S3 client is botocore too, with the same default read_timeout as the key-value store.
// Why 10 s (search): opensearch-py's default `timeout=10` per request, which readers rarely change.
const SEARCH_TIMEOUT_MS = 10000
const REFUSED_MS = 1
// Why 256 KiB (queue and pub/sub): 24-FORMATS.md part B Decision 3, the lowest message limit the main clouds all pass
// (capacity.yaml keeps SQS's own 1 MiB for reference). Why 1 MiB (event stream): Decision 8, Event Hubs Standard.
// These are judge rules, not capacity, so they are named here beside the clients' own settings.
const MESSAGE_MAX_BYTES = 256 * 1024
const STREAM_RECORD_MAX_BYTES = 1024 * 1024
// Why 60 s and 30 s (event stream): kafka-python's max_block_ms (how long send() waits for a topic's metadata) and
// request_timeout_ms (how long any request to the cluster waits), both its defaults.
const KAFKA_MAX_BLOCK_MS = 60000
const KAFKA_REQUEST_TIMEOUT_MS = 30000

// Reads one numeric leaf (`value`) from the parsed document; throws with the path when it is missing, because a typo
// in this file would otherwise silently give a part zero latency.
function leaf(data, kind, group, key) {
  const node = data.kinds?.[kind]?.[group]?.[key]
  if (!node || typeof node.value !== 'number') throw new Error(`capacity.yaml: kinds.${kind}.latency.${key} is missing or not a number`)
  return node.value
}

// Why old_read_ms on the SQL, key-value, document and wide-column kinds: how far behind a read that may be old is, under the `lag` fault
// { 'sql-database': { read_ms, write_ms, old_read_ms, timeout_ms, refused_ms }, cache: { op_ms, timeout_ms, refused_ms }, and the
// key-value, document and wide-column kinds with their read and write numbers and their clients' timeouts }
// Typical values (not p99): a trace shows what a normal call costs; tail latency is the engine's concern (L10).
function latencyTableFrom(data) {
  return {
    'sql-database': {
      read_ms: leaf(data, 'sql-database', 'latency', 'point_read_typical_ms'),
      write_ms: leaf(data, 'sql-database', 'latency', 'write_commit_typical_ms'),
      old_read_ms: leaf(data, 'sql-database', 'latency', 'old_read_ms'),
      timeout_ms: SQL_STATEMENT_TIMEOUT_MS,
      refused_ms: REFUSED_MS,
    },
    cache: {
      op_ms: leaf(data, 'cache', 'latency', 'round_trip_typical_ms'),
      // Why here: the meter's hit-ratio model needs what one node can hold, and this table is how capacity numbers
      // reach it in the browser, which reads no files
      node_usable_bytes: Math.round(data.kinds.cache.unit.size.memory_gib.value * 1024 ** 3 * (1 - leaf(data, 'cache', 'limits', 'reserved_memory_percent') / 100)),
      timeout_ms: CACHE_SOCKET_TIMEOUT_MS,
      refused_ms: REFUSED_MS,
    },
    'key-value-store': {
      read_ms: leaf(data, 'key-value-store', 'latency', 'read_typical_ms'),
      write_ms: leaf(data, 'key-value-store', 'latency', 'write_typical_ms'),
      old_read_ms: leaf(data, 'key-value-store', 'latency', 'old_read_ms'),
      timeout_ms: KV_READ_TIMEOUT_MS,
      refused_ms: REFUSED_MS,
    },
    'document-database': {
      read_ms: leaf(data, 'document-database', 'latency', 'read_typical_ms'),
      write_ms: leaf(data, 'document-database', 'latency', 'write_typical_ms'),
      old_read_ms: leaf(data, 'document-database', 'latency', 'old_read_ms'),
      timeout_ms: DOCS_SOCKET_TIMEOUT_MS,
      server_selection_ms: DOCS_SERVER_SELECTION_TIMEOUT_MS,
      // Why: one dropped call (the fail_next fault) answers at once, unlike a database with no server to be found
      refused_ms: REFUSED_MS,
    },
    'wide-column-database': {
      read_ms: leaf(data, 'wide-column-database', 'latency', 'point_read_typical_ms'),
      write_ms: leaf(data, 'wide-column-database', 'latency', 'write_typical_ms'),
      old_read_ms: leaf(data, 'wide-column-database', 'latency', 'old_read_ms'),
      read_timeout_ms: CQL_READ_TIMEOUT_MS,
      write_timeout_ms: CQL_WRITE_TIMEOUT_MS,
      refused_ms: REFUSED_MS,
    },
    // Why one number for reads and writes: S3 publishes a median for any small-object request (tens of ms), not a
    // split; both fields exist so the meter can price them apart later without touching the part.
    'object-storage': {
      read_ms: leaf(data, 'object-storage', 'latency', 'small_object_median_ms'),
      write_ms: leaf(data, 'object-storage', 'latency', 'small_object_median_ms'),
      timeout_ms: KV_READ_TIMEOUT_MS,
      refused_ms: REFUSED_MS,
    },
    // Why refresh_ms here: the default refresh interval (how long until a write is searchable) is a capacity number,
    // so an index file that sets none takes it from capacity.yaml, not from Python.
    'search-engine': {
      read_ms: leaf(data, 'search-engine', 'latency', 'search_typical_ms'),
      write_ms: leaf(data, 'search-engine', 'latency', 'index_typical_ms'),
      refresh_ms: leaf(data, 'search-engine', 'latency', 'index_to_searchable_s') * 1000,
      timeout_ms: SEARCH_TIMEOUT_MS,
      refused_ms: REFUSED_MS,
    },
    // Why the API limits (batch size, long-poll maximum, in-flight cap, default visibility, retention cap) come from
    // capacity.yaml too: they are published numbers with sources there, and the simulator must enforce the same ones.
    // The client is botocore, so its read timeout is the same as the key-value store's.
    queue: {
      send_ms: leaf(data, 'queue', 'latency', 'send_typical_ms'),
      receive_ms: leaf(data, 'queue', 'latency', 'receive_typical_ms'),
      long_poll_max_s: leaf(data, 'queue', 'latency', 'long_poll_wait_max_s'),
      in_flight_max: leaf(data, 'queue', 'concurrency', 'in_flight_max'),
      receive_batch_max: leaf(data, 'queue', 'concurrency', 'receive_batch_max'),
      visibility_default_s: leaf(data, 'queue', 'concurrency', 'visibility_timeout_default_s'),
      retention_max_s: leaf(data, 'queue', 'limits', 'retention_max_s'),
      message_max_bytes: MESSAGE_MAX_BYTES,
      timeout_ms: KV_READ_TIMEOUT_MS,
      refused_ms: REFUSED_MS,
    },
    // Why delivery_ms: a queue subscriber sees a published message after this delay, on the simulated clock.
    pubsub: {
      publish_ms: leaf(data, 'pubsub', 'latency', 'publish_call_ms'),
      delivery_ms: leaf(data, 'pubsub', 'latency', 'publish_to_delivery_ms'),
      message_max_bytes: MESSAGE_MAX_BYTES,
      timeout_ms: KV_READ_TIMEOUT_MS,
      refused_ms: REFUSED_MS,
    },
    // Why propagation_ms: a consumer sees a record this long after its append (a poll right after a send finds none).
    'event-stream': {
      append_ms: leaf(data, 'event-stream', 'latency', 'append_call_ms'),
      fetch_ms: leaf(data, 'event-stream', 'latency', 'fetch_call_ms'),
      propagation_ms: leaf(data, 'event-stream', 'latency', 'propagation_ms'),
      record_max_bytes: STREAM_RECORD_MAX_BYTES,
      max_block_ms: KAFKA_MAX_BLOCK_MS,
      request_timeout_ms: KAFKA_REQUEST_TIMEOUT_MS,
    },
  }
}

// L4d: the front parts (24-FORMATS.md Part C). Every number is read from capacity.yaml; the only constants are the
// refused-connection cost above and the Route 53 probe wait below.
// Why 6 s: a Route 53 HTTP check must connect within 4 s and get a status within 2 s more (health-check page, unverified
// numbers; 24 Decision 16 lists Route 53's check values for a second source pass).
const DNS_PROBE_TIMEOUT_MS = 6000

// Adds the front kinds to a table built by latencyTableFrom. Why a separate function: the other phases append their
// kinds to latencyTableFrom, and a block of our own keeps the merge of the two trees trivial.
function frontLatency(data) {
  return {
    // Why request_overhead_cpu_ms: the framework's own cost per request; the handler's work adds its own hops.
    server: { request_ms: leaf(data, 'server', 'throughput', 'request_overhead_cpu_ms'), refused_ms: REFUSED_MS },
    'load-balancer': { added_ms: leaf(data, 'load-balancer', 'latency', 'added_typical_ms'), refused_ms: REFUSED_MS },
    'api-gateway': {
      added_ms: leaf(data, 'api-gateway', 'latency', 'added_typical_ms'),
      payload_max_bytes: leaf(data, 'api-gateway', 'limits', 'payload_max_mb') * 1024 * 1024,
      refused_ms: REFUSED_MS,
    },
    cdn: {
      edge_ms: leaf(data, 'cdn', 'latency', 'edge_hit_ms'),
      origin_timeout_ms: leaf(data, 'cdn', 'latency', 'origin_response_timeout_s') * 1000,
      refused_ms: REFUSED_MS,
    },
    waf: { added_ms: leaf(data, 'waf', 'latency', 'added_typical_ms'), refused_ms: REFUSED_MS },
    dns: {
      uncached_ms: leaf(data, 'dns', 'latency', 'uncached_answer_ms'),
      // Why the fast interval as the default: 24 section 19.5's default check runs every 10 s.
      health_interval_s: leaf(data, 'dns', 'latency', 'health_check_interval_fast_s'),
      failure_threshold: leaf(data, 'dns', 'latency', 'health_check_failure_threshold'),
      probe_timeout_ms: DNS_PROBE_TIMEOUT_MS,
    },
    'external-service': {
      typical_ms: leaf(data, 'external-service', 'latency', 'typical_ms'),
      rate_limit_per_s: leaf(data, 'external-service', 'throughput', 'default_rate_limit_per_s'),
      refused_ms: REFUSED_MS,
    },
  }
}

// L4c part 2: the worker. Why its own function: parallel phases (function, scheduler) add their kinds beside it, so each
// adds a block and a line instead of editing a shared one. Why only these two numbers: the handler's own calls are
// priced by the parts they reach; queue_calls_ms and replace_copy_s are the engine's (L10), not the simulator's.
function workerLatency(data) {
  return {
    worker: {
      per_message_ms: leaf(data, 'worker', 'throughput', 'per_message_cpu_overhead_ms'),
      batch_max: leaf(data, 'worker', 'concurrency', 'messages_in_flight_per_copy'),
    },
  }
}

// L4c part 2: the function kind (24-FORMATS.md section 12). Every number but the idle gap is read from capacity.yaml.
// Why 10 minutes (Decided by Claude, owner to confirm): capacity.yaml has no idle-reclaim figure because AWS publishes
// none; an idle Lambda environment is commonly observed to be reclaimed after 5 to 15 minutes (unverified), and the
// middle of that range lets a test make a function cold with one "advance 15 min" step while back-to-back calls stay warm.
const FUNCTION_IDLE_GAP_MS = 600000

// Adds the function kind. Why its own function: like frontLatency, a block of our own keeps parallel merges trivial.
function functionLatency(data) {
  return {
    function: {
      invoke_ms: leaf(data, 'function', 'latency', 'invoke_overhead_ms'),
      cold_start_ms: leaf(data, 'function', 'latency', 'cold_start_ms'),
      idle_gap_ms: FUNCTION_IDLE_GAP_MS,
      // Why the limits too: the simulator refuses a timeout or a concurrency cap the platform itself would refuse.
      timeout_max_s: leaf(data, 'function', 'limits', 'timeout_max_s'),
      concurrency_max: leaf(data, 'function', 'concurrency', 'account_concurrency_default'),
      refused_ms: REFUSED_MS,
    },
  }
}

// L4c part 2: the scheduler (24-FORMATS.md section 13). Why only these two numbers: the finest interval a schedule may
// use, and how long an attempt may stay unreported before it counts as failed (Cloud Scheduler's attempt deadline).
// The fire delay is not used (13.2: the judge fires exactly on time) and the fire rate is the engine's (L10).
// Why a block of its own: like frontLatency, so parallel phases appending kinds merge without touching each other.
function schedulerLatency(data) {
  return {
    scheduler: {
      min_interval_s: leaf(data, 'scheduler', 'latency', 'min_interval_s'),
      attempt_deadline_s: leaf(data, 'scheduler', 'limits', 'attempt_deadline_default_s'),
    },
  }
}

// Why a table: each managed kind of L16b adds its own row, and the loader stays as it is
const MANAGED = {}

// L16b: realtime-gateway
MANAGED['realtime-gateway'] = (data) => ({ send_ms: leaf(data, 'realtime-gateway', 'latency', 'send_ms'), connections_per_unit: data.kinds['realtime-gateway'].unit.size.connections.value, messages_per_s: leaf(data, 'realtime-gateway', 'throughput', 'messages_per_s'), message_max_bytes: leaf(data, 'realtime-gateway', 'limits', 'message_max_kb') * 1024 })

// L16b: notification
MANAGED['notification'] = (data) => ({ send_ms: leaf(data, 'notification', 'latency', 'send_ms'), batch_max: leaf(data, 'notification', 'limits', 'batch_max'), per_s: { push: leaf(data, 'notification', 'throughput', 'push_per_s'), email: leaf(data, 'notification', 'throughput', 'email_per_s'), sms: leaf(data, 'notification', 'throughput', 'sms_per_s') } })

// L16b: workflow
MANAGED['workflow'] = (data) => ({ call_ms: leaf(data, 'workflow', 'latency', 'call_ms'), starts_per_s: leaf(data, 'workflow', 'throughput', 'starts_per_s'), history_max: leaf(data, 'workflow', 'limits', 'history_max'), payload_max_bytes: leaf(data, 'workflow', 'limits', 'payload_max_kib') * 1024 })

// L16b: vector-database
MANAGED['vector-database'] = (data) => ({ query_ms: leaf(data, 'vector-database', 'latency', 'query_ms'), read_ms: leaf(data, 'vector-database', 'latency', 'read_ms'), write_ms: leaf(data, 'vector-database', 'latency', 'write_ms'), compare_ms: leaf(data, 'vector-database', 'latency', 'compare_ms'), dimension_max: leaf(data, 'vector-database', 'limits', 'dimension_max'), upsert_max: leaf(data, 'vector-database', 'limits', 'upsert_max'), get_max: leaf(data, 'vector-database', 'limits', 'get_max'), top_k_max: leaf(data, 'vector-database', 'limits', 'top_k_max'), metadata_max_bytes: leaf(data, 'vector-database', 'limits', 'metadata_max_kb') * 1024 })

// L16b: time-series-database
MANAGED['time-series-database'] = (data) => ({ read_ms: leaf(data, 'time-series-database', 'latency', 'read_ms'), write_ms: leaf(data, 'time-series-database', 'latency', 'write_ms'), batch_max: leaf(data, 'time-series-database', 'limits', 'batch_max') })

// L16b: graph-database
MANAGED['graph-database'] = (data) => ({ read_ms: leaf(data, 'graph-database', 'latency', 'read_ms'), write_ms: leaf(data, 'graph-database', 'latency', 'write_ms') })

// L16b: file-storage
MANAGED['file-storage'] = (data) => ({ read_ms: leaf(data, 'file-storage', 'latency', 'read_ms'), write_ms: leaf(data, 'file-storage', 'latency', 'write_ms'), name_max_bytes: leaf(data, 'file-storage', 'limits', 'name_max_bytes'), locks_max: leaf(data, 'file-storage', 'limits', 'locks_max') })
MANAGED.identity = (data) => ({ call_ms: leaf(data, 'identity', 'latency', 'call_ms'), password_min: leaf(data, 'identity', 'limits', 'password_min') })
MANAGED.secrets = (data) => ({ call_ms: leaf(data, 'secrets', 'latency', 'call_ms'), reads_per_s: leaf(data, 'secrets', 'throughput', 'reads_per_s'), value_max: leaf(data, 'secrets', 'limits', 'value_max_bytes'), versions_max: leaf(data, 'secrets', 'limits', 'versions_max') })
MANAGED['ml-model'] = (data) => ({ first_token_ms: leaf(data, 'ml-model', 'latency', 'first_token_ms'), ms_per_output_token: leaf(data, 'ml-model', 'latency', 'ms_per_output_token'), tokens_per_min: leaf(data, 'ml-model', 'limits', 'tokens_per_min'), requests_per_min: leaf(data, 'ml-model', 'limits', 'requests_per_min'), chars_per_token: leaf(data, 'ml-model', 'limits', 'chars_per_token') })
MANAGED.monitoring = (data) => ({ call_ms: leaf(data, 'monitoring', 'latency', 'call_ms'), log_lines_kept: leaf(data, 'monitoring', 'limits', 'log_lines_kept') })
MANAGED['data-warehouse'] = (data) => ({ query_ms: leaf(data, 'data-warehouse', 'latency', 'query_ms'), load_ms: leaf(data, 'data-warehouse', 'latency', 'load_ms'), scan_bytes_per_s: leaf(data, 'data-warehouse', 'latency', 'scan_bytes_per_s') })
MANAGED['data-pipeline'] = (data) => ({ per_message_ms: leaf(data, 'data-pipeline', 'throughput', 'per_record_cpu_ms'), batch_max: leaf(data, 'data-pipeline', 'limits', 'records_in_flight') })

// L16b: coordination-service
MANAGED['coordination-service'] = (data) => ({ read_ms: leaf(data, 'coordination-service', 'latency', 'read_ms'), write_ms: leaf(data, 'coordination-service', 'latency', 'write_ms'), failover_ms: leaf(data, 'coordination-service', 'latency', 'failover_s') * 1000, request_max_bytes: leaf(data, 'coordination-service', 'limits', 'request_max_mib') * 1024 * 1024, storage_max_bytes: leaf(data, 'coordination-service', 'limits', 'storage_max_gib') * 1024 ** 3 })

// The whole table from one parsed document
function tableFrom(data) {
  const table = { ...latencyTableFrom(data), ...frontLatency(data) }
  // Why its own line: see workerLatency
  Object.assign(table, workerLatency(data))
  // Why a line of its own: parallel phases each add their kinds on a separate line, so merges stay clean.
  Object.assign(table, functionLatency(data))
  Object.assign(table, schedulerLatency(data))
  for (const [kind, of] of Object.entries(MANAGED)) table[kind] = of(data)
  return table
}

// Why apart: the sizes below are judge rules for a kind (above), which a named service's own published limit replaces
const SIZE_RULES = Object.freeze({
  message_max_kib: (kib) => ({ message_max_bytes: kib * 1024 }),
  record_max_mib: (mib) => ({ record_max_bytes: mib * 1024 * 1024 }),
  integration_timeout_s: (s) => ({ integration_timeout_max_s: s }),
})

// { component id: { kind, numbers } }, for the services whose numbers the Python world uses (katta/world.py)
function serviceTables(data, table) {
  const out = {}
  for (const [id, { kind, numbers, table: own }] of SERVICES) {
    if (!table[kind]) continue
    const entry = tableFrom({ ...data, kinds: { ...data.kinds, [kind]: own } })[kind]
    for (const [key, rule] of Object.entries(SIZE_RULES)) if (numbers[key] !== undefined) Object.assign(entry, rule(numbers[key]))
    // Why Google only: its gateways take 30 and 32 MB; other clouds' parts keep the size they are judged with today
    if (id.startsWith('gcp.') && numbers.payload_max_mb !== undefined) entry.payload_max_bytes = numbers.payload_max_mb * 1024 * 1024
    // Why only what differs: the table goes to every world that is built
    if (JSON.stringify(entry) !== JSON.stringify(table[kind])) out[id] = { kind, numbers: entry }
  }
  return out
}

// Loads capacity.yaml once per process and returns the table; pass the result to `runInWorld({ latency })`.
let cached = null
function loadLatencyTable() {
  if (!cached) {
    const data = YAML.parse(fs.readFileSync(CAPACITY_FILE, 'utf8'))
    const table = tableFrom(data)
    cached = { ...table, services: serviceTables(data, table) }
  }
  return cached
}

module.exports = {
  loadLatencyTable, latencyTableFrom, SQL_STATEMENT_TIMEOUT_MS, CACHE_SOCKET_TIMEOUT_MS, KV_READ_TIMEOUT_MS,
  DOCS_SOCKET_TIMEOUT_MS, DOCS_SERVER_SELECTION_TIMEOUT_MS, CQL_READ_TIMEOUT_MS, CQL_WRITE_TIMEOUT_MS, SEARCH_TIMEOUT_MS,
  REFUSED_MS, MESSAGE_MAX_BYTES, STREAM_RECORD_MAX_BYTES, KAFKA_MAX_BLOCK_MS, KAFKA_REQUEST_TIMEOUT_MS,
}
module.exports.frontLatency = frontLatency
module.exports.workerLatency = workerLatency
module.exports.schedulerLatency = schedulerLatency
module.exports.DNS_PROBE_TIMEOUT_MS = DNS_PROBE_TIMEOUT_MS
module.exports.functionLatency = functionLatency
module.exports.FUNCTION_IDLE_GAP_MS = FUNCTION_IDLE_GAP_MS
