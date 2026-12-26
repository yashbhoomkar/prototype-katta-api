'use strict'
// Why this file exists: rule 3 would punish a reader for our full queue, so a contest Submit refused as busy keeps its received time for a
// retry of the same content (36-CONTEST-PLAN.md section 5). Memory only: a restart forgets the holds, which is accepted (it lasts 2 minutes
// and the reader simply submits again with the new time).
const crypto = require('node:crypto')
const { HOLD_MS } = require('./limits')

// what each judge reads of a body; anything else a reader sends (a time, a result) is not content and cannot make two Submits differ
const JUDGED = { hld: ['design'], lld: ['drawing', 'names', 'files', 'language'] }

// keys sorted at every level, so the same drawing serialised in another order is still the same content
const sorted = (key, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v)

// null when it cannot be hashed (absurdly deep JSON overflows): such a body never matches a hold
const contentHash = (half, body) => {
  try {
    return crypto.createHash('sha256').update(JSON.stringify(JUDGED[half].map((field) => (body ? body[field] : null)), sorted)).digest('hex')
  } catch {
    return null
  }
}

// one hold per reader, contest, problem and half, which also bounds the map
const holdKey = (userId, contestId, slug, half) => `${userId}/${contestId}/${slug}/${half}`

function createHolds({ now }) {
  const map = new Map()
  const SWEEP_MS = 60 * 1000
  let nextSweep = 0

  // expired holds of readers who never came back are dropped here, at most once a minute, so no timer is needed
  const sweep = (t) => {
    if (t < nextSweep) return
    nextSweep = t + SWEEP_MS
    for (const [key, hold] of map) if (hold.until <= t) map.delete(key)
  }

  const get = (key) => {
    const t = now()
    sweep(t)
    const hold = map.get(key)
    if (!hold || hold.until > t) return hold || null
    map.delete(key)
    return null
  }

  // also the renewal: refused as busy again keeps the first time and runs the 2 minutes from now
  const set = (key, { contestId, receivedAt, hash, entry }) => {
    const t = now()
    sweep(t)
    if (hash) map.set(key, { contestId, receivedAt, hash, entry, until: t + HOLD_MS })
  }

  // only live ones can still add to a ranking
  const openIn = (contestId) => {
    const t = now()
    for (const hold of map.values()) if (hold.contestId === contestId && hold.entry.kind === 'live' && hold.until > t) return true
    return false
  }

  return { get, set, remove: (key) => map.delete(key), openIn }
}

module.exports = { createHolds, contentHash, holdKey }
