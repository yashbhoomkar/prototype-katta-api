// demands: what the generic tests ask of every design, in the reader's words, one line per rule with the tests that check it. The code screen and the
// description show these lines, and a hidden test's title leads to its line. test/judge2-lld-demands.test.js holds them to tests/generic.yaml: every generic
// test has a line. Why the numbers are read, not written: a problem may change them in its lld.yaml.
'use strict'

const { GENERIC, settingsFor, skipFor } = require('./load/genericTests')

const count = (n) => n.toLocaleString('en-US')

// Why `say` takes the problem's numbers: `n(id)` is that test's settings for this problem
const LINES = Object.freeze([
  { tests: ['L-G01', 'L-G02'], say: () => 'Answer each endpoint with the status and fields of the description, and each listed error with its status and code.' },
  { tests: ['L-G03', 'L-G04'], say: (n) => `Keep nothing it needs only in a server's memory: there are at least ${n('L-G03').copies} copies of each server, and they restart between requests.` },
  { tests: ['L-G05'], say: () => 'Give the right answer when a cache has lost its entries.' },
  { tests: ['L-G09'], say: () => 'Give the right answer when the cache cannot be reached at all.' },
  { tests: ['L-G06'], say: () => 'Change nothing when a request marked safe to retry is sent again.' },
  { tests: ['L-G07'], say: () => 'Do the work once when a queue message arrives twice.' },
  { tests: ['L-G08'], say: () => 'When a database call fails or times out, give the right answer or 503, and lose no write it said had worked.' },
  { tests: ['L-G17'], say: (n) => (n('L-G17').own_writes ? 'Show a write to the very next read, though a normal read of a database may be old for a moment.' : 'Expect that a normal read of a database may be old for a moment after a write; you get a note where yours is.') },
  { tests: ['L-G10'], say: () => 'Answer two writes sent at the same moment as if one came after the other.' },
  { tests: ['L-G11'], say: () => 'Stay right over long random sequences of requests.' },
  { tests: ['L-G16'], say: () => 'Keep every rule past its limits, for any key, on a repeated request and on a full page, not only in the examples.' },
  { tests: ['L-G12'], say: (n, problem) => `Go on when a server copy dies: ${n('L-G12').fault_statuses.join(' or ')} answers may show for up to ${problem.targets?.recover_within_s || n('L-G12').recover_s} seconds.` },
  { tests: ['L-G13'], say: (n) => `Keep one request within ${count(n('L-G13').statements_per_request)} lines run, ${n('L-G13').memory_mb} MB of memory and a ${Math.round(n('L-G13').response_bytes / 1048576)} MB answer.` },
  { tests: ['L-G14'], say: (n) => `Use an index for every query on a table of more than ${count(n('L-G14').small_table_rows)} rows.` },
  { tests: ['L-G15a'], say: () => 'Have no part over 100 % busy at the peak.' },
  { tests: ['L-G15b'], say: () => "Answer within each endpoint's time target, 99 times in 100, at the peak." },
  { tests: ['L-G15c'], say: (n) => `Keep both of those at rush hour, ${n('L-G15c').multiplier} times the peak.` },
  { tests: ['L-G15d'], say: (n) => `Have room to grow: nothing fills up below ${n('L-G15d').min} times the peak.` },
  { tests: ['L-G15e'], say: (n) => `Take one very popular key, ${Math.round(n('L-G15e').share * 100)} % of all reads.` },
  { tests: ['L-G15f'], say: () => 'Hold the data of the years the problem plans for.' },
  { tests: ['L-G15g'], say: () => 'Survive losing any one copy, node or replica.' },
  { tests: ['L-G15h'], say: () => 'Survive losing a whole zone.' },
  { tests: ['L-G15i'], say: () => 'Recover quickly when a part dies at the peak.' },
  { tests: ['L-G15j'], say: (n) => `Survive a database that turns ${n('L-G15j').factor} times slower.` },
  { tests: ['L-G15k'], say: () => 'Survive every cache being emptied at the peak.' },
  { tests: ['L-G15l'], say: (n, problem) => `Clear a ${n('L-G15l').burst_s} second burst of ${n('L-G15l').burst} times the traffic from its queues within ${problem.targets?.queue_drain_within_s || 30} seconds.` },
])

// The lines for one problem: [{ text, tests }]. A line all of whose tests the problem skips is left out. lld: lld.yaml's data; problem: problem.yaml's.
function demandsFor(lld, problem) {
  const n = (id) => settingsFor(lld, id)
  return LINES
    .filter((line) => !line.tests.every((id) => skipFor(lld, id)))
    .map((line) => ({ text: line.say(n, problem), tests: [...line.tests] }))
}

module.exports = { demandsFor, LINES, GENERIC_IDS: Object.freeze(GENERIC.map((g) => g.id)) }
