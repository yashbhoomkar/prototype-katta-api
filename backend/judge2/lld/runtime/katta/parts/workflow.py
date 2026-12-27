"""The workflow service simulator: one state machine per part, in a small subset of the Amazon States Language (AWS
Step Functions, Standard workflows).

The file is `<name>.yaml` (or JSON, which is YAML too):
    StartAt: Charge
    States:
      Charge:
        Type: Task
        Resource: charge_card          # a function, queue or topic; a server is "api POST /charges"
        ResultPath: $.payment          # where the answer goes; left out, the answer replaces the input
        Retry: [{ErrorEquals: [States.ALL], IntervalSeconds: 1, MaxAttempts: 3, BackoffRate: 2}]
        Catch: [{ErrorEquals: [States.ALL], Next: Refund}]
        Next: Settle
      Settle: {Type: Wait, Seconds: 60, Next: Done}
      Done: {Type: Succeed}
State types: Task, Wait, Pass, Succeed, Fail. Choice, Parallel and Map are not modelled and are refused by name.

What it keeps from the real service: an execution has a unique name (the same name and input while it runs is the same
execution), every step is recorded in its history, a failed task is retried with growing waits, and the executions
live in the service, so a restart of the design's parts loses none. A task runs when time passes (a test's advance).
"""

import copy
import json
import re

from .base import CLOCK, PartConfigError, config_line
from .managed import ManagedPart, refusal
from .registry import register

# Why these: the types of the subset; the others are refused by name
_TYPES = ("Task", "Wait", "Pass", "Succeed", "Fail")
_KEYS = {"Task": {"Type", "Resource", "ResultPath", "Retry", "Catch", "Next", "End", "Comment"},
         "Wait": {"Type", "Seconds", "Next", "End", "Comment"}, "Pass": {"Type", "Result", "ResultPath", "Next", "End", "Comment"},
         "Succeed": {"Type", "Comment"}, "Fail": {"Type", "Error", "Cause", "Comment"}}
_CATCH_KEYS = {"ErrorEquals", "Next", "ResultPath", "Comment"}
_RESOURCE = re.compile(r"(?P<part>[^\s]+)(?: (?P<method>POST|PUT|PATCH|DELETE|GET) (?P<path>/\S*))?")
_RESULT_PATH = re.compile(r"\$(\.[A-Za-z_][A-Za-z0-9_]*)?")
# Why Step Functions' defaults for a Retry entry: IntervalSeconds 1, MaxAttempts 3, BackoffRate 2.0
_RETRY_DEFAULTS = {"IntervalSeconds": 1, "MaxAttempts": 3, "BackoffRate": 2.0}


def _state(name, raw, names, fail):
    """One state checked and precompiled. Why all at load: a broken file stops the build at its line."""
    if not isinstance(raw, dict) or raw.get("Type") not in _TYPES:
        kind = raw.get("Type") if isinstance(raw, dict) else raw
        raise fail(f"state {name!r}: Type {kind!r} is not available; the types are {', '.join(_TYPES)}", name)
    kind = raw["Type"]
    extra = sorted(set(raw) - _KEYS[kind])
    if extra:
        raise fail(f"state {name!r}: {extra[0]} is not available for a {kind} state", name)
    if kind not in ("Succeed", "Fail"):
        if (raw.get("End") is True) == ("Next" in raw):
            raise fail(f"state {name!r}: it needs Next or End: true, not both", name)
        if "Next" in raw and raw["Next"] not in names:
            raise fail(f"state {name!r}: Next {raw['Next']!r} is not a state", name)
    if kind == "Wait" and (type(raw.get("Seconds")) is not int or raw["Seconds"] < 0):
        raise fail(f"state {name!r}: Seconds is a whole number of seconds", name)
    if "ResultPath" in raw and (not isinstance(raw["ResultPath"], str) or not _RESULT_PATH.fullmatch(raw["ResultPath"])):
        raise fail(f"state {name!r}: ResultPath is $ or $.key", name)
    state = dict(raw)
    if kind == "Task":
        found = _RESOURCE.fullmatch(str(raw.get("Resource") or ""))
        if not found:
            raise fail(f'state {name!r}: Resource is a part\'s name, or "server POST /path"', name)
        state["target"] = (found["part"], found["method"], found["path"])
        state["Retry"] = [_retry(name, r, fail) for r in raw.get("Retry") or ()]
        for c in raw.get("Catch") or ():
            if not isinstance(c, dict) or not isinstance(c.get("ErrorEquals"), list) or c.get("Next") not in names:
                raise fail(f"state {name!r}: a Catch entry needs ErrorEquals and a Next that is a state", name)
            # Why refused: a key that is taken and ignored would change the data the next state gets
            extra = sorted(set(c) - _CATCH_KEYS)
            if extra:
                raise fail(f"state {name!r}: {extra[0]} is not available in a Catch entry", name)
            if "ResultPath" in c and (not isinstance(c["ResultPath"], str) or not _RESULT_PATH.fullmatch(c["ResultPath"])):
                raise fail(f"state {name!r}: ResultPath is $ or $.key", name)
    return state


