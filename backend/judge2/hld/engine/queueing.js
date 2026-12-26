'use strict'
// Why this file exists: the plan asks for "latency from a queueing model of the part's copies" that is deterministic and the
// same in the browser and on the server (22 section 5). The model is M/M/c, the textbook queue for c identical servers behind
// one dispatcher with random arrivals and random service times, because that is what a load balancer in front of c copies is:
//   * arrivals: Poisson with rate lambda (the part's demand on one limit)
//   * c servers, each doing mu per second (the limit's per-unit rate), so rho = lambda / (c x mu) is the busy share
//   * the chance an arrival must wait is Erlang C(c, a) with a = lambda / mu
//   * a waiting request waits Exp(c x mu x (1 - rho)), so P(wait > t) = C x exp(-c mu (1 - rho) t)
//   * hence the p99 of the wait is 0 when C <= 1 %, and ln(C / 0.01) / (c mu (1 - rho)) otherwise
// It is a closed form: no simulation, no random numbers. Its honest limits are written in the report notes of the engine: real
// traffic is burstier than Poisson, so this under-states the tail of a busy part; adding the part's own p99 (ops.js) and the
// hop times is what keeps the sum from being optimistic.

// Why 1 %: p99 means "the slowest 1 % of requests"; a delay that fewer than 1 % of requests suffer does not move it
const TAIL = 0.01
// Why capped below 1: at rho >= 1 the queue grows without bound and the formula has no answer. The part drops what it cannot
// carry (so what it admits keeps its queue full), and a full queue at 99 % is a stable, large, deterministic number. The
// verdict for such a part comes from its busy share and drops, never from this number, which is only a lower bound there.
const MAX_RHO = 0.99

// Why Erlang B first: the direct Erlang C formula has factorials that overflow at c = 66; the B recurrence stays between 0
// and 1 for any c. C then follows from B in one step.
function erlangC(c, a) {
  let b = 1
  for (let k = 1; k <= c; k++) b = (a * b) / (k + a * b)
  const rho = a / c
  return b / (1 - rho * (1 - b))
}

// Why this signature: `c` copies each doing `mu` per second at busy share `busy`. Returns milliseconds of waiting (not of work)
// at the p99. busy <= 0 means nothing is queued.
function p99WaitMs(c, mu, busy) {
  if (!(busy > 0) || c <= 0 || mu <= 0) return 0
  const rho = Math.min(busy, MAX_RHO)
  const chance = erlangC(c, rho * c)
  if (chance <= TAIL) return 0
  return (Math.log(chance / TAIL) / (c * mu * (1 - rho))) * 1000
}

// Why the mean beside the p99: places held in a server follow Little's law (calls in progress = rate x MEAN time held). With the
// p99 wait every call would be counted as the slowest one. Mean M/M/c wait = C / (c x mu x (1 - rho))
function meanWaitMs(c, mu, busy) {
  if (!(busy > 0) || c <= 0 || mu <= 0) return 0
  const rho = Math.min(busy, MAX_RHO)
  return (erlangC(c, rho * c) / (c * mu * (1 - rho))) * 1000
}

module.exports = { TAIL, MAX_RHO, erlangC, p99WaitMs, meanWaitMs }
