"""Five-field unix-cron and `every:` intervals for the scheduler part (24-FORMATS.md section 13, Decision B15).

Why its own file: parsing an expression and finding its next fire time is pure calendar arithmetic with no part state;
the schema checks it once at load and the part asks it for the next time on every fire.

The dialect is Cloud Scheduler's (and crontab's) five fields [S188]: `minute hour day-of-month month day-of-week`,
with `*`, numbers, ranges `a-b`, lists `a,b`, steps `*/n` and `a-b/n`, month names JAN-DEC and day names SUN-SAT
(any case), and day-of-week 0-7 where 0 and 7 are both Sunday. The other clouds' spellings (EventBridge's six fields
with a year and `?`, Azure's six fields with seconds first) are refused with a hint saying what to change (13.2 table).

Why no datetime: the next fire is found with integer day arithmetic (Hinnant's civil-date formulas), which is exact,
the same in Pyodide and CPython, and costs a handful of operations per fire instead of building datetime objects.
"""

import re


class CronError(ValueError):
    """A bad expression; the schema adds the schedule's name and the line. Why ValueError: it is a bad value."""


# Why these bounds: crontab(5) and Cloud Scheduler's ranges [S188]; day-of-week admits 7 as a second Sunday.
FIELDS = (("minute", 0, 59), ("hour", 0, 23), ("day-of-month", 1, 31), ("month", 1, 12), ("day-of-week", 0, 7))
# Why names only in two fields: crontab and Cloud Scheduler accept names for months and week days only [S188].
_NAMES = {
    3: {n: i + 1 for i, n in enumerate(("JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV",
                                        "DEC"))},
    4: {n: i for i, n in enumerate(("SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"))},
}
# Why 28 years: the Gregorian weekday-and-leap pattern repeats every 28 years between century years, so any date that
# can ever match (February 29 on a Monday included) occurs within it; a search that finds nothing in that horizon is a
# date that never exists, such as `0 0 31 2 *`, and is refused at load instead of looping.
HORIZON_YEARS = 28
# Why a translation table for the macros: crontab's `@daily` style is refused first (13.2), and the message gives the
# five fields to write instead, so the reader does not have to look them up.
_MACROS = {"@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *", "@monthly": "0 0 1 * *", "@weekly": "0 0 * * 0",
           "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@hourly": "0 * * * *"}
# Why: Quartz and EventBridge write "last day", "nearest weekday" and "nth weekday" this way; none is five-field cron
_LW_TOKEN = re.compile(r"^(\d*L|\d*W|LW)$")
# Why a four-digit number marks a year: EventBridge's sixth field is the year [S184]; Azure's sixth is day-of-week.
_YEARISH = re.compile(r"\d{4}")
# Why these units: EventBridge's `rate(value unit)` units are minutes, hours and days [S184]; singular or plural.
_EVERY = re.compile(r"^\s*(\d+)\s+(minute|minutes|hour|hours|day|days)\s*$", re.I)
_UNIT_MS = {"minute": 60_000, "hour": 3_600_000, "day": 86_400_000}
_SECONDS = re.compile(r"^\s*\d+\s+(second|seconds|sec|secs|s)\s*$", re.I)


# ---- calendar arithmetic (proleptic Gregorian, days since 1970-01-01) -----------------------------------------------
def days_from_civil(y, m, d):
    """Days since 1970-01-01 of a date. Why Hinnant's formula: exact integer arithmetic for any year."""
    y -= m <= 2
    era = y // 400
    yoe = y - era * 400
    doy = (153 * (m + (-3 if m > 2 else 9)) + 2) // 5 + d - 1
    doe = yoe * 365 + yoe // 4 - yoe // 100 + doy
    return era * 146097 + doe - 719468