def _retry(name, raw, fail):
    if not isinstance(raw, dict) or not isinstance(raw.get("ErrorEquals"), list):
        raise fail(f"state {name!r}: a Retry entry needs ErrorEquals", name)
    out = {**_RETRY_DEFAULTS, **raw}
    for key in ("IntervalSeconds", "MaxAttempts", "BackoffRate"):
        if type(out[key]) not in (int, float) or out[key] < (0 if key == "MaxAttempts" else 1):
            raise fail(f"state {name!r}: Retry {key} is a number, at least {0 if key == 'MaxAttempts' else 1}", name)
    return out


# Why these: the Default retry policy of a Logic Apps action sends up to 4 retries at growing waits of about 7.5 s
_LOGIC_APPS_RETRY = {"ErrorEquals": ["States.ALL"], "IntervalSeconds": 7.5, "MaxAttempts": 4, "BackoffRate": 1.8}


def _matches(entry, error):
    # Why Timeout apart: in the service, States.TaskFailed stands for every task error except a timeout
    return any(e in ("States.ALL", error) or (e == "States.TaskFailed" and error != "States.Timeout")
               for e in entry["ErrorEquals"])


@register("workflow")
class WorkflowPart(ManagedPart):
    def __init__(self, name, spec, env):
        lat = env.latency
        super().__init__(name, env, lat["call_ms"])
        self._start_rate = lat["starts_per_s"]
        self._history_max = lat["history_max"]
        self._payload_max = lat["payload_max_bytes"]
        self._cause = env.cause
        lines = spec.get("lines")
        config = spec.get("config")

        def fail(message, *path):
            return PartConfigError(message, config_line(lines, "States", *path) if path else 1)

        if not isinstance(config, dict) or not isinstance(config.get("States"), dict) or not config["States"]:
            raise fail("the file needs StartAt and States")
        extra = sorted(set(config) - {"StartAt", "States", "Comment"})
        if extra:
            raise fail(f"{extra[0]} is not available; a file has StartAt and States")
        names = set(config["States"])
        if config.get("StartAt") not in names:
            raise fail(f"StartAt {config.get('StartAt')!r} is not a state")
        self._start_at = config["StartAt"]
        self.states = {n: _state(n, raw, names, fail) for n, raw in config["States"].items()}
        self._lines = lines
        if spec.get("component") == "azure.logic-apps":
            self._logic_apps(config["States"])
        self._executions = {}       # name -> execution dict
        self._seq = 0
        self._window = (-1, 0)
        self._stats = {"requests": 0, "started": 0, "succeeded": 0, "failed": 0, "task_attempts": 0, "retries": 0,
                       "transitions": 0}
        self._ops = {"start_execution": self._start, "describe_execution": self._describe,
                     "get_execution_history": self._history, "stop_execution": self._stop,
                     "list_executions": lambda ctx, status: self._list_executions(ctx, status)}

    def _logic_apps(self, written):
        """Azure Logic Apps' own numbers: a message may be 100 MB, and an action with no retry policy of its own is
        sent again up to 4 more times, so a step that is not safe to repeat shows it."""
        self._payload_max = 100 * 1024 * 1024
        for name, state in self.states.items():
            if state["Type"] == "Task" and "Retry" not in written[name]:
                state["Retry"] = [_LOGIC_APPS_RETRY]

    def targets(self):
        """[(state, part, method, path)] of every Task, for the wiring checks."""
        return [(n, *s["target"]) for n, s in self.states.items() if s["Type"] == "Task"]

    def target_line(self, state):
        return config_line(self._lines, "States", state, "Resource")

    # ---- the reader's calls -----------------------------------------------------------------------------------
    def handle(self, request, ctx):
        ctx.operation = request.op
        self._open(ctx)
        self._stats["requests"] += 1
        return self._ops[request.op](ctx, *request.args)

    def _start(self, ctx, name, data):
        if name is None:
            self._seq += 1
            name = f"execution-{self._seq}"
        if len(data.encode("utf-8")) > self._payload_max:
            raise refusal("InvalidExecutionInput", f"the input is over {self._payload_max} bytes", "StartExecution")
        try:
            value = json.loads(data)
        except ValueError:
            raise refusal("InvalidExecutionInput", "the input is not valid JSON", "StartExecution") from None
        found = self._executions.get(name)
        if found is not None:
            if found["status"] == "RUNNING" and found["input"] == data:
                return self._started(found)
            raise refusal("ExecutionAlreadyExists", f"Execution Already Exists: '{name}'", "StartExecution")
        second = self._clock.now_ms // 1000
        used = self._window[1] if self._window[0] == second else 0
        if used >= self._start_rate:
            raise refusal("ThrottlingException", "Rate exceeded", "StartExecution")
        self._window = (second, used + 1)
        now = self._clock.now_ms
        run = self._executions[name] = {
            "name": name, "input": data, "status": "RUNNING", "started": now, "stopped": None, "state": None,
            "data": value, "due": now, "attempts": {}, "history": [], "error": None, "cause": None,
            "causes": self._cause.ids, "busy": False}
        self._stats["started"] += 1
        self._event(run, "ExecutionStarted", input=data)
        self._enter(run, self._start_at, now)
        ctx.detail = {"execution": name}
        return self._started(run)

    def _started(self, run):
        return {"executionArn": f"arn:aws:states:sim:000000000000:execution:{self.name}:{run['name']}",
                "startDate": self._date(run["started"])}

    def _find(self, arn, op):
        run = self._executions.get(arn.rsplit(":", 1)[-1])
        if run is None:
            raise refusal("ExecutionDoesNotExist", f"Execution Does Not Exist: '{arn}'", op)
        return run

    def _describe(self, ctx, arn):
        run = self._find(arn, "DescribeExecution")
        out = {**self._started(run), "name": run["name"], "status": run["status"], "input": run["input"]}
        if run["status"] != "RUNNING":
            out["stopDate"] = self._date(run["stopped"])
        if run["status"] == "SUCCEEDED":
            out["output"] = json.dumps(run["data"], separators=(",", ":"))
        if run["status"] == "FAILED":
            out.update(error=run["error"], cause=run["cause"])
        return out

    def _history(self, ctx, arn):
        run = self._find(arn, "GetExecutionHistory")
        return {"events": [{**e, "timestamp": self._date(e["timestamp"])} for e in run["history"]]}

    def _stop(self, ctx, arn, describe=False):
        """`describe`: a library whose cancel answers with the whole execution gets it in the same request."""
        run = self._find(arn, "StopExecution")
        if run["status"] == "RUNNING":
            self._end(run, "ABORTED", "ExecutionAborted")
        return self._describe(ctx, arn) if describe else {"stopDate": self._date(run["stopped"])}

    # ---- moving an execution ----------------------------------------------------------------------------------
    def _event(self, run, kind, **facts):
        run["history"].append({"id": len(run["history"]) + 1, "type": kind, "timestamp": self._clock.now_ms, **facts})

    def _end(self, run, status, event, **facts):
        run.update(status=status, stopped=self._clock.now_ms, due=None)
        self._event(run, event, **facts)
        self._stats["succeeded" if status == "SUCCEEDED" else "failed"] += 1

    # Why: the history says when a state was left, and code reading it counts finished steps by these
    def _left(self, run):
        self._event(run, f"{self.states[run['state']]['Type']}StateExited", state=run["state"])

    def _enter(self, run, state_name, now):
        """Walk the states from `state_name` until one has to wait: a Task (due now), a Wait, or the end."""
        while run["status"] == "RUNNING":
            if len(run["history"]) >= self._history_max:
                run.update(error="States.Runtime", cause="the execution history is full")
                return self._end(run, "FAILED", "ExecutionFailed")
            state = self.states[state_name]
            kind = state["Type"]
            run.update(state=state_name, attempts={})
            self._stats["transitions"] += 1
            self._event(run, f"{kind}StateEntered", state=state_name)
            if kind == "Task":
                run["due"] = now
                return None
            if kind == "Wait":
                run["due"] = now + state["Seconds"] * 1000
                return None
            if kind == "Succeed":
                self._left(run)
                return self._end(run, "SUCCEEDED", "ExecutionSucceeded")
            if kind == "Fail":
                run.update(error=state.get("Error"), cause=state.get("Cause"))
                return self._end(run, "FAILED", "ExecutionFailed")
            if not self._put(run, state, copy.deepcopy(state["Result"]) if "Result" in state else run["data"]):
                return None
            self._left(run)
            if state.get("End"):
                return self._end(run, "SUCCEEDED", "ExecutionSucceeded")
            state_name = state["Next"]
        return None

    def _put(self, run, state, value):
        """Place a state's result as its ResultPath says; False when the execution failed over it."""
        path = state.get("ResultPath", "$")
        if path == "$":
            run["data"] = value
        elif isinstance(run["data"], dict):
            run["data"] = {**run["data"], path[2:]: value}
        else:
            # Why a failure: a key cannot be added to an input that is not an object
            run.update(error="States.ResultPathMatchFailure",
                       cause=f"unable to apply ResultPath {path!r} to input that is not an object")
            self._end(run, "FAILED", "ExecutionFailed")
            return False
        return True

    # ---- what the world's timeline does (timeline.py) ----------------------------------------------------------
    def next_task_ms(self):
        """When the next execution can move, or infinity. Why infinity while down: the service moves nothing then."""
        if self.down:
            return float("inf")
        return min((r["due"] for r in self._executions.values() if r["due"] is not None and not r["busy"]),
                   default=float("inf"))

    def take_tasks(self):
        """Move every finished wait on, and return the tasks to run now, oldest execution first."""
        if self.down:
            return []
        now = self._clock.now_ms
        out = []
        for run in list(self._executions.values()):
            if run["due"] is None or run["busy"] or run["due"] > now:
                continue
            state = self.states[run["state"]]
            if state["Type"] == "Wait":
                self._left(run)
                if state.get("End"):
                    self._end(run, "SUCCEEDED", "ExecutionSucceeded")
                    continue
                self._enter(run, state["Next"], now)
                if run["status"] != "RUNNING" or self.states[run["state"]]["Type"] != "Task" or run["due"] > now:
                    continue
                state = self.states[run["state"]]
            run["busy"] = True
            self._stats["task_attempts"] += 1
            self._event(run, "TaskScheduled", state=run["state"])
            out.append({"execution": run["name"], "state": run["state"], "input": copy.deepcopy(run["data"]),
                        "causes": run["causes"] or CLOCK})
        return out

    def report(self, execution, ok, value, error="States.TaskFailed", cause=""):
        """The end of one task attempt: go on, try again after a wait, or follow Catch, or fail."""
        run = self._executions[execution]
        run["busy"] = False
        if run["status"] != "RUNNING":
            return
        now = self._clock.now_ms
        state = self.states[run["state"]]
        if ok:
            if len(json.dumps(value).encode("utf-8")) > self._payload_max:
                run.update(error="States.DataLimitExceeded", cause="the task's answer is too large")
                return self._end(run, "FAILED", "ExecutionFailed")
            self._event(run, "TaskSucceeded", state=run["state"])
            if not self._put(run, state, value):
                return None
            self._left(run)
            if state.get("End"):
                return self._end(run, "SUCCEEDED", "ExecutionSucceeded")
            return self._enter(run, state["Next"], now)
        self._event(run, "TaskFailed", state=run["state"], error=error, cause=cause)
        for i, retry in enumerate(state["Retry"]):
            # Why the cause too: Logic Apps' own policy repeats 408, 429 and 5xx answers, not a refusal of the request
            if retry is _LOGIC_APPS_RETRY and error == "States.Http.StatusCode" and cause[7:] not in ("408", "429") \
                    and not cause[7:].startswith("5"):
                continue
            if _matches(retry, error):
                tried = run["attempts"].get(i, 0)
                if tried >= retry["MaxAttempts"]:
                    break
                run["attempts"][i] = tried + 1
                run["due"] = now + int(retry["IntervalSeconds"] * 1000 * retry["BackoffRate"] ** tried)
                self._stats["retries"] += 1
                return None
        for catch in state.get("Catch") or ():
            if _matches(catch, error):
                # Why through _put: the Catch's ResultPath keeps the input beside the error
                if not self._put(run, catch, {"Error": error, "Cause": cause}):
                    return None
                self._left(run)
                return self._enter(run, catch["Next"], now)
        run.update(error=error, cause=cause)
        return self._end(run, "FAILED", "ExecutionFailed")

    # ---- Stateful ---------------------------------------------------------------------------------------------
    def flush(self):
        self._executions.clear()

    def snapshot(self):
        return {"executions": {n: {"status": r["status"], "state": r["state"], "data": copy.deepcopy(r["data"])}
                               for n, r in self._executions.items()}}

    def stats(self):
        return dict(self._stats)
