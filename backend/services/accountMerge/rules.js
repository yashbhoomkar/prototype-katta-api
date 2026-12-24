// service: the merge rules for one person, as pure functions, so every "who wins" decision can be tested without a database (run.js does the reading and writing)
const crypto = require('node:crypto')
const mongoose = require('mongoose')
const { MAX_NOTE_LENGTH } = require('../../models/Note')

const { ObjectId } = mongoose.Types

// WHY sha256: row ids must be the same on every run, and merge_people must not store the Google subject itself
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex')
// WHY derived ids: upserted rows would otherwise get random _ids, and a stopped-then-resumed run could not end identical to an uninterrupted one
const idFor = (...parts) => new ObjectId(sha(JSON.stringify(parts.map(String))).slice(0, 24))

// WHY a missing date counts as 0: an old row without one must lose to any dated row, not crash the sort
const time = (d) => (d ? new Date(d).getTime() : 0)
// WHY ties go to priority: the owner's order (later source wins) is the only fair tie-break, and it makes the result repeatable
const newestBy = (items, at) => [...items].sort((a, b) => time(at(b)) - time(at(a)) || b.priority - a.priority)
// WHY min/max over dated values only: a missing date must not become 1970
const dates = (values) => values.filter(Boolean).map((v) => new Date(v).getTime())
const earliest = (values) => { const t = dates(values); return t.length ? new Date(Math.min(...t)) : undefined }
const latest = (values) => { const t = dates(values); return t.length ? new Date(Math.max(...t)) : undefined }
// WHY dropped, not stored as null: the raw driver would write null, which reads as "set" in $exists queries
const defined = (object) => Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined))

// WHY two reasons: test accounts must never become people, and without a Google subject there is nothing safe to join on (never email)
const skipReason = (user) => {
  if (user.test === true || (typeof user.googleSub === 'string' && user.googleSub.startsWith('test:'))) return 'test'
  return typeof user.googleSub === 'string' && user.googleSub ? null : 'noSub'
}

// WHY a fixed list: only the Lab collected these, so no other source may supply or invent them
const LAB_NAME_FIELDS = ['firstName', 'lastName', 'country', 'lastCountry']

// `users` is [{ form, priority, row }]; `role` is deliberately never read, because rights are given again by hand
const mergeUser = (users) => {
  const byLogin = newestBy(users, (u) => u.row.lastLoginAt)
  const labs = byLogin.filter((u) => u.form === 'lab')
  const out = {
    googleSub: byLogin[0].row.googleSub,
    email: byLogin[0].row.email,
    name: byLogin[0].row.name,
    picture: byLogin[0].row.picture,
    createdAt: earliest(users.map((u) => u.row.createdAt)),
    lastLoginAt: latest(users.map((u) => u.row.lastLoginAt)),
    terms: newestBy(users.filter((u) => u.row.terms), (u) => u.row.terms.at)[0]?.row.terms,
  }
  for (const field of LAB_NAME_FIELDS) out[field] = labs.find((u) => u.row[field])?.row[field]
  // WHY a refusal beats any newer yes: someone who switched ads off must never be switched back on by a merge
  const answered = labs.filter((u) => u.row.adsConsent)
  const refused = answered.filter((u) => u.row.adsConsent.ads === false)
  const chosen = newestBy(refused.length ? refused : answered, (u) => u.row.adsConsent.at)[0]
  out.adsConsent = chosen?.row.adsConsent
  // WHY the log travels with the chosen answer: it is that answer's own history
  out.adsConsentLog = (chosen || labs.find((u) => u.row.adsConsentLog))?.row.adsConsentLog
  return defined(out)
}

// one earlier_work op; WHY the id names source, kind, source row and key: each original lands once however often the run repeats
const earlier = (userId, { source, kind, rowId, key = '', problem = null, at, data }) => {
  const _id = sha([source, kind, String(rowId), key].join('|'))
  return { key: { _id }, doc: { _id, userId, source, kind, problem: typeof problem === 'string' ? problem : null, at: at ? new Date(at) : null, data } }
}

// an upsert on a unique key; WHY userId inside the key: it is the target user's id, never the source's
const keyed = (collection, key, fields) => ({ key, doc: { _id: idFor(collection, ...Object.values(key).map((v) => (v instanceof Date ? v.getTime() : v))), ...key, ...fields } })

// WHY grouped with source attached: every rule below compares rows of one key across sources
const groupRows = (sources, collection, keyOf) => {
  const groups = new Map()
  for (const { name, priority, rows } of sources) {
    for (const row of rows[collection] || []) {
      const key = keyOf(row)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push({ source: name, priority, row })
    }
  }
  return [...groups.values()]
}

// WHY a rank: a solve must never be downgraded to "attempted" by another source
const STATUS_RANK = { solved: 2 }
const mergeProgress = (userId, sources) => groupRows(sources, 'progresses', (r) => `${r.kind}|${r.slug}`).map((group) => {
  const best = group.reduce((a, b) => ((STATUS_RANK[b.row.status] || 1) > (STATUS_RANK[a.row.status] || 1) ? b : a)).row
  const at = earliest(group.filter((g) => g.row.status === best.status).map((g) => g.row.at))
  return keyed('progresses', { userId, kind: best.kind, slug: best.slug }, { status: best.status, at })
})

