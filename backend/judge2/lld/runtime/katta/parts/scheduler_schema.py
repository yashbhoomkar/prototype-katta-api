"""The scheduler's file, `<name>.yaml` (24-FORMATS.md section 13.5), and the checked settings of each schedule.

Why its own file: every refusal (a bad cron, an unknown field, a retry out of range) is found once at load and names
its line; scheduler.py keeps only firing on the clock.

    schedules:
      cleanup:
        cron: "0 3 * * *"            # or `every: 5 minutes`
        timezone: UTC
        target: cleanup_fn           # a function, queue or topic part on the canvas
        payload: {job: nightly}      # the event (function) or the message body (queue, topic)
        retry: {max_attempts: 2, max_age_seconds: 86400}
        dead_letter: cleanup_dlq     # a queue part: where a run goes after its last failed attempt
        duplicate_fire: false        # judge setting: fire every time twice (Decision B16)

The file starts empty (21 section 4.1): an empty file, or `schedules:` with nothing under it, declares no schedules.
"""

import copy
import re

from .base import PartConfigError, config_line
from .scheduler_cron import HORIZON_YEARS, Cron, CronError, parse_every

# Why EventBridge Scheduler's name rule (1 to 64 letters, digits, '.', '-', '_'): the strictest of the clouds read, so a
# name valid here is valid on all of them (Cloud Scheduler allows letters, digits, '-' and '_').
_SCHEDULE_NAME = re.compile(r"^[0-9A-Za-z._-]{1,64}$")
# Why: the fields 24 section 13.5 defines; any other is a typo to report at its line
_FIELDS = frozenset({"cron", "every", "timezone", "target", "payload", "retry", "dead_letter", "duplicate_fire"})
_RETRY_FIELDS = frozenset({"max_attempts", "max_age_seconds"})
# Why EventBridge's RetryPolicy ranges [S185]: MaximumRetryAttempts 0 to 185, MaximumEventAgeInSeconds 60 to 86400.
# The defaults are 24 13.5's (0 retries, 24 hours), not EventBridge's own 185 retries: the judge's file starts strict.
RETRY_MAX = 185
AGE_MIN_S, AGE_MAX_S = 60, 86_400
RETRY_DEFAULT, AGE_DEFAULT_S = 0, 86_400
# Why only UTC and fixed offsets: Pyodide ships `zoneinfo` without tz data (ZoneInfo("Europe/London") fails until the
# tzdata package is loaded, and the runtime installs nothing), so a named zone with daylight-saving rules cannot be
# computed the same in the browser and on the server. UTC and the tz database's fixed-offset names (Etc/GMT+N) are
# exact anywhere. Decided by Claude, owner to confirm.
_UTC_NAMES = frozenset({"UTC", "Etc/UTC", "Etc/GMT", "GMT", "Etc/Zulu", "Zulu"})
# Why the inverted sign: in the tz database Etc/GMT-5 is five hours AHEAD of UTC (POSIX sign convention); both clouds
# take these names as they are, so the judge must read them the same way.
_ETC_GMT = re.compile(r"^Etc/GMT([+-])(\d{1,2})$")


class ScheduleSettings:
    """One schedule's checked settings. Why plain fields set once: the firing path reads them and never re-checks."""

    __slots__ = ("name", "cron", "every_ms", "offset_min", "timezone", "target", "payload", "max_attempts",
                 "max_age_ms", "dead_letter", "duplicate_fire", "expression", "at_ms", "delete_after")

    # Why every value arrives already checked: the constructor only stores
    def __init__(self, name, cron, every_ms, offset_min, timezone, target, payload, max_attempts, max_age_ms,
                 dead_letter, duplicate_fire, expression):
        self.name = name
        self.cron = cron                  # a Cron, or None for an `every:` schedule
        self.every_ms = every_ms          # the interval, or None for a cron schedule
        self.offset_min = offset_min      # the time zone's fixed offset from UTC in minutes (east positive)
        self.timezone = timezone
        self.target = target
        self.payload = payload
        self.max_attempts = max_attempts  # retries after the first attempt (EventBridge MaximumRetryAttempts)
        self.max_age_ms = max_age_ms
        self.dead_letter = dead_letter
        self.duplicate_fire = duplicate_fire
        self.expression = expression      # as written, for the snapshot and messages
        # Why: only a schedule made from code is one-time (`at(...)`) or deleted after its last fire
        self.at_ms = None
        self.delete_after = False


def timezone_offset(tz):
    """The offset in minutes east of UTC of an accepted zone name, or None when the zone is not available. Why minutes:
    a cron is matched on local wall-clock minutes, and a fixed offset turns UTC minutes into those by one addition."""
    if tz in _UTC_NAMES:
        return 0
    m = _ETC_GMT.match(tz)
    if m:
        hours = int(m.group(2))
        # Why these bounds: the tz database defines Etc/GMT-14 to Etc/GMT+12 and no others.
        if (m.group(1) == "+" and hours <= 12) or (m.group(1) == "-" and hours <= 14):
            return -hours * 60 if m.group(1) == "+" else hours * 60
    return None


def _whole(value, low, high, what, sname, line):
    """A whole number in [low, high] (never a bool: YAML `yes` is True and True is an int in Python)."""
    if type(value) is not int or not low <= value <= high:
        raise PartConfigError(f"schedule {sname!r}: {what} must be a whole number from {low} to {high}, got {value!r}",
                              line)
    return value


