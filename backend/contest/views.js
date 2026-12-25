'use strict'
// Why this file exists: everything a contest answer shows is built here, field by field, so a user id or an entry id cannot slip out with a row.
const { stateAt, windowOf } = require('./clock')

const iso = (t) => new Date(t).toISOString()

// built from the file alone: how many and how hard is public (section 1), which problems is not
const contestView = (contest, t) => ({
  id: contest.id,
  title: contest.title,
  start: iso(contest.start),
  end: iso(contest.end),
  state: stateAt(contest, t),
  count: contest.pick.length,
  difficulties: contest.pick.map((p) => p.difficulty),
})

// score is scoreEntry()'s result, null before the start when there is nothing to score
const totals = (score) => (score ? { points: score.points, seconds: score.seconds } : {})

const entryView = (entry, score) => ({ name: entry.name, ...totals(score) })

// a virtual run has its own clock, so its times and state come with it
const virtualView = (contest, entry, t, score) => ({
  name: entry.name,
  startedAt: iso(entry.startedAt),
  endsAt: iso(entry.endsAt),
  state: stateAt(windowOf(contest, entry), t),
  ...totals(score),
})

// one word per half for the page: solved wins over a still pending try, since Submits after a solve change nothing (rule 5)
const halfView = ({ solvedAt, wrong, pending }) => ({ state: solvedAt !== null ? 'solved' : pending ? 'pending' : 'open', wrong, solvedAt })

const ownHalves = (score, i) => (score ? { hld: halfView(score.halves[i].hld), lld: halfView(score.halves[i].lld) } : null)

// called only with a stored draw, which exists only from the start on
const problemViews = (draw, titles, { live, virtual }) => draw.problems.map(({ slug, difficulty, hld, lld }, i) => ({
  slug,
  // a problem removed since the draw still shows as something
  title: titles.get(slug) || slug,
  difficulty,
  hld,
  lld,
  own: { live: ownHalves(live, i), virtual: ownHalves(virtual, i) },
}))

// the public row: name and results only (section 6)
const rankingRow = ({ rank, entry, points, seconds, halves }) => ({ rank, name: entry.name, points, seconds, halves })

module.exports = { iso, contestView, entryView, virtualView, problemViews, rankingRow }
