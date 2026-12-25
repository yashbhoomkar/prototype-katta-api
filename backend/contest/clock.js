'use strict'
// Why this file exists: the one place that says when a contest is open, so every route and page agrees about the first and last instant (rule 3).
// Pure: the caller passes the time, always the server's.

// running from the start up to but not including the end: "received at the end or later: refused"
const stateAt = (contest, t) => (t < contest.start ? 'before' : t < contest.end ? 'running' : 'ended')

// a virtual run has its own private clock (section 1); a live reader, however late they joined, has the contest's
const windowOf = (contest, entry) => (entry && entry.kind === 'virtual'
  ? { start: Number(entry.startedAt), end: Number(entry.endsAt) }
  : { start: contest.start, end: contest.end })

// the same boundaries as stateAt, for the time a Submit was received (not when judging ended)
const accepts = (window, receivedAt) => Number(receivedAt) >= window.start && Number(receivedAt) < window.end

module.exports = { stateAt, windowOf, accepts }
