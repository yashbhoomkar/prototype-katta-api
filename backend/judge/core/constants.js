'use strict'
// Every number that decides a verdict (limits, caps, bands), in one place, so the browser and the server builds of the core (JUDGE.md 6) cannot disagree.
// Required by nearly every file in judge/core, by judge/runner and by services/judgeQueue.js.

// Counted limits (JUDGE.md 5.3). They are counted, not timed, so the verdict is the same on any machine.
// Measured with judge/measure.js (4 CPU build machine, Node 22, Pyodide 314.0.8, trace hook on), for the whole
// per-submission budget of 2,000,000 lines on a real worker with the supervisor split: plain arithmetic lines 0.5 s
// (0.23 us a line), function-call lines 0.6 s, dict and list building lines 1.6 s, sort-and-format lines 3.1 s (1.5 us
// a line); a line that is one SDK call through the supervisor costs 59 us, so those are bounded by the SDK call
// caps below instead of by lines. The dearest kind of ordinary line therefore uses under a third of the 10 s
// that is a third of BACKSTOP_MS, and a design inside the budgets never meets the backstop.
const LINES_PER_SCENARIO = 200000
const LINES_PER_SUBMISSION = 2000000

// 10,000 SDK calls per scenario and call depth 20 (JUDGE.md 5.3): a runaway design stops here before it costs
// the supervisor a million messages.
const MAX_SDK_CALLS = 10000
// Not in the spec, added because the measurement needs it: at 59 us an SDK call, 10,000 calls in each of 30 scenarios
// would take 18 s, past a third of the backstop. 100,000 calls in all take about 6 s. Over it is Time Limit Exceeded
// for the submission, like the line budget.
const MAX_SDK_CALLS_PER_SUBMISSION = 100000
const MAX_CALL_DEPTH = 20

// 256 MB of WebAssembly memory per submission (JUDGE.md 5.3, 6.1).
const MEMORY_LIMIT_BYTES = 256 * 1024 * 1024
// WebAssembly memory is counted in 64 KiB pages. The maximum sits a little (4 MB) above the limit so that a
// program that really needs more than the limit is refused by the engine itself, and so that the high-water mark
// (which is what is judged) is always visibly past the limit when the engine had to refuse.
const WASM_PAGE_BYTES = 65536
const MEMORY_MAX_PAGES = MEMORY_LIMIT_BYTES / WASM_PAGE_BYTES + 64

// Memory the supervisor holds for one scenario: the rows, cache values and messages that reader code stores through the
// bridge live in the main process, outside the 256 MB WebAssembly count above, so they need a budget of their own.
// 128 MB sits well under the 1 GB MemoryMax= of the instance (JUDGE.md 6.1) even with the JavaScript copies and
// the serialised text of each value alive at once, and it is half the wasm cap, so the two together stay a safe distance
// from the OOM killer, which would end the submission with no verdict at all. It is counted as the bytes of bridge
// messages that store data (never decreased: see JUDGE.md 5.3).
const SUPERVISOR_MEMORY_BYTES = 128 * 1024 * 1024
// One bridge message may be at most 16 MB: a single call (or its reply copy) must not be able to jump past the budget above
// before it is counted, and no honest design sends a value this big through an SDK call.
const MAX_BRIDGE_MESSAGE_BYTES = 16 * 1024 * 1024

// One wall-clock backstop per submission, for what the counts cannot see (a built-in that sorts a huge list is
// one line). 30 s is the value of JUDGE.md 5.3 and is the same everywhere.
const BACKSTOP_MS = 30000

// "deliver" delivers at most 1,000 messages (JUDGE.md 5.3.1): a handler that publishes to itself must end.
const MAX_DELIVERIES = 1000
// Schedules fire at most this often per "advance": a 1-second schedule advanced by a year would otherwise run for ever.
const MAX_SCHEDULE_FIRES = 1000

// log() output of one run is capped at 64 KB (JUDGE.md 4), so a design cannot flood the result.
const LOG_LIMIT_BYTES = 64 * 1024

