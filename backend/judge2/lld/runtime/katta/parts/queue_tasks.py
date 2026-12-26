"""The queue part's operations that only Google's Cloud Tasks has: named tasks that carry an HTTP request, a schedule
time, a dispatch rate and retries with backoff. The part keeps the tasks; the library's dispatcher sends them
(cloud/gcp/tasks.py), so this part calls nobody.

Why apart from queue.py and loaded on the first such call: the generic SQS client has none of this.

Rules and the queue defaults (100 attempts, backoff 0.1 s to 3600 s with 16 doublings, names blocked for 24 hours)
from cloud.google.com/tasks/docs (configuring-queues, creating-http-target-tasks), read 2026-12-23.
"""

import heapq
import math

from ..errors import ClientError

# Why these: a queue's retry settings when its file says nothing
_ATTEMPTS, _MIN_BACKOFF_S, _MAX_BACKOFF_S, _DOUBLINGS = 100, 0.1, 3600, 16
# Why these: how long a used task name stays taken, how far ahead a task may be scheduled, how long an HTTP attempt
# may take (default and range)
_NAME_HELD_MS, _AHEAD_MAX_MS = 86_400_000, 30 * 86_400_000
_DEADLINE_MS, _DEADLINE_RANGE_MS = 600_000, (15_000, 1_800_000)
_PAGE_MAX = 1000


class Task:
    """One task in its queue."""

    __slots__ = ("name", "queue", "request", "kind", "schedule_ms", "created_ms", "deadline_ms", "dispatches",
                 "responses", "first", "last", "causes", "forced", "flying")

    # Why: everything a reply or a delivery needs is fixed when the task is added
    def __init__(self, name, queue, kind, request, schedule_ms, created_ms, deadline_ms, causes):
        self.name, self.queue, self.kind, self.request = name, queue, kind, request
        self.schedule_ms, self.created_ms, self.deadline_ms = schedule_ms, created_ms, deadline_ms
        self.dispatches = self.responses = 0
        self.first = self.last = None
        self.causes = causes
        self.forced = self.flying = False


