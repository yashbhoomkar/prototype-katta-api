// controller: the profile page's two reads for the signed-in reader: the submission heat map and the solved/acceptance summary
const Submission = require('../models/Submission')
const Progress = require('../models/Progress')
const UserActivity = require('../models/UserActivity')
const lldSubmissions = require('../judge2/lld/submit/repo')
const { parseTimeZone, dateInZone, windowFor, queryRange, streaks } = require('../services/activity')

// how many recent accepted submissions the page lists (LeetCode's "Recent AC")
const RECENT_LIMIT = 10
// MongoDB's code for "unrecognized time zone identifier": a name the Node ICU knows and the database does not is the reader's 400, not our 500
const BAD_TIME_ZONE = 40485

// problemStore is the loaded content: it gives the titles and difficulties and the totals the solved counts are shown against; now is the injectable clock the tests use
const createProfileController = ({ problemStore, now = Date.now }) => {
  // WHY computed once: the content is loaded at startup and never changes while the process runs, so the totals per difficulty cost nothing per request
  const totals = { easy: 0, medium: 0, hard: 0 }
  for (const p of problemStore.list) totals[p.difficulty] += 1

  // GET /me/activity?year=YYYY&tz=Area/City: submissions per day, with the totals the heat map's header shows
  // ONE aggregation does all the counting (group by day in the reader's zone) over the reader's 15-minute counters (models/UserActivity.js), not their submission rows:
  // the rows are trimmed to 50 per problem, so counting them read low for heavy readers, and the counters are exact in any zone because every offset is a whole number of
  // 15 minutes; the (userId, slot) index serves the range, and the cost is the counter rows (tiny), not the rows with canvases and files of up to 640 KB each
  const getActivity = async (req, res) => {
    const tz = parseTimeZone(req.query.tz)
    if (!tz) return res.status(400).json({ error: 'tz must be an IANA time zone name like Asia/Kolkata' })
    const today = dateInZone(new Date(now()), tz)
    const window = windowFor({ year: req.query.year, today })
    if (!window) return res.status(400).json({ error: `year must be four digits, from 2020 to ${today.slice(0, 4)}` })
    const { gte, lt } = queryRange(window)
    let rows
    try {
      rows = await UserActivity.aggregate([
        { $match: { userId: req.user._id, slot: { $gte: gte, $lt: lt } } },
        { $group: {
          // the slot's start decides the day: a slot never straddles midnight in any real zone, so each counter lands wholly in one local day
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$slot', timezone: tz } },
          // counters exist only for finished submissions, so a queued or running one shows on the map when its verdict lands
          submissions: { $sum: '$submissions' },
          accepted: { $sum: '$accepted' },
        } },
        { $sort: { _id: 1 } },
      ])
    } catch (err) {
      if (err && err.code === BAD_TIME_ZONE) return res.status(400).json({ error: 'tz is not a time zone this server knows' })
      throw err
    }
    // the extra day read on each side of the range (see queryRange) is dropped here; string comparison is date order because the shape is fixed
    // WHY days with no `submissions` are dropped: a day that only has solution-assisted solves has counters but no submissions, and it must not be an active day or part of a
    // streak (models/UserActivity.js)
    const days = rows
      .filter((r) => r._id >= window.from && r._id <= window.to && r.submissions > 0)
      .map((r) => ({ date: r._id, submissions: r.submissions, accepted: r.accepted }))
    res.status(200).json({
      from: window.from,
      to: window.to,
      // only days with a submission are listed: a year is 365 cells but usually a handful of rows, and the page fills in the empty ones from from/to
      days,
      totals: {
        submissions: days.reduce((sum, d) => sum + d.submissions, 0),
        activeDays: days.length,
        ...streaks(days.map((d) => d.date), { to: window.to, today }),
      },
    })
  }

  // GET /me/profile-stats: the user card, solved against totals by difficulty, the acceptance rate and the last accepted submissions
  // five reads, started together (the user row is already loaded by the sign-in guard): the reader's problem ticks, ONE grouped count of their kept submissions by verdict and problem
  // (covered by the (userId, verdict, problem, finishedAt) index, so no row is read), the newest accepted rows, the acceptance totals from the counters, and the LLD judge's Solved
  // marks (one row per solved problem)
  // WHY the rate comes from the counters and not the rows: the rows are trimmed to 50 per problem, so a heavy reader's rate was computed from a sample; the counters hold every finished submission.
  // The solved and attempting sets still come from the kept rows plus the ticks, which is exact: an Accepted ticks the problem solved, and a trimmed row never removes the tick
  const getProfileStats = async (req, res) => {
    const userId = req.user._id
    const [ticks, groups, recentRows, totalsRows, lldPassed] = await Promise.all([
      Progress.find({ userId, kind: 'problem' }, { _id: 0, slug: 1, status: 1 }).lean(),
      // `assisted` is in the group key so an Accepted solved with the solution is told apart from a clean one without reading any row
      Submission.aggregate([{ $match: { userId } }, { $group: { _id: { verdict: '$verdict', problem: '$problem', assisted: { $eq: ['$solvedWithSolution', true] } }, n: { $sum: 1 } } }]),
      // newest first by the (userId, createdAt, verdict) index, stopping after ten, so a reader with thousands of submissions still reads ten rows
      Submission.find({ userId, verdict: 'Accepted', solvedWithSolution: { $ne: true } }, { problem: 1, createdAt: 1, finishedAt: 1 }).sort({ createdAt: -1 }).limit(RECENT_LIMIT).lean(),
      UserActivity.aggregate([{ $match: { userId } }, { $group: { _id: null, submissions: { $sum: '$submissions' }, accepted: { $sum: '$accepted' }, unjudged: { $sum: '$unjudged' } } }]),
      lldSubmissions.passedProblems(userId),
    ])
    // WHY the judge's own failures are taken out of the rate: they are not the reader's wrong answers (see models/UserActivity.js)
    const t = totalsRows[0] || { submissions: 0, accepted: 0, unjudged: 0 }
    const counted = t.submissions - t.unjudged
    const accepted = t.accepted

    const known = (slug) => problemStore.bySlug.has(slug)
    // "solved" is an Accepted submission or the reader's own solved tick (API-DESIGN 3.4: Accepted marks solved on its own, and the tick is still the reader's word)
    // a slug removed from the content is skipped so the counts can never exceed the totals
    const solved = new Set()
    const touched = new Set()
    // WHY a solution-assisted Accepted is "touched" and not "solved": it is not a clean solve, so the problem counts as attempting until the reader solves it cleanly
    for (const { _id: { verdict, problem, assisted } } of groups) {
      if (known(problem)) touched.add(problem)
      if (verdict === 'Accepted' && !assisted && known(problem)) solved.add(problem)
    }
    // a problem Solved on the LLD judge counts like an Accepted one
    for (const slug of lldPassed.keys()) if (known(slug)) solved.add(slug)
    for (const { slug, status } of ticks) {
      if (!known(slug)) continue
      if (status === 'solved') solved.add(slug)
      else touched.add(slug)
    }
    const bands = { easy: 0, medium: 0, hard: 0 }
    for (const slug of solved) bands[problemStore.bySlug.get(slug).difficulty] += 1
    const band = (d) => ({ solved: bands[d], total: totals[d] })

    res.status(200).json({
      user: { name: req.user.name ?? null, picture: req.user.picture ?? null, joinedAt: req.user.createdAt },
      solved: { all: { solved: solved.size, total: problemStore.list.length }, easy: band('easy'), medium: band('medium'), hard: band('hard') },
      // problems the reader has worked on (ticked attempted, or submitted) and not solved: LeetCode's "Attempting"
      attempting: [...touched].filter((s) => !solved.has(s)).length,
      // the rate counts every finished submission of the reader's, including removed problems', because those submissions did happen
      // rate is null (not 0) before any finished submission, so the page can say "no submissions yet" instead of a misleading 0%
      acceptance: { accepted, submissions: counted, rate: counted ? Math.round((accepted / counted) * 1000) / 1000 : null },
      // a removed problem has no title to show, so it is skipped (the list may then be shorter than ten)
      recent: recentRows.filter((r) => known(r.problem)).map((r) => {
        const p = problemStore.bySlug.get(r.problem)
        return { id: String(r._id), at: r.finishedAt || r.createdAt, problem: { slug: p.slug, number: p.number, title: p.title, difficulty: p.difficulty } }
      }),
    })
  }

  return { getActivity, getProfileStats }
}

module.exports = { createProfileController }