// Everything seeded starts from one fixed seed (JUDGE.md 6, determinism): ids, random and the clock.
const FIXED_SEED = 'katta-fixed-seed-1'
// The virtual clock starts at 2026-01-01T00:00:00Z, in seconds since the epoch; a fixed start makes now() the same
// in every scenario and in every build.
const CLOCK_START = 1767225600

// How many events one scenario keeps for the trace (the scale stage's profiles read it). A cap so a loop cannot fill the supervisor's memory.
const TRACE_LIMIT = 50000

// The scale stage (JUDGE.md 5.5, 7.3). A full scan costs as much as this many indexed reads: a teaching number, so a find() on a field with no index
// is cheap in a test with ten rows and plainly expensive at the traffic of a real problem.
const SCAN_COST = 100
// The stress test searches between the peak and this many times the peak (JUDGE.md 5.5), in at most STRESS_RUNS simulator passes in all.
const STRESS_MAX = 100
const STRESS_RUNS = 24
// The headroom scores a Submit may show (JUDGE.md 5.5): the largest of these that the design holds. Fixed numbers, so a score carries almost no information about hidden inputs.
const HEADROOM_BANDS = Object.freeze([1, 1.5, 2, 3, 5, 10, 20, 50, 100])
// How long a call to one of the problem's outside services takes in the scale stage, whatever part the reader drew for it: the problem owns
// that number (JUDGE.md 8.1: externals are the problem's mocks), and a reader must not be able to make a payment provider fast by drawing it as a different block.
const EXTERNAL_CALL_MS = 100

// How long a caller waits before a store or a cache that does not answer counts as timed out (JUDGE.md 5.3.1, the `fail` fault with "timeout"): the time a
// client library waits before it gives up. Teaching numbers, like SCAN_COST: a cache is expected to answer in a few milliseconds, so 250 ms is already a long wait,
// and a database is allowed four times longer. A timed-out request is slow by this much, whatever else it did.
const PART_TIMEOUT_MS = Object.freeze({ store: 1000, cache: 250 })

// The chaos simulator (JUDGE.md 8.10): it runs this many simulated seconds in 1 s steps, a fixed length so every problem's timeline lines up with the page's
// metrics panel and a pass costs the same everywhere; a test's events and deadlines must fit inside it.
const CHAOS_SECONDS = 60
// A cache node that was killed comes back empty, and its keys fill again only as they are read: for this long after the event ends the cache still earns the lowered
// hit ratio. A teaching number (like SCAN_COST), long enough that a store behind the cache feels the cold start, short enough to fit the 60 s window.
const CHAOS_WARMUP_S = 10
// A queue counts as drained when no more than this many messages wait: under a single message the "backlog" is only the one in flight, not a lag
const CHAOS_DRAINED_AT = 1
// The most events one chaos test may script: each one is a state the simulator routes once, so the bound keeps a pass cheap and a test readable
const CHAOS_MAX_EVENTS = 6

module.exports = Object.freeze({
  SCAN_COST,
  CHAOS_SECONDS,
  CHAOS_WARMUP_S,
  CHAOS_DRAINED_AT,
  CHAOS_MAX_EVENTS,
  STRESS_MAX,
  STRESS_RUNS,
  HEADROOM_BANDS,
  EXTERNAL_CALL_MS,
  PART_TIMEOUT_MS,
  LINES_PER_SCENARIO,
  LINES_PER_SUBMISSION,
  MAX_SDK_CALLS,
  MAX_SDK_CALLS_PER_SUBMISSION,
  MAX_CALL_DEPTH,
  MEMORY_LIMIT_BYTES,
  SUPERVISOR_MEMORY_BYTES,
  MAX_BRIDGE_MESSAGE_BYTES,
  WASM_PAGE_BYTES,
  MEMORY_MAX_PAGES,
  BACKSTOP_MS,
  MAX_DELIVERIES,
  MAX_SCHEDULE_FIRES,
  LOG_LIMIT_BYTES,
  FIXED_SEED,
  CLOCK_START,
  TRACE_LIMIT
})
