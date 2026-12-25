'use strict'
// Why this file exists: the rules of section 2 as pure functions (no database), so the ranking, the virtual result and the tests use one definition.
const { PENALTY_MS } = require('./limits')

const HALVES = ['hld', 'lld']

// times are shown and compared in whole seconds, so two readers the page shows as equal are equal
const secondsSince = (start, t) => Math.floor((t - start) / 1000)

// one half's state from its Submits; 'void' (our judge failed, rule 4) counts for nothing anywhere
// `opens` is the time from which the half can count, null when it cannot: a Submit from before it is ignored, right or wrong
const halfOf = (all, opens) => {
  const submits = opens === null ? all : all.filter((s) => Number(s.receivedAt) >= opens)
  // the earliest right one by received time, not by which was judged first; none if the half cannot count
  let solved = null
  if (opens !== null) {
    for (const s of submits) if (s.state === 'right' && (solved === null || Number(s.receivedAt) < solved)) solved = Number(s.receivedAt)
  }
  // only wrong ones sent before the solve count: Submits after it change nothing (rule 5)
  const wrong = submits.filter((s) => s.state === 'wrong' && (solved === null || Number(s.receivedAt) < solved)).length
  const pending = submits.filter((s) => s.state === 'pending').length
  return { solved, wrong, pending }
}

// one reader's points, time and halves, in the draw's order
const scoreEntry = ({ problems, submits, start }) => {
  const from = Number(start)
  // grouped once; a Submit for a problem or half outside the draw is simply never looked up
  const grouped = new Map()
  for (const s of submits) {
    const key = `${s.problem}/${s.half}`
    const group = grouped.get(key)
    if (group) group.push(s)
    else grouped.set(key, [s])
  }
  let points = 0
  let last = 0
  let penalties = 0
  const halves = problems.map((problem) => {
    const out = {}
    // null until the HLD is solved, then the time from which this problem's LLD counts
    let hldSolved = null
    for (const half of HALVES) {
      // rule 1: the LLD counts only after the HLD of the same problem was solved in this contest
      const { solved, wrong, pending } = halfOf(grouped.get(`${problem.slug}/${half}`) || [], half === 'hld' ? -Infinity : hldSolved)
      if (solved !== null) {
        if (half === 'hld') hldSolved = solved
        points += problem[half]
        last = Math.max(last, solved)
        // rule 2: wrong tries cost time only on a half that was solved later
        penalties += wrong
      }
      out[half] = { solvedAt: solved === null ? null : secondsSince(from, solved), wrong, pending }
    }
    return out
  })
  // no points, no time (rule 2)
  return { points, seconds: points ? secondsSince(from, last) + penalties * (PENALTY_MS / 1000) : null, halves }
}

// more points first, then less time; 0 for readers who share a rank
const byResult = (a, b) => b.points - a.points || (a.seconds ?? 0) - (b.seconds ?? 0)

// the whole ranking from one read of entries and one of Submits (no query per reader, section 6)
const rankEntries = ({ problems, entries, submits, start }) => {
  const byEntry = new Map()
  for (const s of submits) {
    const key = String(s.entry)
    const group = byEntry.get(key)
    if (group) group.push(s)
    else byEntry.set(key, [s])
  }
  const rows = entries.map((entry) => ({ entry, ...scoreEntry({ problems, submits: byEntry.get(String(entry._id)) || [], start }) }))
  // join order then id break ties, so equal readers keep the same places on every refresh and across pages
  rows.sort((a, b) => byResult(a, b) || Number(a.entry.joinedAt) - Number(b.entry.joinedAt) || (String(a.entry._id) < String(b.entry._id) ? -1 : 1))
  // 1, 1, 3; readers with no points are listed (last) but not ranked
  rows.forEach((row, i) => {
    row.rank = !row.points ? null : i && byResult(rows[i - 1], row) === 0 ? rows[i - 1].rank : i + 1
  })
  return rows
}

// the place a virtual result would have had (section 1): it is compared with the ranking and never added to it
const placeOf = (ranked, result) => (result.points ? 1 + ranked.filter((row) => byResult(row, result) < 0).length : null)

module.exports = { scoreEntry, rankEntries, placeOf }
