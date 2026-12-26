'use strict'
// Why this file exists: what each contest route does, apart from which URL reaches it (routes.js) and what leaves the server (views.js).
const repo = require('./repo')
const { stateAt } = require('./clock')
const { checkName } = require('./names')
const { scoreEntry, placeOf } = require('./scoring')
const { iso, contestView, entryView, virtualView, problemViews, rankingRow } = require('./views')
const { PAGE_SIZE, PENALTY_MS } = require('./limits')
const { signedOutAfterWrite } = require('../services/accountDeletion')

// a whole number from 1 without sign or leading zero; anything else (also ?page=1&page=2, an array) is a bad request
const PAGE = /^[1-9]\d*$/
// starts pressed together may remove each other's run; more than this in one request means something else is wrong
const VIRTUAL_TRIES = 3

function createContestController({ contests, pool, draws, ranking, now }) {
  // once, not per request
  const titles = new Map(pool.map((p) => [p.slug, p.title]))

  // every answer carries the server's time, refusals by the guards too, so the page counts down right with a wrong clock (section 6)
  const stamp = (req, res, next) => {
    const json = res.json.bind(res)
    res.json = (body) => json({ now: iso(now()), ...body })
    next()
  }

  // hasOwn because the id comes from the URL: "constructor" must find nothing
  const requireContest = (req, res, next) => {
    const { id } = req.params
    if (!Object.hasOwn(contests.byId, id)) return res.status(404).json({ error: 'Contest not found' })
    req.contest = contests.byId[id]
    next()
  }

  // the file list only: no database, so the busiest page costs nothing and cannot show a problem
  const getList = (req, res) => {
    const t = now()
    res.json({ contests: contests.list.map((c) => contestView(c, t)) })
  }

  // one reader's points and halves for one of their runs; a virtual run counts from its own start
  const scoreOf = async (contest, draw, entry) => {
    const submits = await ranking.heal(await repo.submitsOfEntry(entry._id))
    return scoreEntry({ problems: draw.problems, submits, start: entry.kind === 'virtual' ? entry.startedAt : contest.start })
  }

  const getContest = async (req, res) => {
    const { contest, user } = req
    // one reading of the clock, so state, problems and runs in one answer agree
    const t = now()
    const state = stateAt(contest, t)
    const [entries, draw] = await Promise.all([
      user ? repo.findEntries(contest.id, user._id) : [],
      // before the start nothing is drawn or read, so this answer cannot hold a problem
      state === 'before' ? null : draws.get(contest),
    ])
    const live = entries.find((e) => e.kind === 'live')
    const virtual = entries.find((e) => e.kind === 'virtual')
    // at most two runs, read together
    const [liveScore, virtualScore] = await Promise.all([live, virtual].map((e) => (e && draw ? scoreOf(contest, draw, e) : null)))
    const virtualOut = virtual ? virtualView(contest, virtual, t, virtualScore) : null
    // the place a virtual result would have had; it is compared with the live ranking and never added to it
    if (virtualScore && state === 'ended') virtualOut.place = placeOf((await ranking.get(contest, draw.problems)).rows, virtualScore)
    res.json({
      ...contestView(contest, t),
      penaltySeconds: PENALTY_MS / 1000,
      signedIn: !!user,
      entry: live ? entryView(live, liveScore) : null,
      virtual: virtualOut,
      // no key at all before the start
      ...(draw && { problems: problemViews(draw, titles, { live: liveScore, virtual: virtualScore }) }),
    })
  }

  // every run of the reader for "My contests": three reads however many contests there are, and nothing is ever drawn here
  const getMine = async (req, res) => {
    const { user } = req
    // signed out is an ordinary answer, not an error, so the tab can ask the reader to sign in
    if (!user) return res.json({ signedIn: false, runs: [] })
    // a contest whose file is gone has no title or page to show, so its runs are left out
    const entries = (await repo.entriesOfUser(user._id)).filter((e) => Object.hasOwn(contests.byId, e.contest))
    const drawn = await draws.stored([...new Set(entries.map((e) => e.contest))].map((id) => contests.byId[id]))
    // only runs with a draw can have a result, so the others' Submits are not read
    const scored = entries.filter((e) => drawn.has(e.contest))
    // healed in one call, so pending Submits cost one lookup per judge and not one per run
    const submits = scored.length ? await ranking.heal(await repo.submitsOfEntries(scored.map((e) => e._id))) : []
    // grouped once, so no run searches all Submits
    const byEntry = new Map(scored.map((e) => [String(e._id), []]))
    for (const s of submits) byEntry.get(String(s.entry)).push(s)
    // the order of the contest list (by start), live before virtual, so the tab does not reshuffle between reads
    const order = new Map(contests.list.map((c, i) => [c.id, i]))
    entries.sort((a, b) => order.get(a.contest) - order.get(b.contest) || a.kind.localeCompare(b.kind))
    const runs = entries.map((e) => {
      const contest = contests.byId[e.contest]
      const draw = drawn.get(e.contest)
      // not started (or never drawn): nothing to score and the size of the draw is not told
      if (!draw) return { id: e.contest, kind: e.kind, points: 0, seconds: null, solved: 0, halves: null }
      // a virtual run counts from its own start, as in scoreOf
      const score = scoreEntry({ problems: draw.problems, submits: byEntry.get(String(e._id)), start: e.kind === 'virtual' ? e.startedAt : contest.start })
      const halves = score.halves.flatMap((h) => [h.hld, h.lld])
      return { id: e.contest, kind: e.kind, points: score.points, seconds: score.seconds, solved: halves.filter((h) => h.solvedAt !== null).length, halves: halves.length }
    })
    res.json({ signedIn: true, runs })
  }

  const getRanking = async (req, res) => {
    const { contest, user } = req
    const raw = req.query.page === undefined ? '1' : req.query.page
    if (typeof raw !== 'string' || !PAGE.test(raw)) return res.status(400).json({ error: 'bad_page' })
    // before the start nobody has a result and nothing may be drawn, so neither database nor draw is touched
    if (stateAt(contest, now()) === 'before') return res.json({ provisional: true, total: 0, page: 1, pages: 0, rows: [], own: null })
    const page = Number(raw)
    const draw = await draws.get(contest)
    const { rows, byUser, final } = await ranking.get(contest, draw.problems)
    const at = user ? byUser.get(String(user._id)) : undefined
    res.json({
      provisional: !final,
      total: rows.length,
      page,
      pages: Math.ceil(rows.length / PAGE_SIZE),
      rows: rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(rankingRow),
      // sent with every page so a reader always sees where they stand, and on which page
      own: at === undefined ? null : { ...rankingRow(rows[at]), page: Math.floor(at / PAGE_SIZE) + 1 },
    })
  }

  // the account may have been deleted while the write ran (it passed sign-in before the delete committed): the same guard as the judges'
  const gone = async (req, res) => {
    const { _id } = req.user
    if (!(await signedOutAfterWrite(_id, () => repo.deleteForUsers([_id])))) return false
    res.status(401).json({ error: 'Signed out' })
    return true
  }

  const postJoin = async (req, res) => {
    const { contest, user } = req
    const t = now()
    if (stateAt(contest, t) === 'ended') return res.status(409).json({ error: 'contest_over' })
    const { name, key, error } = checkName(req.body && req.body.name)
    if (error) return res.status(400).json({ error })
    const mine = async () => (await repo.findEntries(contest.id, user._id)).find((e) => e.kind === 'live')
    // joining again keeps the first name: a name in the ranking must not change under other readers
    const already = await mine()
    if (already) return res.status(200).json({ entry: entryView(already) })
    let made
    try {
      made = await repo.insertEntry({
        contest: contest.id, userId: user._id, name, nameKey: key, kind: 'live', startedAt: new Date(contest.start), endsAt: new Date(contest.end), joinedAt: new Date(t),
      })
    } catch (err) {
      // a unique index settled a race: either this reader joined in parallel (their entry is there) or someone else holds the name
      if (err.code !== 11000) throw err
      const winner = await mine()
      if (winner) return res.status(200).json({ entry: entryView(winner) })
      return res.status(409).json({ error: 'name_taken' })
    }
    if (await gone(req, res)) return
    // a cached ranking from before the join would not show the reader their own row
    ranking.addOne(contest, made)
    res.status(201).json({ entry: entryView(made) })
  }

  const postVirtual = async (req, res) => {
    const { contest, user } = req
    const t = now()
    // only after the end: before it the problems are secret or being solved against the live clock
    if (stateAt(contest, t) !== 'ended') return res.status(409).json({ error: 'contest_not_over' })
    const { name, key, error } = checkName(req.body && req.body.name)
    if (error) return res.status(400).json({ error })
    const mine = async () => (await repo.findEntries(contest.id, user._id)).find((e) => e.kind === 'virtual')
    const old = await mine()
    // one virtual run per reader and contest; the old one goes with its Submits (section 4)
    if (old) await repo.removeRun(old._id)
    let made
    for (let attempt = 1; !made; attempt += 1) {
      try {
        made = await repo.insertEntry({
          contest: contest.id, userId: user._id, name, nameKey: key, kind: 'virtual',
          // its own clock, the contest's length
          startedAt: new Date(t), endsAt: new Date(t + (contest.end - contest.start)), joinedAt: new Date(t),
        })
      } catch (err) {
        if (err.code !== 11000) throw err
        // two starts at once: the unique index kept one run, and both presses get it
        const winner = await mine()
        if (winner) return res.status(200).json({ virtual: virtualView(contest, winner, t) })
        // a third start has just removed that run, so the place is free again; bounded, so no request can go round for ever
        if (attempt === VIRTUAL_TRIES) throw err
      }
    }
    if (await gone(req, res)) return
    res.status(201).json({ virtual: virtualView(contest, made, t) })
  }

  return { stamp, requireContest, getList, getMine, getContest, getRanking, postJoin, postVirtual }
}

module.exports = { createContestController }
