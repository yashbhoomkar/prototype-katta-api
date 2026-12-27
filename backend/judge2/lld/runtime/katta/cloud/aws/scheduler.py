"""boto3's EventBridge Scheduler client over the scheduler parts: read, list, pause (State DISABLED), enable and
delete the schedules of a part's file, and create new ones (at, rate or cron). The time and target of a schedule that
exists cannot be changed while the design runs.

Behaviour follows the Amazon EventBridge Scheduler API Reference, read 2026-12-23.
"""

import json

from .. import common as shared
from . import engine
from .errors import ClientError

_ARN = "arn:aws:scheduler:us-east-1:000000000000:schedule/default/"
# Why: the days as AWS cron names them, in the order the file's numbers count (0 is Sunday)
_DAYS = ("SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN")


def _error(code, message, status=400):
    return ClientError({"Error": {"Code": code, "Message": message},
                        "ResponseMetadata": {"HTTPStatusCode": status, "RetryAttempts": 0}}, "Scheduler")


def _expression(text):
    """The file's time as Scheduler writes it: rate(...), or cron with a year and one of the day fields as `?`."""
    if text.startswith(("rate(", "cron(")):
        return text
    fields = text.split()
    if len(fields) != 5:
        return f"rate({text})"
    minute, hour, day, month, weekday = fields
    if weekday == "*":
        weekday = "?"
    elif day == "*":
        day = "?"
        weekday = "".join(_DAYS[int(c)] if c.isdigit() and int(c) < 8 else c for c in weekday)
    return f"cron({minute} {hour} {day} {month} {weekday} *)"


