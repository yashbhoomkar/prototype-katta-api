// What one part of each kind is to the engine: how its canvas sizes make units, what one unit does a second, how long a
// call takes, and what happens when a unit dies (23 section 6). Every number comes from capacity.yaml.
// Why one table of data: a new component kind is one entry here, and the steady load and the timeline never change.
'use strict'

const { num: baseNum, numOfService } = require('./numbers')
const { SERVICES, serviceOf, UNLIMITED } = require('./services')

// Why at least 1: a size the canvas leaves out, or sets to nonsense, means one of the thing
const size = (v, otherwise = 1) => (Number.isInteger(v) && v >= 1 ? v : otherwise)

// Why stateless apart from data: any unit of a stateless part can serve any request
const stateless = (field, min = 1) => (sizes) => ({ groups: 1, perGroup: Math.max(min, size(sizes[field], min)) })
// Why groups and replicas: a key lives on one shard, and only that shard's units can serve it (row 79)
const sharded = (...fields) => (sizes) => ({ groups: size(fields.map((f) => sizes[f]).find(Boolean)), perGroup: 1 + size(sizes.replicas, 0) })
// Why the shards first: a wide-column or search part's "nodes" box on the canvas is sent as `shards`, which is what the HLD
// judge counted when it accepted the drawing; `nodes` is read for a drawing written by hand
const slices = (sizes) => size(sizes.shards ?? sizes.nodes)
// Why no replicas: capacity.yaml says a replication factor adds no capacity beyond N nodes, and the HLD judge counts shards
const columnNodes = (sizes) => ({ groups: 1, perGroup: slices(sizes) })
// Why nodes are every copy of every shard: each is a machine that holds data, can die and is paid for (HLD units_from
// search_units). Why a share of a node's rate: a search costs one shard-search on every shard and a document is written
// to every copy of its shard (capacity.yaml), so all nodes together search `copies` x and index `shards` x one node's rate
const searchNodes = (sizes) => {
  const shards = slices(sizes)
  const copies = 1 + size(sizes.replicas, 0)
  return { groups: 1, perGroup: shards * copies, copies, share: { read: 1 / shards, write: 1 / copies } }
}
// Why one: a managed service spread over the region has no unit the reader sizes or loses
const regional = () => ({ groups: 1, perGroup: 1 })

// Why by name: the trace names the client call, and reads can use replicas while writes cannot
const readsAre = (pattern) => (operation) => (pattern.test(operation) ? 'read' : 'write')
const one = () => 'all'

// Why apart from the pool: a statement in a transaction, and a FOR UPDATE, use the primary's write capacity, but take
// only a round trip each; the wait for the log flush is the COMMIT's (meter/sqlPricing.js names them)
const NO_COMMIT = / (in transaction|FOR UPDATE)$/
const timeOf = (model, operation, field) => model[field][model.timeAs?.(operation) ?? model.pool(operation)] ?? model[field].all

// Why two shapes: a part has one number for every call, or one for reads and one for writes
const same = (value) => ({ read: value, write: value, all: value })
const split = (read, write) => ({ read, write })
// Why send_batch counts as push: the call does not say its channels, and push is what is sent in bulk
const NOTIFY_POOL = { send_email: 'email', send_mail: 'email', send_sms: 'sms' }

const IDENTITY_POOL = { sign_up: 'signup', initiate_auth: 'auth', get_user: 'read' }