// WHY earliest: the marks list keeps the order the reader built it in
const mergeMarks = (userId, sources) => groupRows(sources, 'marks', (r) => r.slug).map((group) => (
  keyed('marks', { userId, slug: group[0].row.slug }, { at: earliest(group.map((g) => g.row.at)) })
))

// returns the notes and the older texts that would not fit
const mergeNotes = (userId, sources) => {
  const notes = []
  const spare = []
  for (const group of groupRows(sources, 'notes', (r) => r.slug)) {
    // WHY deduped on trimmed text, newest first: the same note copied between sites must not appear twice
    const distinct = []
    const seen = new Set()
    for (const item of newestBy(group, (g) => g.row.updatedAt)) {
      const text = item.row.text.trim()
      if (!seen.has(text)) { seen.add(text); distinct.push(item) }
    }
    const [newest, ...older] = distinct
    let text = [newest.row.text, ...older.map((o) => `From ${o.source}, ${new Date(o.row.updatedAt).toISOString().slice(0, 10)}:\n${o.row.text}`)].join('\n\n')
    // WHY not cut: a truncated note loses the reader's words, so the older ones are kept whole elsewhere
    if (text.length > MAX_NOTE_LENGTH) {
      text = newest.row.text
      for (const o of older) spare.push(earlier(userId, { source: o.source, kind: 'note', rowId: o.row._id, problem: o.row.slug, at: o.row.updatedAt, data: o.row }))
    }
    notes.push(keyed('notes', { userId, slug: newest.row.slug }, { text, updatedAt: new Date(newest.row.updatedAt) }))
  }
  return { notes, spare }
}

// WHY parsed: a cleared canvas or files half is stored as text with nothing in it, and it must not beat real work
const emptyJson = (text, parts) => {
  if (text === null || text === undefined) return true
  try {
    const doc = JSON.parse(text)
    return parts.every((p) => Object.keys(doc[p] || {}).length === 0)
  } catch {
    return false
  }
}
// one entry per half: which field holds its content, and what "nothing in it" means
const HALVES = {
  answer: { field: 'text', blank: '', empty: (v) => !String(v || '').trim() },
  canvas: { field: 'doc', blank: null, empty: (v) => emptyJson(v, ['nodes', 'groups']) },
  files: { field: 'doc', blank: null, empty: (v) => emptyJson(v, ['files', 'notes']) },
}

// returns the merged workspaces and every losing half, whole
const mergeWorkspaces = (userId, sources) => {
  const workspaces = []
  const spare = []
  for (const group of groupRows(sources, 'workspaces', (r) => r.problem)) {
    const problem = group[0].row.problem
    const fields = {}
    for (const [half, { field, blank, empty }] of Object.entries(HALVES)) {
      const work = newestBy(group.filter((g) => g.row[half] && !empty(g.row[half][field])), (g) => g.row[half].updatedAt)
      if (!work.length) {
        fields[half] = { [field]: blank, version: 0, updatedAt: null }
        continue
      }
      // WHY above every source's version: a browser still holding an old one gets a conflict, not a silent overwrite
      const version = Math.max(...group.map((g) => g.row[half]?.version || 0)) + 1
      const winner = work[0].row[half]
      fields[half] = { [field]: winner[field], version, updatedAt: winner.updatedAt }
      const kept = new Set([winner[field]])
      for (const loser of work) {
        const content = loser.row[half][field]
        if (kept.has(content)) continue
        kept.add(content)
        spare.push(earlier(userId, { source: loser.source, kind: half, rowId: loser.row._id, key: half, problem, at: loser.row[half].updatedAt, data: loser.row[half] }))
      }
    }
    workspaces.push(keyed('workspaces', { userId, problem }, { ...fields, updatedAt: latest(group.map((g) => g.row.updatedAt)) }))
  }
  return { workspaces, spare }
}

// every row of an id-keyed history collection; WHY one row per _id, highest priority: a database cloned from another holds the same rows twice
const historyRows = (sources, collection) => groupRows(sources, collection, (r) => String(r._id))
  .map((group) => group.reduce((a, b) => (b.priority > a.priority ? b : a)))

// WHY `pending` is dropped: it is the old queue's lock (one per reader), so two sources' stale queued rows would collide on the unique index
const asRow = (userId, row) => {
  const { pending, ...rest } = row
  return { key: { _id: row._id }, doc: { ...rest, userId } }
}

// WHY a suffix on the lower-priority row: {userId, clientId} is unique, and renaming the retry key (keeping the original beside it) loses nothing
const mergeSubmissions = (userId, sources) => {
  const used = new Set()
  return historyRows(sources, 'submissions').sort((a, b) => b.priority - a.priority).map(({ source, row }) => {
    const clash = used.has(row.clientId)
    used.add(row.clientId)
    return asRow(userId, clash ? { ...row, clientId: `${row.clientId}~${source}`, originalClientId: row.clientId } : row)
  })
}

