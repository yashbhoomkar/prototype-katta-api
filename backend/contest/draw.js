'use strict'
// Why this file exists: the API repo is public, so no file may name the problems (section 3). The server draws them at the first request
// after the start and stores the draw.
const crypto = require('crypto')
const repo = require('./repo')
const { RECENT_CONTESTS } = require('./limits')

// pure: one random problem per pick. randomInt defaults to crypto's because Math.random's next values can be predicted, and so the set
const pickProblems = ({ pick, pool, avoid = new Set(), randomInt = crypto.randomInt }) => {
  const taken = new Set()
  return pick.map(({ difficulty, hld, lld }) => {
    const left = pool.filter((p) => p.difficulty === difficulty && !taken.has(p.slug))
    if (!left.length) throw new Error(`Not enough ${difficulty} problems to draw`)
    // unused ones are taken while any remain; a recent one only fills what is then missing, so the draw never fails for being picky
    const fresh = left.filter((p) => !avoid.has(p.slug))
    const from = fresh.length ? fresh : left
    const { slug } = from[randomInt(from.length)]
    taken.add(slug)
    // the points are stored with the problem, so a later edit of the file cannot change a contest that has begun
    return { slug, difficulty, hld, lld }
  })
}

// one per server; get(contest) gives the stored draw, making it if the contest has started and has none
const createDraws = ({ pool, now, randomInt }) => {
  // a draw never changes once stored, so it is read once and kept
  const drawn = new Map()
  // one attempt per contest at a time: the first requests after the start arrive together
  const pending = new Map()

  const load = async (contest) => {
    const stored = await repo.findDraw(contest.id)
    if (stored) return stored
    const recent = await repo.recentDraws(RECENT_CONTESTS, contest.id)
    const avoid = new Set(recent.flatMap((d) => d.problems.map((p) => p.slug)))
    const draw = { _id: contest.id, problems: pickProblems({ pick: contest.pick, pool, avoid, randomInt }), drawnAt: new Date(now()) }
    try {
      await repo.insertDraw(draw)
      return draw
    } catch (err) {
      // duplicate _id: another server drew first, and its draw is the contest's (two servers cannot draw twice)
      if (err.code !== 11000) throw err
      return repo.findDraw(contest.id)
    }
  }

  const get = async (contest) => {
    // THE guard: before the start nothing is drawn or read, so no route can show a problem early
    if (now() < contest.start) return null
    if (drawn.has(contest.id)) return drawn.get(contest.id)
    if (!pending.has(contest.id)) {
      pending.set(contest.id, load(contest)
        .then((draw) => {
          drawn.set(contest.id, draw)
          return draw
        })
        // cleared either way, so a failed attempt (database down) is tried again by the next request
        .finally(() => pending.delete(contest.id)))
    }
    return pending.get(contest.id)
  }

  // for lists of many contests: only what is already drawn, so a list read can never create a draw; the rest is read in one query
  const stored = async (contests) => {
    const t = now()
    // the same guard as get(): before the start nothing is read
    const started = contests.filter((c) => t >= c.start)
    const missing = started.filter((c) => !drawn.has(c.id)).map((c) => c.id)
    // kept, as a draw never changes once stored
    if (missing.length) for (const draw of await repo.findDraws(missing)) drawn.set(draw._id, draw)
    return new Map(started.filter((c) => drawn.has(c.id)).map((c) => [c.id, drawn.get(c.id)]))
  }

  return { get, stored }
}

module.exports = { pickProblems, createDraws }
