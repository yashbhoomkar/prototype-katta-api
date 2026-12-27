"""Cloud Scheduler's job operations (EventBridge Scheduler's too, with `aws.` names: both prefixes are 4 letters) on the scheduler part: read a job, pause, resume, run now, delete.

Why apart from scheduler.py and loaded on the first such call: a scheduler is otherwise never called from code. The
jobs are the schedules of the part's file; code cannot add or change one while running.
"""

import datetime
import re

from ..errors import ClientError
from .scheduler_cron import Cron, parse_every
from .scheduler_schema import ScheduleSettings, timezone_offset


def _refused(code, message, status, op):
    return ClientError({"Error": {"Code": code, "Message": message},
                        "ResponseMetadata": {"HTTPStatusCode": status}}, op)


# Why apart: a schedule from code is written as AWS writes it (at, rate, cron with a year), not as the file is
def _settings(part, kw, ctx):
    name, text = kw["job"], kw["expression"]
    bad = lambda message: _refused("ValidationException", message, 400, "CreateSchedule")
    if any(s.s.name == name and name not in part.deleted for s in part._states):
        raise _refused("ConflictException", f"Schedule {name} already exists.", 409, "CreateSchedule")
    ctx.detail = {"job": name}
    cron = every_ms = at_ms = None
    try:
        kind, _, inner = text.partition("(")
        inner = inner.removesuffix(")")
        if kind == "at":
            when = datetime.datetime.strptime(inner, "%Y-%m-%dT%H:%M:%S").replace(tzinfo=datetime.timezone.utc)
            at_ms = int(when.timestamp() * 1000) - part._epoch0
        elif kind == "rate":
            every_ms = parse_every(inner, part._min_interval_s)
        elif kind == "cron":
            cron = Cron(_unix_cron(inner))
        else:
            raise ValueError("give at(yyyy-mm-ddThh:mm:ss), rate(value unit) or cron(fields)")
    except ValueError as err:
        raise bad(f"Invalid Schedule Expression {text}: {err}") from None
    offset = timezone_offset(kw["timezone"])
    if offset is None:
        raise bad(f"time zone {kw['timezone']!r} is not available here; use UTC or a fixed offset (Etc/GMT-1)")
    if at_ms is not None:
        at_ms -= offset * 60_000
    s = ScheduleSettings(name, cron, every_ms, offset, kw["timezone"], kw["target"], kw["payload"], kw["attempts"],
                         kw["age_ms"], kw["dead_letter"], False, text)
    s.at_ms, s.delete_after = at_ms, kw["delete_after"]
    return s


def _unix_cron(inner):
    """AWS's six fields (minute hour day month weekday year, 1 = Sunday, one of the days `?`) as five."""
    fields = inner.split()
    if len(fields) != 6 or fields[5] != "*" or (fields[2] != "?" and fields[4] != "?"):
        raise ValueError("cron takes 6 fields, the year `*` and one of the two day fields `?`")
    weekday = "*" if fields[4] == "?" else re.sub(r"(?<![/#])\d+", lambda m: str(int(m[0]) - 1), fields[4])
    return " ".join([*fields[:2], "*" if fields[2] == "?" else fields[2], fields[3], weekday])


# Why: plain values only: the client builds its message from them
def _facts(part, st):
    return {"name": st.s.name, "expression": st.s.expression, "timezone": st.s.timezone, "target": st.s.target,
            "payload": st.s.payload, "paused": st.paused, "next_ms": st.next_ms, "last_ms": st.last_ms,
            "max_attempts": st.s.max_attempts, "max_age_ms": st.s.max_age_ms, "epoch0": part._epoch0}


def handle(part, request, ctx):
    """One job request. Why `tick` first: fires due before the call happen before it."""
    ctx.operation = request.op[len("gcp."):]
    now = part._clock.now_ms
    part.tick(now)
    live = [st for st in part._states if st.s.name not in part.deleted]
    op = request.op[len("gcp."):]
    if op == "job.list":
        ctx.detail = {"jobs": len(live)}
        return [_facts(part, st) for st in live]
    if op == "job.create":
        return _facts(part, part.add(_settings(part, request.kwargs, ctx)))
    name = request.kwargs["job"]
    st = next((s for s in live if s.s.name == name), None)
    if st is None:
        raise ClientError({"Error": {"Code": "NotFound", "Message": "Requested entity was not found."},
                           "ResponseMetadata": {"HTTPStatusCode": 404}}, ctx.operation)
    ctx.detail = {"job": name}
    if op == "job.pause":
        st.paused = True
    elif op == "job.resume":
        st.paused = False
    elif op == "job.delete":
        st.paused = True
        part.deleted.add(name)
    elif op == "job.run":
        # Why at once, paused or not: RunJob forces the job now
        st.runs += 1
        st.counts["fires"] += 1
        st.last_ms = now
        part._emit(st, now, 1, now, st.runs)
    return _facts(part, st)
