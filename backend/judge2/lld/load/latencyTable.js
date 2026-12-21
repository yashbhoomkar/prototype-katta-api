// Builds the latency table the Python runtime needs from capacity.yaml (23-LLD-JUDGE-PLAN.md section 5).
// Why in JavaScript: the runtime must not read files (the same Python runs in the browser, where there are none), so
// the host loads the numbers and passes them in when it builds a World.
const fs = require('fs')
const path = require('path')
const YAML = require('yaml')

const CAPACITY_FILE = path.join(__dirname, '..', 'capacity.yaml')

// The client-side timeouts and the refused-connection cost are not in capacity.yaml (they are a client's own settings,
// not what a unit can do), so they are named here once, where a reader of the table will look.
// Why 5 s: psycopg has no statement timeout by default; managed PostgreSQL commonly sets one of seconds, and the
// failure the tests need ("a slow database is cancelled") must happen within a short simulated time.
// Why 1 s: redis-py's default socket timeout is none; production clients set one of about a second, which is also
// the point where a slow cache starts to hurt a request more than a database read would.
// Why 1 ms: a refused connection on a reachable host answers at once (one round trip, not a timeout).
const SQL_STATEMENT_TIMEOUT_MS = 5000
const CACHE_SOCKET_TIMEOUT_MS = 1000
const REFUSED_MS = 1

// Reads one numeric leaf (`value`) from the parsed document; throws with the path when it is missing, because a typo
// in this file would otherwise silently give a part zero latency.
function leaf(data, kind, group, key) {
  const node = data.kinds?.[kind]?.[group]?.[key]
  if (!node || typeof node.value !== 'number') throw new Error(`capacity.yaml: kinds.${kind}.latency.${key} is missing or not a number`)
  return node.value
}

// { 'sql-database': { read_ms, write_ms, timeout_ms, refused_ms }, cache: { op_ms, timeout_ms, refused_ms } }
// Typical values (not p99): a trace shows what a normal call costs; tail latency is the engine's concern (L10).
function latencyTableFrom(data) {
  return {
    'sql-database': {
      read_ms: leaf(data, 'sql-database', 'latency', 'point_read_typical_ms'),
      write_ms: leaf(data, 'sql-database', 'latency', 'write_commit_typical_ms'),
      timeout_ms: SQL_STATEMENT_TIMEOUT_MS,
      refused_ms: REFUSED_MS,
    },
    cache: {
      op_ms: leaf(data, 'cache', 'latency', 'round_trip_typical_ms'),
      timeout_ms: CACHE_SOCKET_TIMEOUT_MS,
      refused_ms: REFUSED_MS,
    },
  }
}

// Loads capacity.yaml once per process and returns the table; pass the result to `runInWorld({ latency })`.
let cached = null
function loadLatencyTable() {
  if (!cached) cached = latencyTableFrom(YAML.parse(fs.readFileSync(CAPACITY_FILE, 'utf8')))
  return cached
}

module.exports = { loadLatencyTable, latencyTableFrom, SQL_STATEMENT_TIMEOUT_MS, CACHE_SOCKET_TIMEOUT_MS, REFUSED_MS }