// the unique key of each pass collection; the best testsVersion wins, and among equals the last pass, as recordPassed keeps "last pass wins"
const mergePassed = (userId, sources, collection, fields) => groupRows(sources, collection, (r) => fields.map((f) => r[f]).join('|')).map((group) => {
  const best = group.reduce((a, b) => {
    const gap = b.row.testsVersion - a.row.testsVersion || time(b.row.passedAt) - time(a.row.passedAt) || b.priority - a.priority
    return gap > 0 ? b : a
  }).row
  const { _id, userId: _old, ...rest } = best
  const key = { userId, ...Object.fromEntries(fields.map((f) => [f, best[f]])) }
  for (const f of fields) delete rest[f]
  return keyed(collection, key, rest)
})

// WHY the four counters are summed: each source counted different submissions
const COUNTERS = ['submissions', 'accepted', 'unjudged', 'assisted']
const mergeActivity = (userId, sources) => groupRows(sources, 'useractivities', (r) => time(r.slot)).map((group) => (
  keyed('useractivities', { userId, slot: new Date(group[0].row.slot) }, Object.fromEntries(COUNTERS.map((c) => [c, group.reduce((n, g) => n + (g.row[c] || 0), 0)])))
))

// per-problem totals over the site sources; WHY the Lab's are left out: another judge, other tests
const mergeStats = (rows) => {
  const sums = new Map()
  for (const row of rows) {
    const sum = sums.get(row.slug) || { submissions: 0, accepted: 0 }
    sums.set(row.slug, { submissions: sum.submissions + (row.submissions || 0), accepted: sum.accepted + (row.accepted || 0) })
  }
  return [...sums].map(([slug, sum]) => keyed('problemstats', { slug }, sum))
}

// WHY a deletion covers versions saved up to it: the Lab's own sync rule, so a design the reader deleted stays deleted
const labEarlier = (userId, { name, rows }) => {
  const out = []
  for (const lab of rows.lab || []) {
    const deleted = new Map()
    for (const x of lab.deleted || []) deleted.set(x.id, Math.max(x.at, deleted.get(x.id) || 0))
    for (const d of lab.designs || []) {
      if (deleted.has(d.id) && !(d.updated > deleted.get(d.id))) continue
      out.push(earlier(userId, { source: name, kind: 'design', rowId: lab._id, key: d.id, problem: d.problem || d.challenge, at: d.updated, data: d }))
    }
    // WHY only when something is in it: every synced account has an empty progress object
    if (Object.values(lab.progress || {}).some((part) => Object.keys(part || {}).length)) {
      out.push(earlier(userId, { source: name, kind: 'progress', rowId: lab._id, at: lab.updatedAt, data: lab.progress }))
    }
  }
  // WHY never a pass: these were judged by the Lab's judge on other tests
  for (const row of rows.submissions || []) out.push(earlier(userId, { source: name, kind: 'result', rowId: row._id, problem: row.slug, at: row.at, data: row }))
  for (const row of rows.practice_submissions || []) out.push(earlier(userId, { source: name, kind: 'practice', rowId: row._id, problem: row.problem_id, at: row.created_at, data: row }))
  return out
}

// `sources` is [{ name, form, priority, users: [row], rows: { collection: [row] } }] for ONE person; returns the ops per target collection
const mergePerson = (userId, sources) => {
  const site = sources.filter((s) => s.form === 'site')
  const { notes, spare: spareNotes } = mergeNotes(userId, site)
  const { workspaces, spare: spareHalves } = mergeWorkspaces(userId, site)
  // WHY only done: a queued or running row has no verdict and no runner will pick it up from here
  const lld = historyRows(site, 'lld_submissions')
  const users = sources.flatMap((s) => s.users.map((row) => ({ form: s.form, priority: s.priority, row })))
  const user = mergeUser(users)
  return {
    lldLeft: lld.filter((g) => g.row.status !== 'done').length,
    ops: {
      // WHY keyed on googleSub: a person who already signed in on the target keeps their row and id
      users: [{ key: { googleSub: user.googleSub }, doc: { _id: userId, ...user } }],
      progresses: mergeProgress(userId, site),
      marks: mergeMarks(userId, site),
      notes,
      workspaces,
      submissions: mergeSubmissions(userId, site),
      hld_submissions: historyRows(site, 'hld_submissions').map((g) => asRow(userId, g.row)),
      lld_submissions: lld.filter((g) => g.row.status === 'done').map((g) => asRow(userId, g.row)),
      hld_passed: mergePassed(userId, site, 'hld_passed', ['problem', 'drawingHash']),
      lld_passed: mergePassed(userId, site, 'lld_passed', ['problem']),
      useractivities: mergeActivity(userId, site),
      earlier_work: [...spareNotes, ...spareHalves, ...sources.filter((s) => s.form === 'lab').flatMap((s) => labEarlier(userId, s))],
    },
  }
}

module.exports = { sha, skipReason, mergeUser, mergePerson, mergeStats }
