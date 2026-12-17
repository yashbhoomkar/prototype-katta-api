'use strict'
// Why this file exists: new_id() must give the same ids in every run, in the browser and on the server (JUDGE.md 4, 6).

// FNV-1a over the seed text: turns the fixed text seed into the 32-bit number the generator needs, the same in every engine.
const hashSeed = (text) => {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

// mulberry32: a tiny generator whose output is fully specified by integer arithmetic, so no engine can differ.
const mulberry32 = (seed) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

class IdGenerator {
  constructor(seedText) {
    this.rand = mulberry32(hashSeed(seedText))
  }

  // 12 hex digits (48 bits): short enough to read in a failure message, long enough that two ids in one scenario never collide in practice
  next() {
    const hex = (n, width) => Math.floor(n * 16 ** width).toString(16).padStart(width, '0')
    return `id_${hex(this.rand(), 6)}${hex(this.rand(), 6)}`
  }
}

module.exports = { IdGenerator, hashSeed, mulberry32 }