def _schedule(sname, s, lines, min_interval_s, start_minute):
    """One schedule's settings. Why one function per schedule: every refusal names the schedule and its own line."""
    at = ("schedules", sname)
    if not isinstance(sname, str) or not _SCHEDULE_NAME.match(sname):
        raise PartConfigError(f"schedule name {sname!r} must be 1 to 64 letters, digits, '.', '-' or '_'",
                              config_line(lines, *at))
    if not isinstance(s, dict):
        raise PartConfigError(f"schedule {sname!r} must be a mapping of settings (cron or every, target, ...)",
                              config_line(lines, *at))
    unknown = sorted(str(k) for k in s if k not in _FIELDS)
    if unknown:
        raise PartConfigError(f"schedule {sname!r}: unknown setting {unknown[0]!r}; known: "
                              f"{', '.join(sorted(_FIELDS))}", config_line(lines, *at, unknown[0]))
    has_cron, has_every = "cron" in s, "every" in s
    if has_cron == has_every:
        raise PartConfigError(f"schedule {sname!r}: set exactly one of cron (a time) or every (an interval)"
                              if has_cron else f"schedule {sname!r}: needs cron: \"0 3 * * *\" or every: 5 minutes",
                              config_line(lines, *(at + ("every",) if has_cron else at)))
    tz = s.get("timezone", "UTC")
    tz_line = config_line(lines, *at, "timezone")
    if not isinstance(tz, str) or timezone_offset(tz) is None:
        raise PartConfigError(f"schedule {sname!r}: time zone {tz!r} is not available yet; use UTC or a fixed offset "
                              "such as Etc/GMT-1 (one hour ahead of UTC; the tz database's sign is reversed) and "
                              "write the hours in that zone", tz_line)
    offset = timezone_offset(tz)
    key = "cron" if has_cron else "every"
    line = config_line(lines, *at, key)
    cron, every_ms = None, None
    try:
        if has_cron:
            cron = Cron(s["cron"])
        else:
            every_ms = parse_every(s["every"], min_interval_s)
    except CronError as err:
        raise PartConfigError(f"schedule {sname!r}: {key}: {err}", line) from None
    if cron is not None and cron.next_after(start_minute + offset) is None:
        raise PartConfigError(f"schedule {sname!r}: cron: {cron.text!r} never fires (no such date in "
                              f"{HORIZON_YEARS} years, such as February 31)", line)
    target = s.get("target")
    if not isinstance(target, str) or not target.strip():
        # Why only "a name" here: whether the part exists and has an arrow is the wiring check's (L7), canvas-wide.
        raise PartConfigError(f"schedule {sname!r}: target must name a function, queue or topic part",
                              config_line(lines, *at, "target"))
    # Why a deep copy: the payload is sent with every fire; the host's parsed data must never be shared with a fire.
    payload = copy.deepcopy(s["payload"]) if "payload" in s else {}
    retry = s.get("retry")
    rat = at + ("retry",)
    if retry is None:
        retry = {}
    if not isinstance(retry, dict):
        raise PartConfigError(f"schedule {sname!r}: retry must be {{max_attempts, max_age_seconds}}",
                              config_line(lines, *rat))
    unknown = sorted(str(k) for k in retry if k not in _RETRY_FIELDS)
    if unknown:
        raise PartConfigError(f"schedule {sname!r}: unknown retry setting {unknown[0]!r}; known: max_age_seconds, "
                              "max_attempts", config_line(lines, *rat, unknown[0]))
    attempts = _whole(retry.get("max_attempts", RETRY_DEFAULT), 0, RETRY_MAX, "retry.max_attempts", sname,
                      config_line(lines, *rat, "max_attempts"))
    age_s = _whole(retry.get("max_age_seconds", AGE_DEFAULT_S), AGE_MIN_S, AGE_MAX_S, "retry.max_age_seconds", sname,
                   config_line(lines, *rat, "max_age_seconds"))
    dlq = s.get("dead_letter")
    if dlq is not None and (not isinstance(dlq, str) or not dlq.strip()):
        raise PartConfigError(f"schedule {sname!r}: dead_letter must name a queue part", config_line(lines, *at,
                                                                                                       "dead_letter"))
    dup = s.get("duplicate_fire", False)
    if type(dup) is not bool:
        raise PartConfigError(f"schedule {sname!r}: duplicate_fire must be true or false",
                              config_line(lines, *at, "duplicate_fire"))
    return ScheduleSettings(sname, cron, every_ms, offset, tz, target, payload, attempts, age_s * 1000, dlq, dup,
                            cron.text if cron is not None else s["every"].strip())


def parse_schedules(config, lines, min_interval_s, start_epoch_ms):
    """The schedules of `<name>.yaml` in file order; an empty file declares none (21 section 4.1: starts empty).

    `start_epoch_ms` is the world's start on the calendar, so a cron that never fires after it is refused at load.
    """
    if config is None:
        return {}
    if not isinstance(config, dict) or set(config) - {"schedules"}:
        extra = sorted(str(k) for k in config if k != "schedules") if isinstance(config, dict) else None
        raise PartConfigError(f"unknown setting {extra[0]!r}; the scheduler file holds `schedules:`" if extra
                              else "the scheduler file must be a mapping with `schedules:`",
                              config_line(lines, *(extra[:1] if extra else [])))
    schedules = config.get("schedules")
    if schedules is None:
        return {}
    if not isinstance(schedules, dict):
        raise PartConfigError("`schedules` must map schedule names to their settings", config_line(lines, "schedules"))
    start_minute = start_epoch_ms // 60_000
    return {sname: _schedule(sname, s, lines, min_interval_s, start_minute) for sname, s in schedules.items()}

