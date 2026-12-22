'use strict'
// Why this file exists: on Submit the reader sees bands, not exact figures (21 sections 7.4 and 11). Only the design
// re-test (L-G14, L-G15) measures anything, so only its sentences (engine/explain.js) are rewritten here.

// Why these three: the bands 21 section 7.4 names, plus "over" for what failed
const bandOf = (percent) => (percent < 70 ? 'under 70%' : percent <= 100 ? '70-100%' : 'over 100%')

// Why written without a space before %: the pattern needs one, so banding a banded sentence changes nothing (the API
// redacts again what the runner already redacted)
const PERCENT = /(?:far over )?(\d[\d,]*(?:\.\d+)?) %/g
// Why: the measured 99th percentile is a figure of the hidden engine run; the target beside it is in the problem
const P99 = /the 99th percentile is [\d,.]+ ms, over/g

const bandText = (text) => (typeof text !== 'string' ? text
  : text.replace(P99, 'the 99th percentile is over')
    .replace(PERCENT, (all, n) => (all.startsWith('far over') ? 'over 100%' : bandOf(Number(n.replace(/,/g, ''))))))

module.exports = { bandText, bandOf }
