#!/usr/bin/env python3
"""Records the fire times croniter gives for the expressions of test/twins/scheduler/croniter.json
(42-COMPONENT-ALGORITHMS.md section C). Usage: python scripts/twin-record-scheduler.py   (needs croniter, outside the repo)
Why croniter: the best known cron library in Python; it follows crontab(5)'s day-of-month / day-of-week rule.
"""

import datetime
import json
import pathlib

from croniter import croniter

CASES = pathlib.Path(__file__).resolve().parent.parent / "test" / "twins" / "scheduler"


def run(case):
    start = datetime.datetime.fromisoformat(case["from"])
    out = []
    for expr in case["steps"]:
        times = croniter(expr, start)
        out.append([times.get_next(datetime.datetime).strftime("%Y-%m-%dT%H:%M:00") for _ in range(case["count"])])
    return out


if __name__ == "__main__":
    cases = json.loads((CASES / "croniter.json").read_text())
    answers = {c["name"]: run(c) for c in cases}
    (CASES / "croniter.recorded.json").write_text(json.dumps({"product": "croniter", "cases": answers}, indent=1) + "\n")
    print(len(answers))
