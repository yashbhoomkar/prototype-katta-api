'use strict'
// Why this file exists: on Submit the reader sees bands, not exact figures (21 sections 7.4 and 11). Only the design
// re-test (L-G14, L-G15) measures anything, so only its sentences (engine/explain.js) are rewritten here.

// Why these three: the bands 21 section 7.4 names, plus "over" for what failed
const bandOf = (percent) => (percent < 70 ? 'under 70%' : percent <= 100 ? '70-100%' : 'over 100%')

// Why bands of their own: a failure rate is far below the busy bands' first edge, so "under 70% of requests fail"
// would tell the reader nothing
const failedBandOf = (percent) => (percent < 1 ? 'under 1%' : percent < 10 ? '1-10%' : percent < 50 ? '10-50%' : '50-100%')

// Why written without a space before %: the patterns need one, so banding a banded sentence changes nothing (the API
// redacts again what the runner already redacted)
const NUMBER = String.raw`(?:far over )?(\d[\d,]*(?:\.\d+)?) %`
// Why the words after it: they are how the re-test writes a measured failure rate (unit_down, zone_down, chaos)
const FAILED = new RegExp(`${NUMBER}(?= of requests (?:still )?fail)`, 'g')
// Why the two exceptions: the error limit and the hot key's share are the problem's own figures, not measured ones, so
// they stay exact. Why the first look behind: without it a match could start inside a number ("0 %" of "10 %")
// Why every other percentage is banded (busy, miss, anything new): an unknown figure must not slip out exact
const PERCENT = new RegExp(String.raw`(?<![\d.,])(?<!the limit is |With one key taking )${NUMBER}`, 'g')
const banded = (band) => (all, n) => (all.startsWith('far over') ? 'over 100%' : band(Number(n.replace(/,/g, ''))))
// Why: the measured 99th percentile is a figure of the hidden engine run; the target beside it is in the problem
const P99 = /the 99th percentile is [\d,.]+ ms, over/g

const bandText = (text) => (typeof text !== 'string' ? text
  : text.replace(P99, 'the 99th percentile is over')
    .replace(FAILED, banded(failedBandOf))
    .replace(PERCENT, banded(bandOf)))

module.exports = { bandText, bandOf }
