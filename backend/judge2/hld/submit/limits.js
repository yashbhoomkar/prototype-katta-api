'use strict'
// Why this file exists: the Submit-for-HLD numbers in one place (21 section 11: one at a time, 10 a minute, 100 a day), so the route,
// the tests and the docs name the same figures. They are the HLD judge's own, counted on their own (21 section 11), so a reader's
// Submits for the old judge or for LLD never use them up.
module.exports = Object.freeze({
  // 21 section 11
  PER_MINUTE: 10,
  PER_DAY: 100,
  MINUTE_MS: 60 * 1000,
  DAY_MS: 24 * 60 * 60 * 1000,
  // Why 10: judging costs tens to hundreds of milliseconds of one CPU (measured on the URL shortener), so ten waiting readers is about a
  // second or two of wait; a longer line means something is wrong and the page should say "busy" (the old judge uses the same 10).
  MAX_WAITING: 10,
  // Why 100 KB: a drawing of the judged content is a few KB (hundreds of parts at most); the limit only stops a huge body being
  // buffered, and it is the app's default size, so no special parser budget is needed
  BODY_LIMIT: 100 * 1024,
  // Why these caps: a real design has tens of parts; the judge's own caps check (H-G05) judges the sensible sizes, these only stop
  // a request whose work would be absurd (every part and arrow is walked by the engine) before any judging starts
  MAX_PARTS: 300,
  MAX_ARROWS: 1500,
  // Why 20: the reader's history of Submits for one problem stays bounded (the old judge keeps 50 rows with their code; these rows hold
  // only a result, so fewer are enough to show "my last attempts")
  MAX_PER_PROBLEM: 20,
  // Retry-After hints in seconds: how long a busy line or a reader's own running Submit usually takes to clear
  BUSY_RETRY_AFTER: 5,
  PENDING_RETRY_AFTER: 2,
})
