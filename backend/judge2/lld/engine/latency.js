// The 99th percentile wait for a free server (M/M/c queue), in milliseconds (23 section 6: "latency from queueing").
'use strict'

// Why capped: a queue at 100 % has no finite wait, and the load test reports the overload itself
const BUSIEST = 0.995
// Why 200: past this many servers the wait is nothing unless the pool is full, and the cap keeps the sum short
const SERVERS_MAX = 200

// { demand (a second), servers, perServer (a second) } -> ms
function waitP99({ demand, servers, perServer }) {
  if (!(demand > 0) || !(servers > 0)) return 0
  // Why scaled: the same busy share with fewer, faster servers waits a little longer, which is the safe side
  const c = Math.min(SERVERS_MAX, Math.max(1, Math.round(servers)))
  const mu = (perServer * servers) / c
  const rho = Math.min(BUSIEST, demand / (c * mu))
  const offered = rho * c
  // Erlang B by its recurrence, then Erlang C: the share of requests that have to wait
  let b = 1
  for (let k = 1; k <= c; k++) b = (offered * b) / (k + offered * b)
  const waits = b / (1 - rho * (1 - b))
  // Why 0.01: when fewer than 1 in 100 wait at all, the 99th percentile request does not
  return waits > 0.01 ? (Math.log(waits / 0.01) / (c * mu * (1 - rho))) * 1000 : 0
}

module.exports = { waitP99 }
