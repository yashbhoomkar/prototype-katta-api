// service: the date arithmetic behind the profile's submission heat map (GET /v1/me/activity). Pure functions, no database, so the time-zone and streak rules
// can be tested with plain values and the controller stays about requests.

const DAY_MS = 24 * 60 * 60 * 1000
// WHY a cap: an IANA name is at most ~30 characters; the cap and the shape check below keep a query string from reaching Intl or MongoDB as free text
const TZ_SHAPE = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/
const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/
// WHY a floor: before the product existed there is nothing to show, and it keeps `year` from asking for year 0 or 9999
const MIN_YEAR = 2020

// WHY cached: building an Intl.DateTimeFormat costs far more than formatting with it, and the set of valid zones is small and finite, so the cache cannot grow without bound
const formatters = new Map()
const formatterFor = (tz) => {
  let f = formatters.get(tz)
  if (!f) {
    // en-CA prints YYYY-MM-DD, the one shape every date here uses, so no string surgery is needed
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
    formatters.set(tz, f)
  }
  return f
}

// a valid IANA zone name or null (UTC when none is given); WHY validated here: the name goes into the aggregation as `timezone`, where a bad one is a database error (a 500)
// and not the reader's 400, and the shape check also refuses UTC offsets like "+05:30" that MongoDB accepts but the API does not promise
const parseTimeZone = (raw) => {
  if (raw === undefined) return 'UTC'
  if (typeof raw !== 'string' || raw.length > 64 || !TZ_SHAPE.test(raw)) return null
  try {
    formatterFor(raw)
    return raw
  } catch {
    return null
  }
}

// the calendar date ("YYYY-MM-DD") of an instant in a zone: "today" must be the reader's today, not the server's, or a reader in Tokyo sees yesterday's cell lit all morning
const dateInZone = (instant, tz) => formatterFor(tz).format(instant)

// date strings are compared and stepped as UTC midnights, WHY: that arithmetic has no daylight-saving gaps, so "the next day" is always +24 h
const dayNumber = (date) => Date.parse(`${date}T00:00:00Z`) / DAY_MS
const fromDayNumber = (n) => new Date(n * DAY_MS).toISOString().slice(0, 10)
const addDays = (date, n) => fromDayNumber(dayNumber(date) + n)

// the window of dates to report: a calendar year (up to today for the current one) or, by default, the 365 days ending today, like LeetCode's "past one year"
// returns null for a year that is malformed, too early or in the future
const windowFor = ({ year, today }) => {
  if (year === undefined) return { from: addDays(today, -364), to: today }
  if (typeof year !== 'string' || !/^\d{4}$/.test(year)) return null
  const y = Number(year)
  if (y < MIN_YEAR || y > Number(today.slice(0, 4))) return null
  const end = `${year}-12-31`
  return { from: `${year}-01-01`, to: end < today ? end : today }
}

// WHY a margin and not an exact conversion of the local dates to instants: the zone's offset (up to +14 h / -12 h, and it changes with daylight saving) is not known
// before the database groups, so the query reads one extra day on each side and the days outside the window are dropped after grouping; the margin is as wide as any offset needs
const queryRange = ({ from, to }) => ({ gte: new Date(dayNumber(from) * DAY_MS - DAY_MS), lt: new Date((dayNumber(to) + 1) * DAY_MS + DAY_MS) })

// longest run of consecutive dates, and the run that ends on `to` (or on the day before it, see below), from the sorted active dates
// WHY the day before counts: until the reader's day is over, an empty today is not a broken streak, only one that has not been extended yet (LeetCode shows it the same way)
// WHY current is 0 when the window ends before today: a past year has no "current" streak
const streaks = (activeDates, { to, today }) => {
  let max = 0
  let run = 0
  let previous = null
  for (const date of activeDates) {
    const n = dayNumber(date)
    run = previous !== null && n === previous + 1 ? run + 1 : 1
    if (run > max) max = run
    previous = n
  }
  // after the loop `run` is the run ending on the last active date; it is current only if that date is the window's last day or the one before it, and the window ends today
  const last = activeDates.length ? dayNumber(activeDates[activeDates.length - 1]) : null
  const current = to === today && last !== null && last >= dayNumber(to) - 1 ? run : 0
  return { maxStreak: max, currentStreak: current }
}

module.exports = { parseTimeZone, dateInZone, windowFor, queryRange, streaks, addDays, DATE_SHAPE }