def civil_from_days(z):
    """(year, month, day) of a day number. Why: the next fire starts from "now" on the calendar, a day number here."""
    z += 719468
    era = z // 146097
    doe = z - era * 146097
    yoe = (doe - doe // 1460 + doe // 36524 - doe // 146096) // 365
    doy = doe - (365 * yoe + yoe // 4 - yoe // 100)
    mp = (5 * doy + 2) // 153
    d = doy - (153 * mp + 2) // 5 + 1
    m = mp + (3 if mp < 10 else -9)
    return yoe + era * 400 + (m <= 2), m, d


# Why: February's length decides whether `29 2` matches this year
def days_in_month(y, m):
    if m == 2:
        return 29 if (y % 4 == 0 and y % 100 != 0) or y % 400 == 0 else 28
    return 30 if m in (4, 6, 9, 11) else 31


# Why Sunday = 0: cron's day-of-week numbering; 1970-01-01 was a Thursday (4)
def weekday(days):
    return (days + 4) % 7


def iso_minute(minute):
    """A minute number as `YYYY-MM-DDTHH:MM:00Z` (or local time); for snapshots and messages a reader can check."""
    days, rem = divmod(minute, 1440)
    y, m, d = civil_from_days(days)
    return "%04d-%02d-%02dT%02d:%02d:00" % (y, m, d, rem // 60, rem % 60)


# ---- parsing -----------------------------------------------------------------------------------------------------
def _value(token, index, name, lo, hi):
    """One number or name of a field, checked against the field's range. Why its own function: the out-of-range
    message must name the field and its bounds the same way for single values and both ends of a range."""
    names = _NAMES.get(index)
    if token.isdigit():
        v = int(token)
    elif names is not None and token.upper() in names:
        v = names[token.upper()]
    elif token.isalpha() and names is None:
        raise CronError(f"field {index + 1} ({name}): {token!r} is a name; names are allowed only in month and "
                        "day-of-week")
    elif token.isalpha():
        raise CronError(f"field {index + 1} ({name}): {token!r} is not one of "
                        f"{'JAN to DEC' if index == 3 else 'SUN to SAT'}")
    else:
        raise CronError(f"field {index + 1} ({name}): {token!r} is not a number")
    if not lo <= v <= hi:
        raise CronError(f"field {index + 1} ({name}): {v} is out of range {lo} to {hi}")
    return v


def _refuse_tokens(text, index, name):
    """Refuse the other dialects' special characters with what they mean, before any number is read.

    Why first: `?`, `L`, `W` and `#` are valid on EventBridge or Quartz, so the reader needs to hear that they are
    another cloud's syntax (13.2 "Refused first"), not that they are "not a number".
    """
    if "?" in text:
        raise CronError(f"field {index + 1} ({name}): '?' is EventBridge's 'no specific value'; five-field cron has "
                        "none, write * instead")
    if "#" in text:
        raise CronError(f"field {index + 1} ({name}): '#' (the nth weekday of the month) is not available; list the "
                        "days of the month instead, such as 1-7 with a day-of-week")
    for token in re.split(r"[,\-/]", text):
        if _LW_TOKEN.match(token.upper()) and token.upper() not in _NAMES.get(index, {}):
            raise CronError(f"field {index + 1} ({name}): 'L' and 'W' (last day, nearest weekday) are not available "
                            "yet; pick fixed days such as 28-31 and check the date in your code")


def _field(text, index):
    """The set of values one field allows, plus whether it was written starting with `*`. Why the set: a fire time
    is checked by membership; why the star flag: crontab's day rule depends on how the field was written."""
    name, lo, hi = FIELDS[index]
    _refuse_tokens(text, index, name)
    # Why 6 for a bare `*` in day-of-week: 7 is only an alias of Sunday (0), so the full week is 0 to 6.
    star_hi = 6 if index == 4 else hi
    values = set()
    for item in text.split(","):
        if not item:
            raise CronError(f"field {index + 1} ({name}): an empty item in the list {text!r}")
        base, slash, step_text = item.partition("/")
        step = 1
        if slash:
            if not step_text.isdigit() or int(step_text) == 0:
                raise CronError(f"field {index + 1} ({name}): the step in {item!r} must be a whole number of 1 or more")
            step = int(step_text)
        if base == "*":
            a, b = lo, star_hi
        elif "-" in base:
            left, _, right = base.partition("-")
            a, b = _value(left, index, name, lo, hi), _value(right, index, name, lo, hi)
            if a > b:
                # Why refused (not wrapped round): crontab treats a backwards range as an error, and a wrap such as
                # FRI-MON means different things in different tools.
                raise CronError(f"field {index + 1} ({name}): the range {base!r} runs backwards; write it as two "
                                "ranges in a list, such as 22-23,0-2")
        else:
            a = _value(base, index, name, lo, hi)
            if slash:
                # Why refused: `5/15` means "from 5 to the end every 15" in some tools and is an error in others.
                raise CronError(f"field {index + 1} ({name}): write a step on a range, such as {a}-{hi}/{step} or "
                                f"*/{step}, not {item!r}")
            b = a
        values.update(range(a, b + 1, step))
    if index == 4 and 7 in values:
        values.discard(7)
        values.add(0)   # Why: 7 and 0 are both Sunday [S188]
    return frozenset(values), text.startswith("*")


def _wrong_count(fields, text):
    """The refusal for a field count other than five. Why a hint per dialect (13.2 table): a six-field cron is almost
    always copied from EventBridge or Azure, and the reader needs to know which field to drop."""
    n = len(fields)
    if n == 6:
        if "?" in text or _YEARISH.search(fields[5]):
            raise CronError("six fields with a year last is EventBridge's cron(...); here cron has five fields: drop "
                            "the year, write * where it has ?, and number day-of-week 0-6 from Sunday (EventBridge's "
                            "1-7 starts at Sunday = 1)")
        raise CronError("six fields with seconds first is Azure's NCRONTAB ({second} {minute} {hour} {day} {month} "
                        "{day-of-week}); here cron has five fields: drop the seconds field (the finest step is one "
                        "minute). If it is EventBridge's cron with a year last, drop the year instead")
    raise CronError(f"a cron here has five fields (minute hour day-of-month month day-of-week), got {n}: {text!r}")


class Cron:
    """A parsed five-field expression and its next fire time, found arithmetically.

    Why lookup tables: `next_after` asks "the first allowed hour at or after h" many times; a 25-entry table built once
    answers in one index, so finding the next fire never walks minute by minute.
    """

    __slots__ = ("text", "minutes", "hours", "doms", "months", "dows", "dom_star", "dow_star", "_next_minute",
                 "_next_hour", "_next_month", "_first_minute")

    # Why parse in the constructor: a Cron object is always a valid expression
    def __init__(self, text):
        if not isinstance(text, str) or not text.strip():
            raise CronError("cron must be text with five fields, such as \"0 3 * * *\"")
        text = text.strip()
        low = text.lower()
        if low.startswith("@"):
            five = _MACROS.get(low.split()[0])
            raise CronError(f"{text.split()[0]} shortcuts are not available; write five fields" +
                            (f": {five}" if five else " (minute hour day-of-month month day-of-week)"))
        if low.startswith("cron("):
            raise CronError("cron(...) is EventBridge's wrapper; write the fields without it, five of them (drop the "
                            "year field)")
        if low.startswith("rate("):
            raise CronError("rate(...) is EventBridge's interval; write `every: 5 minutes` instead of cron")
        if low.startswith("at("):
            raise CronError("at(...) one-time schedules are not available yet; use a cron for a repeating time")
        fields = text.split()
        if len(fields) != 5:
            _wrong_count(fields, text)
        self.text = text
        parsed = [_field(f, i) for i, f in enumerate(fields)]
        (self.minutes, _), (self.hours, _), (self.doms, self.dom_star), (self.months, _), (self.dows, self.dow_star) \
            = parsed
        self._next_minute = _next_table(self.minutes, 60)
        self._next_hour = _next_table(self.hours, 24)
        self._next_month = _next_table(self.months, 13)
        self._first_minute = self._next_minute[0]

    def day_ok(self, dom, dow):
        """crontab's day rule [S188]: when both day fields are restricted a day matches if EITHER does; when one starts
        with `*` only the other counts. Why "starts with *": that is how cron decides (Vixie cron's DOM_STAR and
        DOW_STAR flags), so `*/2` in day-of-month still counts as unrestricted."""
        if self.dom_star or self.dow_star:
            return dom in self.doms and dow in self.dows
        return dom in self.doms or dow in self.dows

    def next_after(self, minute):
        """The first matching minute strictly after `minute` (minutes since 1970-01-01 in the schedule's local time),
        or None when no date within HORIZON_YEARS matches.

        Why month, then day, then hour, then minute: each level jumps to its next allowed value through a table, and a
        level that runs out resets the ones below it; at most one pass over the days of each month is made.
        """
        t = minute + 1
        days, rem = divmod(t, 1440)
        h, mi = divmod(rem, 60)
        y, mo, d = civil_from_days(days)
        end_year = y + HORIZON_YEARS
        while y <= end_year:
            nm = self._next_month[mo]
            if nm is None:
                y, mo, d, h, mi = y + 1, 1, 1, 0, 0
                continue
            if nm != mo:
                mo, d, h, mi = nm, 1, 0, 0
            dim = days_in_month(y, mo)
            day_no = days_from_civil(y, mo, d)
            while d <= dim:
                if self.day_ok(d, weekday(day_no)):
                    hh = self._next_hour[h]
                    if hh is not None:
                        mm = self._next_minute[mi] if hh == h else self._first_minute
                        if mm is not None:
                            return day_no * 1440 + hh * 60 + mm
                        hh = self._next_hour[h + 1]
                        if hh is not None:
                            return day_no * 1440 + hh * 60 + self._first_minute
                d, day_no, h, mi = d + 1, day_no + 1, 0, 0
            mo, d, h, mi = mo + 1, 1, 0, 0
            if mo > 12:
                y, mo = y + 1, 1
        return None


def _next_table(values, size):
    """table[i] = the smallest allowed value >= i, or None. Why: one index replaces a search on every next-fire step;
    one entry past the end so `i + 1` is always a valid index."""
    table = [None] * (size + 1)
    nxt = None
    for i in range(size - 1, -1, -1):
        if i in values:
            nxt = i
        table[i] = nxt
    return table


def parse_every(text, min_interval_s):
    """`every: N minute(s)|hour(s)|day(s)` as milliseconds; at least `min_interval_s` (capacity.yaml: one minute).

    Why a text with a unit: EventBridge's `rate(5 minutes)` is the real form [S184]; a bare number would leave the
    unit to guess.
    """
    if not isinstance(text, str):
        raise CronError("every must be text such as \"5 minutes\" (a whole number and minute, hour or day)")
    low = text.strip().lower()
    if low.startswith("rate("):
        raise CronError("write the interval without EventBridge's rate( ), such as `every: 5 minutes`")
    if _SECONDS.match(low):
        raise CronError(f"the finest interval is {min_interval_s // 60} minute (EventBridge's rate units start at "
                        "minutes); use `every: 1 minute`")
    m = _EVERY.match(low)
    if not m:
        raise CronError(f"every must be a whole number and a unit, such as \"5 minutes\", \"2 hours\" or \"1 day\"; "
                        f"got {text!r}")
    n = int(m.group(1))
    ms = n * _UNIT_MS[m.group(2).rstrip("s")]
    if ms < min_interval_s * 1000:
        raise CronError(f"every must be at least {min_interval_s // 60} minute, got {text!r}")
    return ms