def service(world):
    """The EventBridge Scheduler service of one world."""

    def holders(parts, name):
        return [(pname, name) for pname, part in parts
                if any(s == name and s not in part.deleted for s, _, _ in part.targets())]

    def fail(why, message):
        return _error("ValidationException", message)

    find, parts, call = shared.road(world, "aws", "scheduler", "schedule", "scheduler", holders, fail, lambda e: e,
                                    nothing="there is no AWS scheduler part on the canvas")

    def job(params, op):
        name, group = params["Name"], params.get("GroupName") or "default"
        found = find(name) if group == "default" else None
        if found is None:
            raise _error("ResourceNotFoundException", f"Schedule {name} does not exist.", 404)
        return call(found[0], f"aws.job.{op}", (), {"job": name})

    def described(facts):
        payload = facts["payload"]
        return {"Name": facts["name"], "GroupName": "default", "Arn": _ARN + facts["name"],
                "State": "DISABLED" if facts["paused"] else "ENABLED",
                "ScheduleExpression": _expression(facts["expression"]),
                "ScheduleExpressionTimezone": facts["timezone"], "FlexibleTimeWindow": {"Mode": "OFF"},
                "Target": {"Arn": facts["target"], "RoleArn": "arn:aws:iam::000000000000:role/scheduler-role",
                           "Input": payload if isinstance(payload, str) else json.dumps(payload),
                           "RetryPolicy": {"MaximumRetryAttempts": facts["max_attempts"],
                                           "MaximumEventAgeInSeconds": facts["max_age_ms"] // 1000}}}

    def get_schedule(client, params):
        return described(job(params, "get"))

    def list_schedules(client, params):
        prefix, state, rows = params.get("NamePrefix") or "", params.get("State"), []
        if params.get("GroupName") in (None, "default"):
            for part in parts():
                for facts in call(part, "aws.job.list"):
                    one = described(facts)
                    if one["Name"].startswith(prefix) and state in (None, one["State"]):
                        rows.append({"Name": one["Name"], "GroupName": "default", "Arn": one["Arn"],
                                     "State": one["State"], "Target": {"Arn": facts["target"]}})
        return {"Schedules": rows}

    # Why compared with what get_schedule says: an update sends the whole schedule, and only its State can take effect
    def update_schedule(client, params):
        now = described(job(params, "get"))
        target = params["Target"]
        for name, sent, held in (("ScheduleExpression", params["ScheduleExpression"], now["ScheduleExpression"]),
                                 ("Target.Arn", target["Arn"].rsplit(":", 1)[-1], now["Target"]["Arn"]),
                                 ("Target.Input", target.get("Input", now["Target"]["Input"]), now["Target"]["Input"])):
            if sent != held:
                raise _error("ValidationException", f"{name} cannot change while the design runs (it is {held!r}); "
                                                    "change it in the scheduler's file (.yaml). Only State can change.")
        job(params, "pause" if params.get("State") == "DISABLED" else "resume")
        return {"ScheduleArn": now["Arn"]}

    def delete_schedule(client, params):
        job(params, "delete")
        return {}

    # Why the first scheduler part: a new name belongs to no part yet, and a design has one scheduler
    def create_schedule(client, params):
        owners = parts()
        if not owners:
            raise _error("ResourceNotFoundException", "there is no AWS scheduler part on the canvas", 404)
        name, group = params["Name"], params.get("GroupName") or "default"
        if group != "default" or find(name) is not None:
            raise _error("ConflictException" if group == "default" else "ResourceNotFoundException",
                         f"Schedule {name} already exists." if group == "default"
                         else f"Schedule group {group} does not exist.", 409 if group == "default" else 404)
        target, mode = params["Target"], params["FlexibleTimeWindow"]["Mode"]
        to = target["Arn"].rsplit(":", 1)[-1]
        if mode not in ("OFF", "FLEXIBLE") or not world.schedule_target(to):
            raise _error("ValidationException", f"Target.Arn must name a function, queue or topic of the design, not "
                                                f"{target['Arn']!r}" if mode in ("OFF", "FLEXIBLE")
                         else "FlexibleTimeWindow.Mode is OFF or FLEXIBLE")
        retry, dlq = target.get("RetryPolicy") or {}, (target.get("DeadLetterConfig") or {}).get("Arn")
        if dlq is not None and not world.schedule_target(dlq.rsplit(":", 1)[-1], True):
            raise _error("ValidationException", f"DeadLetterConfig.Arn must name a queue of the design, not {dlq!r}")
        payload = target.get("Input")
        try:
            payload = {} if payload is None else json.loads(payload)
        except ValueError:
            pass   # Why kept as text: a queue target takes any text
        call(owners[0], "aws.job.create", (), {
            "job": name, "expression": params["ScheduleExpression"], "target": to, "payload": payload,
            "timezone": params.get("ScheduleExpressionTimezone") or "UTC",
            "delete_after": params.get("ActionAfterCompletion") == "DELETE",
            # Why the file's defaults too: no retry unless asked, for a day, like a schedule written in the file
            "attempts": retry.get("MaximumRetryAttempts", 0), "age_ms": retry.get("MaximumEventAgeInSeconds", 86_400) * 1000,
            "dead_letter": None if dlq is None else dlq.rsplit(":", 1)[-1]})
        if params.get("State") == "DISABLED":
            call(owners[0], "aws.job.pause", (), {"job": name})
        return {"ScheduleArn": _ARN + name}

    # Why only `default`: a schedule's group is not a setting of the file
    def get_schedule_group(client, params):
        if params["Name"] != "default":
            raise _error("ResourceNotFoundException", f"Schedule group {params['Name']} does not exist.", 404)
        return {"Name": "default", "State": "ACTIVE", "Arn": "arn:aws:scheduler:us-east-1:000000000000:schedule-group/default"}

    def list_schedule_groups(client, params):
        one = get_schedule_group(client, {"Name": "default"})
        return {"ScheduleGroups": [one] if "default".startswith(params.get("NamePrefix") or "") else []}

    handlers = {"get_schedule": get_schedule, "list_schedules": list_schedules, "update_schedule": update_schedule,
                "delete_schedule": delete_schedule, "create_schedule": create_schedule,
                "get_schedule_group": get_schedule_group, "list_schedule_groups": list_schedule_groups}
    return engine.Service("scheduler", handlers, "in the scheduler's file (.yaml)")
