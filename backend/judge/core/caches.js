'use strict'
// Why this file exists: JUDGE.md 5.3 says a cache has a real TTL on the virtual clock and real eviction at
// max_items, so a design that forgets to set a TTL or sizes a cache too small fails the way it would for real.
const { SdkError } = require('./errors')
const { keyOf, clone } = require('./values')

const EVICTIONS = ['lru', 'lfu', 'fifo']

class CacheState {
  // settings: { ttl_seconds, eviction, max_items } from the reader's Cache(...) line; clock: the virtual clock
  constructor(name, settings, clock) {
    this.name = name
    this.ttl = settings.ttl_seconds ?? null
    this.eviction = settings.eviction || 'lru'
    this.maxItems = settings.max_items ?? null
    this.clock = clock
    // key text -> { value, expires, hits }; a Map in insertion order doubles as the LRU and FIFO order
    this.entries = new Map()
  }

  // a miss is null (the reader's None); an expired entry is removed on the way, so TTLs need no sweeper
  get(key) {
    const k = keyOf(key)
    const e = this.entries.get(k)
    if (!e) return { value: null, hit: false }
    if (e.expires !== null && this.clock.now() >= e.expires) {
      this.entries.delete(k)
      return { value: null, hit: false }
    }
    e.hits += 1
    if (this.eviction === 'lru') {
      // moving the entry to the end makes the first entry the least recently used
      this.entries.delete(k)
      this.entries.set(k, e)
    }
    return { value: clone(e.value), hit: true }
  }

  // set(key, value, ttl): ttl in seconds overrides the file's ttl_seconds; None (null) uses the file's
  set(key, value, ttl) {
    // Why checked here: the Cache(...) line is validated by the SDK, but a per-call ttl reaches the supervisor as it was
    // typed. A string would make `now + ttl` a string, a negative one an entry that is dead on arrival, and a bool
    // (true is 1 to JavaScript) a one-second ttl nobody asked for; each is the reader's mistake, so each is theirs to see.
    if (ttl !== null && ttl !== undefined && (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0)) throw new SdkError('ValueError', 'ttl must be a positive number of seconds or None')
    const k = keyOf(key)
    const seconds = ttl === null || ttl === undefined ? this.ttl : ttl
    const prior = this.entries.get(k)
    if (prior && this.eviction !== 'fifo') this.entries.delete(k) // re-inserting moves it to the end; fifo keeps its place
    // Why the old hit count is kept: an overwrite is not a fresh entry, and resetting it to 0 would make the hottest key
    // of an lfu cache the first victim just because it was refreshed.
    this.entries.set(k, { value: clone(value), expires: seconds === null ? null : this.clock.now() + seconds, hits: prior ? prior.hits : 0 })
    if (this.maxItems !== null && this.entries.size > this.maxItems) this._evict(k)
  }

  delete(key) {
    return this.entries.delete(keyOf(key))
  }

  // makes room: lru and fifo drop the first entry; lfu drops the least used one (the oldest among equals).
  // The entry just written is never the victim, or max_items=1 would store nothing.
  _evict(justSet) {
    let victim = null
    if (this.eviction === 'lfu') {
      let best = Infinity
      for (const [k, e] of this.entries) {
        if (k !== justSet && e.hits < best) {
          best = e.hits
          victim = k
        }
      }
    } else {
      for (const k of this.entries.keys()) {
        if (k !== justSet) {
          victim = k
          break
        }
      }
    }
    if (victim !== null) this.entries.delete(victim)
  }

  // the "flush every cache" fault (JUDGE.md 5.3.1)
  flush() {
    this.entries.clear()
  }

  size() {
    return this.entries.size
  }
}

module.exports = { CacheState, EVICTIONS }
