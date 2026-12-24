'use strict'
// Why this file exists: Submit shows the reader bands, not exact numbers (22 section 1: "under 4 %", "under 70 %", "70-100 %"), so a reader
// cannot tune a design to a hidden number. Run shows exact numbers, labelled as estimates. The band is worked out here once, in the
// judge, so every screen and the Submit route say the same words.

// Why these edges: 70 % and 100 % are the plan's; "over 100 %" is the failing band, and a part at exactly 100 % is full, not over (row 39).
// Why 4 %: our correct drawings' busiest part is 4.5 to 33 % busy at the peak, so only below 4 % is "too big" a fair hint (05-DECISIONS, 2026-12-24)
function busyBand(busy) {
  if (busy < 0.04) return 'under 4 %'
  if (busy < 0.7) return 'under 70 %'
  if (busy <= 1 + 1e-9) return '70-100 %'
  return 'over 100 %'
}

module.exports = { busyBand }