class QueueTasks:
    """The handlers and the tasks Google's library adds to one queue part."""

    # Why: tasks live in the part, so faults, races and snapshots of time see them
    def __init__(self, part):
        self.p = part
        self.tasks = {}    # full name -> Task
        self.gone = {}     # full name -> ms it left the queue: the name stays taken for a day
        self.due = []      # heap of (schedule ms, order, name); stale entries are skipped
        self.buckets = {}  # queue name -> (tokens, ms they were counted at), for a rate limit
        self._order = 0

    # Why: the queue part looks an operation up here
    def table(self):
        ops = {"create": (self.create, True), "get": (self.get, False), "list": (self.list, False),
               "delete": (self.delete, False), "run": (self.run, False), "take": (self.take, False),
               "settle": (self.settle, False)}
        return {f"gcp.task.{name}": op for name, op in ops.items()}

    def clear(self):
        """For the `flush` fault."""
        self.tasks.clear()
        self.gone.clear()
        self.due.clear()

    # Why: the service's code and status, in the shape every part raises
    def fail(self, ctx, code, message, status=400):
        return ClientError({"Error": {"Code": code, "Message": message},
                            "ResponseMetadata": {"HTTPStatusCode": status}}, ctx.operation or "CloudTasks")

    # Why: a heap by schedule time, so finding due tasks never walks them all
    def _push(self, task):
        self._order += 1
        heapq.heappush(self.due, (task.schedule_ms, self._order, task.name))

    # Why: the queue's retry and rate settings from its file
    def _settings(self, queue):
        state = self.p.queues.get(queue)
        return (state.s.tasks if state is not None else None) or {}

    # Why: one NotFound for every call on a task that is gone
    def _named(self, ctx, name):
        task = self.tasks.get(name)
        if task is None:
            raise self.fail(ctx, "NotFound", "Requested entity was not found.", 404)
        return task

    # Why: a copy for the client: nothing of the part is handed out
    def facts(self, task):
        return {"name": task.name, "kind": task.kind, "request": dict(task.request), "queue": task.queue,
                "schedule_ms": task.schedule_ms, "created_ms": task.created_ms, "deadline_ms": task.deadline_ms,
                "dispatches": task.dispatches, "responses": task.responses, "first": task.first, "last": task.last}

    def create(self, state, params, ctx, op, now):
        """Add tasks (one, or a batch: all checked first). A name that is or was in use is refused: deduplication."""
        ctx.operation = "SendMessage"
        epoch = self.p._clock.epoch_ms
        made = []
        names = set()
        for item in params["tasks"]:
            name = item.get("name")
            if name is None:
                name = f"{params['parent']}/tasks/{self.p._rng.getrandbits(64):020d}"
            left = self.gone.get(name)
            if name in self.tasks or name in names or (left is not None and epoch - left < _NAME_HELD_MS):
                raise self.fail(ctx, "AlreadyExists", "Requested entity already exists", 409)
            names.add(name)
            schedule = max(item.get("schedule_ms") or epoch, epoch)
            if schedule - epoch > _AHEAD_MAX_MS:
                raise self.fail(ctx, "InvalidArgument", "Task.schedule_time is too far in the future (at most 30 days).")
            deadline = item.get("deadline_ms") or _DEADLINE_MS
            if not _DEADLINE_RANGE_MS[0] <= deadline <= _DEADLINE_RANGE_MS[1]:
                raise self.fail(ctx, "InvalidArgument", "Task.dispatch_deadline must be between 15s and 30m.")
            if len(item["request"].get("body") or b"") > self.p._max_bytes:
                raise self.fail(ctx, "InvalidArgument", "Task size is too large.")
            made.append(Task(name, state.s.name, item["kind"], item["request"], schedule, epoch, deadline,
                             self.p._cause.ids))
        for task in made:
            self.tasks[task.name] = task
            self._push(task)
        # Why here and below: the queue's rate is in tasks, not calls
        ctx.units = max(1, len(made))
        ctx.detail = {"queue": state.s.name, "tasks": len(made)}
        return [self.facts(task) for task in made]

    # Why: one task by its full name
    def get(self, state, params, ctx, op, now):
        ctx.operation = "GetTask"
        return self.facts(self._named(ctx, params["name"]))

    # Why: a page of one queue's tasks
    def list(self, state, params, ctx, op, now):
        ctx.operation = "ListTasks"
        size = min(params.get("page_size") or _PAGE_MAX, _PAGE_MAX)
        start = int(params.get("token") or 0)
        found = [t for t in self.tasks.values() if t.queue == state.s.name]
        ctx.detail = {"queue": state.s.name, "returned": len(found[start:start + size])}
        return {"tasks": [self.facts(t) for t in found[start:start + size]],
                "next": str(start + size) if start + size < len(found) else ""}

    # Why: all named tasks must exist, so a wrong name changes nothing
    def delete(self, state, params, ctx, op, now):
        ctx.operation = "DeleteMessage"
        for name in params["names"]:
            self._named(ctx, name)
        for name in params["names"]:
            self._remove(name)
        ctx.units = max(1, len(params["names"]))
        ctx.detail = {"deleted": len(params["names"])}

    # Why: the name stays taken after the task leaves
    def _remove(self, name):
        del self.tasks[name]
        self.gone[name] = self.p._clock.epoch_ms

    def run(self, state, params, ctx, op, now):
        """RunTask: due at once, whatever the schedule time and the rate limit say."""
        ctx.operation = "RunTask"
        task = self._named(ctx, params["name"])
        task.schedule_ms, task.forced = self.p._clock.epoch_ms, True
        self._push(task)
        return self.facts(task)

    # ---- dispatching ---------------------------------------------------------------------------------------------------
    def _tokens(self, queue, epoch):
        """(dispatches the queue may make now, ms per dispatch), or (None, 0) without a rate limit."""
        rate = self._settings(queue).get("max_dispatches_per_second")
        if not rate:
            return None, 0
        burst = max(1.0, math.ceil(rate / 10))   # Why a tenth of a second's worth: the timeline's step
        tokens, at = self.buckets.get(queue, (burst, epoch))
        return min(burst, tokens + (epoch - at) * rate / 1000), 1000 / rate

    def next_due_ms(self):
        """When the next task can be sent, on the world's clock; infinity with none waiting."""
        while self.due:
            at, _, name = self.due[0]
            task = self.tasks.get(name)
            if task is not None and task.schedule_ms == at and not task.flying:
                epoch = self.p._clock.epoch_ms
                tokens, each = self._tokens(task.queue, epoch)
                if tokens is not None and tokens < 1 and not task.forced:
                    at = max(at, epoch + math.ceil((1 - tokens) * each))
                return self.p._clock.now_ms + max(0, at - epoch)
            heapq.heappop(self.due)
        return float("inf")

    def take(self, state, params, ctx, op, now):
        """The tasks due now that the rate limits let through, each marked as being sent."""
        ctx.operation = "ReceiveMessage"
        epoch = self.p._clock.epoch_ms
        taken, held = [], []
        while self.due and self.due[0][0] <= epoch:
            at, order, name = heapq.heappop(self.due)
            task = self.tasks.get(name)
            if task is None or task.schedule_ms != at or task.flying:
                continue
            tokens, _ = self._tokens(task.queue, epoch)
            if tokens is not None and not task.forced:
                if tokens < 1:
                    held.append((at, order, name))
                    continue
                self.buckets[task.queue] = (tokens - 1, epoch)
            task.flying, task.forced = True, False
            task.dispatches += 1
            taken.append({**self.facts(task), "causes": task.causes, "eta_ms": at, "attempted_ms": epoch})
        for entry in held:
            heapq.heappush(self.due, entry)
        ctx.causes = tuple(c for t in taken for c in t["causes"]) or None
        ctx.units = max(1, len(taken))
        ctx.detail = {"dispatched": len(taken)}
        return taken

    def settle(self, state, params, ctx, op, now):
        """How an attempt ended: 2xx removes the task; anything else is retried with backoff until the attempts are used
        up, then the task is dropped."""
        ctx.operation = "DeleteMessage"
        task = self.tasks.get(params["name"])
        if task is None:
            return None
        task.flying = False
        task.responses += params["status"] is not None
        task.last = {"schedule_ms": params["eta_ms"], "dispatch_ms": params["attempted_ms"],
                     "response_ms": self.p._clock.epoch_ms, "status": params["status"]}
        task.first = task.first or task.last
        settings = self._settings(task.queue)
        most = settings.get("max_attempts", _ATTEMPTS)
        ok = params["status"] is not None and 200 <= params["status"] < 300
        ctx.causes = task.causes
        if ok or (most != -1 and task.dispatches >= most):
            self._remove(task.name)
            ctx.detail = {"task": task.name, "done": ok, "dropped": not ok}
            return None
        low = settings.get("min_backoff_seconds", _MIN_BACKOFF_S)
        high = settings.get("max_backoff_seconds", _MAX_BACKOFF_S)
        doublings = settings.get("max_doublings", _DOUBLINGS)
        # Why: the interval doubles `max_doublings` times, then grows by that last step, up to max_backoff
        n = task.dispatches
        wait = low * 2 ** (n - 1) if n <= doublings + 1 else low * 2 ** doublings * (n - doublings)
        task.schedule_ms = self.p._clock.epoch_ms + int(min(wait, high) * 1000)
        self._push(task)
        ctx.detail = {"task": task.name, "retry_in_ms": task.schedule_ms - self.p._clock.epoch_ms}
