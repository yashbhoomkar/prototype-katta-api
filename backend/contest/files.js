'use strict'
// Why this file exists: content/contests/<id>.json holds only the wish (times and how hard, section 3), and a wrong one must stop the start,
// not a contest half way. contentStore.js is not reused: it is keyed by `slug` and builds served bodies with ETags, a contest has neither.
const fs = require('fs')
const path = require('path')
const { PICKS_MIN, PICKS_MAX, TITLE_MAX, MAX_LENGTH_MS, POINTS_MAX } = require('./limits')

// the same shape as the judges' problem slugs: the id goes into URLs and is the draw's database _id
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/
// taken by routes of their own (GET /contests/mine), so a contest of that id could never be opened
const RESERVED_IDS = ['mine']
// UTC only: a time without Z would mean a different instant on a server in another zone
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/
// the levels the problem files use
const DIFFICULTIES = ['easy', 'medium', 'hard']
// unknown keys are refused so a misspelt one (or a hand-written problem list) is never silently ignored
const KEYS = ['title', 'start', 'end', 'pick']
const PICK_KEYS = ['difficulty', 'hld', 'lld']

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// the time in ms, or null; the round trip refuses dates like 30 February, which Date.parse would move into March unnoticed
const timeOf = (value) => {
  if (typeof value !== 'string' || !UTC.test(value)) return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 16) !== value.slice(0, 16) ? null : ms
}

// one file's errors, each naming the file and the field; counts of the pool decide whether the draw can ever succeed
const check = (obj, id, file, counts) => {
  const errors = []
  const fail = (message) => errors.push(`${file}: ${message}`)
  if (!ID.test(id)) fail('id (the file name) must match ^[a-z0-9][a-z0-9-]{0,63}$')
  if (RESERVED_IDS.includes(id)) fail(`id (the file name) "${id}" is reserved by a route`)
  if (!isObject(obj)) {
    fail('must be a JSON object')
    return errors
  }
  for (const key of Object.keys(obj)) if (!KEYS.includes(key)) fail(`unknown key "${key}"`)
  if (typeof obj.title !== 'string' || !obj.title.trim() || obj.title.length > TITLE_MAX) fail(`title must be a non-empty string of at most ${TITLE_MAX} characters`)
  const start = timeOf(obj.start)
  const end = timeOf(obj.end)
  if (start === null) fail('start must be an ISO UTC time ending in Z')
  if (end === null) fail('end must be an ISO UTC time ending in Z')
  if (start !== null && end !== null) {
    if (end <= start) fail('end must be after start')
    else if (end - start > MAX_LENGTH_MS) fail('end must be at most 24 hours after start')
  }
  if (!Array.isArray(obj.pick) || obj.pick.length < PICKS_MIN || obj.pick.length > PICKS_MAX) {
    fail(`pick must list ${PICKS_MIN} to ${PICKS_MAX} problems`)
    return errors
  }
  const wanted = new Map()
  obj.pick.forEach((p, i) => {
    if (!isObject(p)) return fail(`pick[${i}] must be an object`)
    for (const key of Object.keys(p)) if (!PICK_KEYS.includes(key)) fail(`pick[${i}] unknown key "${key}"`)
    if (!DIFFICULTIES.includes(p.difficulty)) fail(`pick[${i}].difficulty must be ${DIFFICULTIES.join(', ')}`)
    else wanted.set(p.difficulty, (wanted.get(p.difficulty) || 0) + 1)
    // positive, so a solved half always shows in the ranking
    for (const half of ['hld', 'lld']) {
      if (!Number.isInteger(p[half]) || p[half] < 1 || p[half] > POINTS_MAX) fail(`pick[${i}].${half} must be a whole number from 1 to ${POINTS_MAX}`)
    }
  })
  // without enough problems the draw would fail at the start time, when nobody can fix it calmly
  for (const [difficulty, n] of wanted) {
    const have = counts.get(difficulty) || 0
    if (have < n) fail(`pick asks for ${n} ${difficulty} problems, only ${have} can be judged`)
  }
  return errors
}

// frozen all the way down: every request shares these objects, and one that changed them would change the contest for all
const freeze = (value) => {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(freeze)
    Object.freeze(value)
  }
  return value
}

// read once at startup, like the other content; every error of every file is thrown at once so one deploy shows all fixes
const loadContests = (dir, pool) => {
  const errors = []
  const list = []
  const counts = new Map()
  for (const p of pool) counts.set(p.difficulty, (counts.get(p.difficulty) || 0) + 1)
  // no folder means no contest is planned (the normal state until the owner sets a date), so it is not an error
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []
  for (const name of names) {
    // dotfiles (.DS_Store) are not content
    if (name.startsWith('.')) continue
    if (!name.endsWith('.json')) {
      errors.push(`${name}: only .json files are allowed`)
      continue
    }
    let obj
    try {
      obj = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
    } catch (err) {
      errors.push(`${name}: invalid JSON (${err.message})`)
      continue
    }
    const id = name.slice(0, -'.json'.length)
    const found = check(obj, id, name, counts)
    if (found.length) errors.push(...found)
    else list.push({ id, title: obj.title, start: Date.parse(obj.start), end: Date.parse(obj.end), pick: obj.pick })
  }
  if (errors.length) throw new Error(`Contest load failed:\n${errors.map((e) => `- ${e}`).join('\n')}`)
  list.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1))
  freeze(list)
  // no prototype: the key comes from a URL, so "constructor" must find nothing; an object, not a Map, because a Map cannot be frozen
  const byId = Object.assign(Object.create(null), Object.fromEntries(list.map((c) => [c.id, c])))
  return Object.freeze({ list, byId: Object.freeze(byId) })
}

// only problems with a server judge for both halves can be drawn, else a half would be unsolvable; isJudged is injected (server.js knows the judges)
// the title rides along so a contest page needs no second lookup (a made-up test store may have none)
const contestPool = (problemStore, isJudged) =>
  problemStore.list.filter((p) => isJudged(p.slug)).map((p) => ({ slug: p.slug, difficulty: p.data.difficulty, ...(p.title && { title: p.title }) }))

// "judged" means both judges have their problem file under this folder (content/problems2, or PROBLEMS2_DIR)
const judgedIn = (root) => (slug) => ['hld', 'lld'].every((half) => fs.existsSync(path.join(root, slug, half, `${half}.yaml`)))

module.exports = { loadContests, contestPool, judgedIn }