// Every kind's model from one set of numbers. Why a function: a cloud service has numbers of its own (services.yaml),
// and its model is the same shape built from them
function modelsFrom(num) {
  // A managed kind that is one rate and one latency
  // Why `quota`: its rate is the provider's published request limit, which a slow spell does not shrink: calls only take
  // longer. A rate that comes from a unit's cores or connections does shrink (steady.js slowRate).
  const managed = (kind, rate, typical, p99 = typical) => ({ layout: regional, regional: true, quota: true, pool: one, rate: same(num(kind, rate)), typical: same(typical), p99: same(p99) })

  // { rowUnits: one more changed row as a share of one committed write; primaryReadUnits: the share of a write a read
// takes that only the primary serves, or null when writes have no limit, so the read counts as any read }
function sqlPrices(num) {
  const limit = num('sql-database', 'point_write_per_s')
  // Why the kind's rate then: a row still costs its CPU time, and "unlimited" times that would be a limit again
  const writes = limit >= UNLIMITED ? baseNum('sql-database', 'point_write_per_s') : limit
  // Why this sum: CPU is what more rows cost in one statement (one round trip and one commit stay). Why one index: the
  // write rate it is compared with is for a row with one secondary index (capacity.yaml, point_write_per_s)
  const rowCpuMs = num('sql-database', 'insert_cpu_ms') + num('sql-database', 'insert_cpu_ms_per_index')
  return {
    rowUnits: (rowCpuMs / num('sql-database', 'vcpu')) * (writes / 1000),
    primaryReadUnits: limit >= UNLIMITED ? null : limit / num('sql-database', 'point_read_per_s'),
  }
}

// Why a function: the document database starts from the same shape and changes its numbers
  const sql = () => ({
    layout: sharded('shards'), data: true, database: true, store: true,
    // Why not COMMIT: it is the transaction's write, unless nothing was written or locked ("COMMIT read only"). Why not the two other selects: only the primary can lock a row, or
    // read inside a transaction that writes
    pool: readsAre(/^(select(?! (for update|in transaction))|with|begin|commit read only|rollback|savepoint|release)/i),
    timeAs: (operation) => (NO_COMMIT.test(operation) ? 'read' : null),
    rate: split(num('sql-database', 'point_read_per_s'), num('sql-database', 'point_write_per_s')),
    typical: split(num('sql-database', 'point_read_typical_ms'), num('sql-database', 'write_commit_typical_ms')),
    p99: split(num('sql-database', 'point_read_p99_ms'), num('sql-database', 'write_commit_p99_ms')),
    // Why: two changes of one row run one after the other, so one row takes one commit at a time. A transaction holds its
    // row longer, which the meter measures (steady.js addHotKey)
    rowWrites: 1000 / num('sql-database', 'write_commit_typical_ms'),
    rowWrite: /^(update|select for update)/i,
    failoverS: num('sql-database', 'failover_s'),
    // Why on the model: each service prices a changed row and a read on the primary by its own rates (meter/sqlPricing.js)
    ...sqlPrices(num),
    groupBytes: num('sql-database', 'storage_max_tib') * 2 ** 40,
    nouns: split('reads', 'writes'),
  })

  return {
    server: {
      layout: stateless('copies', 2), pool: one,
      rate: same(1000 / num('server', 'request_overhead_cpu_ms')),
      typical: same(num('server', 'request_overhead_cpu_ms')), p99: same(num('server', 'request_overhead_cpu_ms')),
      slots: num('server', 'max_concurrent_requests'),
      // Why no failoverS: the load balancer's health check, from the reader's file, sets it (design.js)
      replaceS: num('server', 'replace_copy_s'),
      nouns: same('requests'),
    },
    worker: {
      layout: stateless('copies'), pool: one, consumer: true,
      // Why both limits: a copy holds one batch of messages at once while it waits for their calls, and each message also
      // costs CPU, which the waiting does not hide (capacity.yaml, messages_in_flight_per_copy and per_message_cpu_overhead_ms)
      inFlight: num('worker', 'messages_in_flight_per_copy'),
      cpuMsPerS: 1000 * num('worker', 'cpu_seconds_per_s'),
      cpuMs: num('worker', 'per_message_cpu_overhead_ms'),
      // Why from the message: the copy's own work and queue calls; steady.js adds the handler's calls
      baseMs: num('worker', 'per_message_cpu_overhead_ms') + num('worker', 'queue_calls_ms'),
      typical: same(num('worker', 'per_message_cpu_overhead_ms')), p99: same(num('worker', 'per_message_cpu_overhead_ms')),
      failoverS: 0, replaceS: num('worker', 'replace_copy_s'),
      nouns: same('messages'),
    },
    function: {
      layout: regional, regional: true, pool: one, consumer: true,
      baseMs: num('function', 'invoke_overhead_ms'),
      typical: same(num('function', 'invoke_overhead_ms')), p99: same(num('function', 'invoke_overhead_ms')),
      slotsMax: num('function', 'account_concurrency_default'), perSlot: num('function', 'sync_requests_per_s_per_slot'),
      nouns: same('requests'),
    },
    'load-balancer': {
      layout: stateless('nodes'), pool: one,
      rate: same(num('load-balancer', 'requests_per_s')),
      bytesPerS: (num('load-balancer', 'bandwidth_mbps') * 1e6) / 8,
      typical: same(num('load-balancer', 'added_typical_ms')), p99: same(num('load-balancer', 'added_p99_ms')),
      failoverS: num('load-balancer', 'failover_s'), replaceS: 0,
      nouns: same('requests'),
    },
    'sql-database': sql(),
    'document-database': {
      ...sql(),
      // Why none: the names are SQL's own, and each document call commits by itself
      timeAs: null,
      // Why whole words: find_one_and_update and its relatives start with "find" and are writes
      pool: readsAre(/^(find|find_one|aggregate|count_documents|estimated_document_count|distinct)\b/i),
      rate: split(num('document-database', 'point_read_per_s'), num('document-database', 'point_write_per_s')),
      typical: split(num('document-database', 'read_typical_ms'), num('document-database', 'write_typical_ms')),
      p99: split(num('document-database', 'read_typical_ms'), num('document-database', 'write_typical_ms')),
      rowWrites: 1000 / num('document-database', 'write_typical_ms'),
      rowWrite: /^(update|replace|find_one_and)/i,
      failoverS: num('document-database', 'failover_s'),
      groupBytes: num('document-database', 'collection_max_tib') * 2 ** 40,
    },
    cache: {
      layout: sharded('shards', 'nodes'), data: true, optional: true, pool: one,
      rate: same(num('cache', 'commands_per_s')),
      typical: same(num('cache', 'round_trip_typical_ms')), p99: same(num('cache', 'round_trip_p99_ms')),
      failoverS: num('cache', 'failover_s'),
      nouns: same('commands'),
    },
    'key-value-store': {
      // Why `regional` with units: a managed table loses no unit to a fault and queues nothing, yet its rate is what its
      // partitions add up to, as the HLD judge counts them (units_from: shards). The table's default quota is raised on
      // request, so neither judge enforces it
      layout: (sizes) => ({ groups: 1, perGroup: size(sizes.shards) }), regional: true, quota: true, database: true, store: true,
      pool: readsAre(/^(get|query|scan|batch_?get|transact_?get)/i),
      // Why the strong read rate: the meter counts one unit a read whatever its consistency, and the HLD judge's figure is
      // the strong one too
      rate: split(num('key-value-store', 'strong_reads_per_s_4kb'), num('key-value-store', 'writes_per_s_1kb')),
      typical: split(num('key-value-store', 'read_typical_ms'), num('key-value-store', 'write_typical_ms')),
      p99: same(num('key-value-store', 'p99_ms')),
      // Why per partition: one key lives on one partition, however large the table
      keyRate: split(num('key-value-store', 'strong_reads_per_s_4kb'), num('key-value-store', 'writes_per_s_1kb')),
      rowWrites: num('key-value-store', 'writes_per_s_1kb'), rowWrite: /^update/i,
      nouns: split('reads', 'writes'),
    },
    'wide-column-database': {
      layout: columnNodes, database: true, store: true,
      pool: readsAre(/^select/i),
      rate: split(num('wide-column-database', 'reads_per_s'), num('wide-column-database', 'writes_per_s')),
      typical: split(num('wide-column-database', 'point_read_typical_ms'), num('wide-column-database', 'write_typical_ms')),
      p99: split(num('wide-column-database', 'point_read_p99_ms'), num('wide-column-database', 'write_typical_ms')),
      failoverS: num('server', 'replace_copy_s'),
      groupBytes: num('wide-column-database', 'node_storage_tb') * 1e12, spreadsData: true,
      nouns: split('reads', 'writes'),
    },
    'object-storage': {
      layout: regional, regional: true, quota: true, store: true,
      pool: readsAre(/^(get|head|list)/i),
      rate: split(num('object-storage', 'reads_per_s'), num('object-storage', 'writes_per_s')),
      typical: same(num('object-storage', 'small_object_median_ms')), p99: split(num('object-storage', 'small_object_read_p99_ms'), num('object-storage', 'small_object_write_p99_ms')),
      nouns: split('reads', 'writes'),
    },
    'search-engine': {
      layout: searchNodes, database: true, store: true,
      pool: readsAre(/^(search|get|count|msearch|mget|exists)/i),
      rate: split(num('search-engine', 'shard_searches_per_s'), num('search-engine', 'documents_indexed_per_s')),
      typical: split(num('search-engine', 'search_typical_ms'), num('search-engine', 'index_typical_ms')),
      p99: split(num('search-engine', 'search_p99_ms'), num('search-engine', 'index_typical_ms')),
      failoverS: num('server', 'replace_copy_s'),
      groupBytes: num('search-engine', 'node_storage_tib') * 2 ** 40, spreadsData: true,
      nouns: split('searches', 'writes'),
    },
    // Why three pools: the figure is messages a second sent, received and deleted, each apart; counted together, each
    // message took three of them. Why anything else counts as a receive: it is a consumer's call (visibility, a task read)
    queue: {
      ...managed('queue', 'standard_messages_per_s', num('queue', 'send_typical_ms'), num('queue', 'receive_p99_ms')),
      pool: (operation) => (/^send/i.test(operation) ? 'send' : /^(delete|purge)/i.test(operation) ? 'delete' : 'receive'),
      rate: Object.fromEntries(['send', 'receive', 'delete', 'all'].map((p) => [p, num('queue', 'standard_messages_per_s')])),
      nouns: { send: 'messages', receive: 'receives', delete: 'deletes', all: 'messages' },
    },
    pubsub: {
      ...managed('pubsub', 'standard_publishes_per_s_account', num('pubsub', 'publish_call_ms')),
      // Why two pools: the figure is a quota on publishes. A worker that pulls a subscription also makes a receive and an
      // acknowledgement per message, and providers give subscribers a quota of their own; counted together, each message
      // took three publishes. Why the same figure for reads: capacity.yaml has none, and this one is not too generous
      pool: (operation) => (/^publish/i.test(operation) ? 'write' : 'read'),
      nouns: split('pulls and acknowledgements', 'messages'),
    },
    'event-stream': {
      layout: sharded('shards'), regional: true, quota: true,
      pool: readsAre(/^(poll|fetch|get|consume|commit)/i),
      rate: split(num('event-stream', 'read_records_s'), num('event-stream', 'write_records_s')),
      typical: same(num('event-stream', 'append_call_ms')), p99: same(num('event-stream', 'append_call_ms')),
      nouns: split('reads', 'records'),
    },
    'api-gateway': { ...managed('api-gateway', 'steady_requests_per_s', num('api-gateway', 'added_typical_ms'), num('api-gateway', 'added_p99_ms')), nouns: same('requests') },
    // Why copies: the requests_per_s figure is the quota of one distribution, and the drawing sizes a CDN by how many it has, as the HLD judge reads it
    cdn: { ...managed('cdn', 'requests_per_s', num('cdn', 'edge_hit_ms')), layout: stateless('copies'), optional: true, nouns: same('requests') },
    waf: { ...managed('waf', 'inspected_requests_per_s', num('waf', 'added_typical_ms')), nouns: same('requests') },
    dns: { ...managed('dns', 'queries_per_s', num('dns', 'uncached_answer_ms')), nouns: same('queries') },
    scheduler: { ...managed('scheduler', 'fires_per_s', num('scheduler', 'fire_delay_ms')), nouns: same('fires') },
    'external-service': { ...managed('external-service', 'default_rate_limit_per_s', num('external-service', 'typical_ms'), num('external-service', 'p99_ms')), nouns: same('requests') },
    // Why by nodes: the HLD judge counts its gateway units (units_from: nodes), each taken at the send quota
    'realtime-gateway': { ...managed('realtime-gateway', 'messages_per_s', num('realtime-gateway', 'send_ms')), layout: stateless('nodes'), nouns: same('messages') },
    // Why a pool per channel: each channel has its own provider quota
    notification: { ...managed('notification', 'push_per_s', num('notification', 'send_ms')), pool: (operation) => NOTIFY_POOL[operation] || 'push', rate: { push: num('notification', 'push_per_s'), email: num('notification', 'email_per_s'), sms: num('notification', 'sms_per_s'), all: num('notification', 'push_per_s') }, nouns: same('messages') },
    workflow: { ...managed('workflow', 'starts_per_s', num('workflow', 'call_ms')), nouns: same('executions') },
    // Why by nodes: the canvas sizes it so; each node is taken as one index with its own query and write rates
    'vector-database': { ...managed('vector-database', 'queries_per_s', num('vector-database', 'query_ms')), layout: stateless('nodes'), pool: readsAre(/^(query|fetch|describe)/), rate: split(num('vector-database', 'queries_per_s'), num('vector-database', 'vectors_written_per_s')), typical: split(num('vector-database', 'query_ms'), num('vector-database', 'write_ms')), p99: split(num('vector-database', 'query_ms'), num('vector-database', 'write_ms')), nouns: split('queries', 'vectors') },
    'time-series-database': { ...managed('time-series-database', 'queries_per_s', num('time-series-database', 'read_ms')), layout: stateless('nodes'), pool: readsAre(/^query/), rate: split(num('time-series-database', 'queries_per_s'), num('time-series-database', 'points_per_s')), typical: split(num('time-series-database', 'read_ms'), num('time-series-database', 'write_ms')), p99: split(num('time-series-database', 'read_ms'), num('time-series-database', 'write_ms')), nouns: split('queries', 'points') },
    // Why like SQL's layout: one primary writes, each replica adds reads
    'graph-database': {
      layout: sharded('shards'), data: true, database: true, store: true, pool: readsAre(/^(match|return)/i),
      rate: split(num('graph-database', 'reads_per_s'), num('graph-database', 'writes_per_s')),
      typical: split(num('graph-database', 'read_ms'), num('graph-database', 'write_ms')),
      p99: split(num('graph-database', 'read_ms'), num('graph-database', 'write_ms')),
      failoverS: num('graph-database', 'failover_s'), groupBytes: num('graph-database', 'storage_max_tib') * 2 ** 40,
      nouns: split('reads', 'writes'),
    },
    'file-storage': { ...managed('file-storage', 'reads_per_s', num('file-storage', 'read_ms')), pool: readsAre(/^(open|read|listdir|stat|flock|close)/), rate: split(num('file-storage', 'reads_per_s'), num('file-storage', 'writes_per_s')), typical: split(num('file-storage', 'read_ms'), num('file-storage', 'write_ms')), p99: split(num('file-storage', 'read_ms'), num('file-storage', 'write_ms')), nouns: split('reads', 'writes') },
    // Why a pool per operation: Cognito has a quota for each category of call
    identity: { ...managed('identity', 'sign_ins_per_s', num('identity', 'call_ms')), pool: (operation) => IDENTITY_POOL[operation] || 'token', rate: { signup: num('identity', 'sign_ups_per_s'), auth: num('identity', 'sign_ins_per_s'), read: num('identity', 'user_reads_per_s'), token: num('identity', 'token_calls_per_s'), all: num('identity', 'token_calls_per_s') }, nouns: same('requests') },
    secrets: { ...managed('secrets', 'reads_per_s', num('secrets', 'call_ms')), pool: readsAre(/^get/), rate: split(num('secrets', 'reads_per_s'), num('secrets', 'writes_per_s')), nouns: split('reads', 'writes') },
    // Why tokens: the quota is in tokens, and each call says how many it used (parts/mlmodel.py, ctx.units)
    'ml-model': { ...managed('ml-model', 'tokens_per_s', num('ml-model', 'typical_ms')), nouns: same('tokens') },
    // Why two pools: metrics and log lines have a quota each
    monitoring: { ...managed('monitoring', 'metric_calls_per_s', num('monitoring', 'call_ms')), pool: (operation) => (operation.startsWith('log') ? 'log' : 'metric'), rate: { metric: num('monitoring', 'metric_calls_per_s'), log: num('monitoring', 'log_calls_per_s'), all: num('monitoring', 'metric_calls_per_s') }, nouns: same('requests') },
    'data-warehouse': { ...managed('data-warehouse', 'queries_per_s', num('data-warehouse', 'query_ms')), pool: readsAre(/^query/), rate: split(num('data-warehouse', 'queries_per_s'), num('data-warehouse', 'loads_per_s')), typical: split(num('data-warehouse', 'query_ms'), num('data-warehouse', 'load_ms')), p99: split(num('data-warehouse', 'query_ms'), num('data-warehouse', 'load_ms')), store: true, nouns: split('queries', 'loads') },
    // Why like a worker: copies that pull records and pay CPU for each one
    'data-pipeline': {
      layout: stateless('copies'), pool: one, consumer: true,
      inFlight: num('data-pipeline', 'records_in_flight'), cpuMsPerS: 1000 * num('data-pipeline', 'cpu_seconds_per_s'), cpuMs: num('data-pipeline', 'per_record_cpu_ms'), baseMs: num('data-pipeline', 'per_record_cpu_ms'),
      typical: same(num('data-pipeline', 'per_record_cpu_ms')), p99: same(num('data-pipeline', 'per_record_cpu_ms')),
      failoverS: 0, replaceS: num('data-pipeline', 'replace_s'), nouns: same('records'),
    },
    // Why its own shape: the members are one group that serves only while a majority lives (steady.js `serving`), and its rates are
    // the whole cluster's, as more members take no more writes
    'coordination-service': {
      layout: (sizes) => ({ groups: 1, perGroup: size(sizes.nodes, 3) }), quorum: true, data: true, store: true, pool: readsAre(/^(get|watch|lease_info)/),
      rate: split(num('coordination-service', 'reads_per_s'), num('coordination-service', 'writes_per_s')),
      typical: split(num('coordination-service', 'read_ms'), num('coordination-service', 'write_ms')),
      p99: split(num('coordination-service', 'read_loaded_ms'), num('coordination-service', 'write_loaded_ms')),
      failoverS: num('coordination-service', 'failover_s'), nouns: split('reads', 'writes'),
    },
  }
}

const MODELS = Object.freeze(modelsFrom(baseNum))

// Why built once at load, not per part or run: one model for each service that has numbers of its own
const SERVICE_MODELS = new Map([...SERVICES].filter(([, s]) => Object.keys(s.numbers).length).map(([id, s]) => [id, modelsFrom(numOfService(s))[s.kind]]))

// Why apart from services.yaml: a number cannot say that drawn nodes add nothing. An S3 Vectors index is what has the
// rates, and it has no nodes
const UNSIZED = new Map(['aws.s3-vectors'].map((id) => [id, { ...MODELS['vector-database'], layout: regional, regional: true, quota: true }]))

// The model of one part spec: its service's, else its kind's (a part with no component id is judged as ever)
const modelFor = (spec) => (spec.kind === 'vector-database' && UNSIZED.get(spec.component)) || (serviceOf(spec) && SERVICE_MODELS.get(spec.component)) || MODELS[spec.kind]

module.exports = { MODELS, modelFor, timeOf }
