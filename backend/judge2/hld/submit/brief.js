'use strict'
// Why this file exists: the few facts a row of the Submissions list shows, worked out once when the result is stored, so a list of 20 never
// opens 20 whole results. It reads the banded result only, so a hidden test can give its title and nothing more.

// Why a cap: a design that fails everything must not make a row a page long; the counts still say how many failed
const MAX_NAMED = 10

// Why skipped tests are not counted: they did not run, the same count the result screen shows
function briefOf(result) {
  const ran = result.tests.filter((t) => t.status !== 'skip')
  return {
    // the judge's own words for the verdict: the list has no table of verdict codes
    title: result.verdictTitle,
    ran: ran.length,
    ok: ran.filter((t) => t.status === 'pass').length,
    failed: ran.filter((t) => t.status === 'fail').slice(0, MAX_NAMED).map((t) => t.title),
  }
}

module.exports = { briefOf }
