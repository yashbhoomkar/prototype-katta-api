'use strict'
// Why this file exists: the contest's numbers in one place (36-CONTEST-PLAN.md), so the routes, the pages' texts and the tests name the same figures.
const lld = require('../judge2/lld/submit/limits')

module.exports = Object.freeze({
  // rule 2: what a wrong Submit costs on a half that was solved later
  PENALTY_MS: 5 * 60 * 1000,
  // section 6: a name long enough to tell readers apart and short enough for one ranking row at 390 px
  NAME_MIN: 3,
  NAME_MAX: 20,
  // section 3: fewer than 2 is not a contest, more than 4 cannot be solved in one sitting
  PICKS_MIN: 2,
  PICKS_MAX: 4,
  // a title has to fit the list and the contest bar
  TITLE_MAX: 80,
  // a longer window is surely a typo in the file, and it would keep solutions closed for days
  MAX_LENGTH_MS: 24 * 60 * 60 * 1000,
  // points per half: a bound that only catches typos
  POINTS_MAX: 1000,
  // section 5: a Submit refused as busy keeps its received time this long; a ranking also waits this long before it may be final
  HOLD_MS: 2 * 60 * 1000,
  // section 6: many readers refresh the ranking at once, so it is worked out at most this often during a contest
  RANKING_CACHE_MS: 10 * 1000,
  // section 6: one page of the ranking
  PAGE_SIZE: 50,
  // section 3: the problems of this many newest draws are avoided, so readers don't meet last week's set again
  RECENT_CONTESTS: 3,
  // how long any judging can take: every restart's lease plus a full line ahead, each run at the runner's timeout. A contest row still
  // without a submission after this was lost between the two writes (heal.js)
  LONGEST_JUDGING_MS: lld.LEASE_MS * lld.MAX_RESTARTS + lld.MAX_WAITING * lld.RUNNER_TIMEOUT_MS,
})
