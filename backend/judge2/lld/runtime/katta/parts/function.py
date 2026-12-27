"""The function simulator: the reader's Lambda-shaped `handler(event, context=None)` run in execution environments
(24-FORMATS.md section 12, Decisions part B 11 to 14).

What it does here: building the event for each trigger (HTTP API payload v2.0, SQS `Records`, the pub/sub push),
the `context`, the timeout, the concurrency cap (429 for HTTP, "throttled" for a queue batch), cold starts after an
idle gap (module-level code reruns and the cold surcharge from capacity.yaml is added), `min_warm` environments that
never go cold, and turning what the handler returned or raised into a response or a batch outcome.

What it leaves to L6, as server.py does: building the callables from the reader's `<name>.py`. L6 registers them with
`set_handler(handler, init=None)`, where `handler(event, context, environment)` calls the reader's `handler` in the
module instance of that environment and `init(environment)` runs the module's top-level code for it. L6 keys a module
instance by `(environment.index, environment.generation)` and may keep it in `environment.memory`, so in-memory state
differs between environments and is gone after a cold start, as at work.

No `<name>.yaml`: the settings (`timeout_seconds`, `max_concurrency`, `min_warm`, `trigger`) come from the canvas
(24 12.5) and arrive as top-level keys of the part's spec, like a server's `copies`.
"""

import copy
import decimal
import json
import uuid
from bisect import bisect_left, insort

from .base import PartConfigError, ms_to_us
from .front import HttpPart
from .function_events import (LambdaContext, error_body, failed_items, http_event, push_event, queue_event,
                              to_http_response)
from .http_types import JSONResponse, error_response
from .registry import register

# Why these triggers: the arrows that can end at a function on the canvas (24 12.5: HTTP via a gateway or function
# URL, a queue mapping, a pub/sub subscription, a schedule). The arrow's source decides the event at run time; the
# setting is for the file header and the stage-1 checks (L7). Decided by Claude, owner to confirm: default "http".
TRIGGERS = ("http", "queue", "pubsub", "schedule")
# Why the default 30: 24 12.2 and Decision 13.
DEFAULT_TIMEOUT_S = 30
# Why: Azure Functions' Flex Consumption plan runs a function for 30 minutes unless set, and on every plan an HTTP
# caller gets an answer within 230 s or none
_AZURE_DEFAULT_TIMEOUT_S, _AZURE_HTTP_LIMIT_US = 1800, 230_000_000
# Why 1 second: Decision C9 makes every 429 carry an integer Retry-After; a throttle clears when any run ends and
# nothing says when, so the smallest whole second is the honest hint (Decided by Claude, owner to confirm).
THROTTLE_RETRY_AFTER_S = 1


class FunctionEnvironment:
    """One execution environment: its own module memory, warm or cold, busy or free.

    Why `generation`: a cold start is a new environment in the same slot; L6 keys the module instance by
    (index, generation) so module globals from before the idle gap are gone. Why `prewarmed`: a `min_warm`
    environment ran its init before any request (provisioned concurrency), so its first init costs no surcharge.
    """

    __slots__ = ("index", "memory", "generation", "initialized", "last_end_ms", "provisioned", "prewarmed", "runs")

    # Why 1-based: traces count environments from 1, as server copies are counted.
    def __init__(self, index, provisioned):
        self.index = index
        self.memory = {}
        self.generation = 0
        self.initialized = False
        self.last_end_ms = None
        self.provisioned = provisioned
        self.prewarmed = provisioned
        self.runs = 0

    def warm(self, now_ms, idle_gap_ms):
        """Whether a run now skips init. Why `provisioned` never expires: min_warm environments never go cold (14)."""
        if self.prewarmed:
            return True
        if not self.initialized:
            return False
        return self.provisioned or now_ms - self.last_end_ms < idle_gap_ms

    # Why a reset (not a new object): the slot keeps its index, so traces read "environment 1, generation 2".
    def reset(self):
        self.memory = {}
        self.generation += 1
        self.initialized = False


class _Run:
    """What one invocation came to. Why a small object: HTTP, queue and push turn the same facts into their own
    answers (a status, a delete list), so the run itself is written once."""

    __slots__ = ("kind", "value", "error", "request_id", "env", "cold")

    # Why kind is one of ok, error, timeout, throttled: the four ends 24 12.4 distinguishes.
    def __init__(self, kind, value=None, error=None, request_id=None, env=None, cold=False):
        self.kind = kind
        self.value = value
        self.error = error
        self.request_id = request_id
        self.env = env
        self.cold = cold


def _whole(spec, key, default, lo, hi, what):
    """A canvas setting that must be a whole number in lo..hi. Why bool refused: True is an int in Python, never a
    number of seconds."""
    v = spec.get(key, default)
    if type(v) is not int or not lo <= v <= hi:
        raise PartConfigError(f"function {what!r}: {key} must be a whole number from {lo} to {hi}, got {v!r}")
    return v


def check_queue_timeout(function_timeout_s, visibility_timeout_s, function="function", queue="queue"):
    """Stage 1 (Decision 13): a queue-fed function whose timeout is longer than the queue's visibility timeout is
    refused, because a message would come back to another run while the first still holds it [S160].

    Why equal is allowed: the rule is "not longer than". The wording follows Lambda's event-source-mapping refusal
    (unverified text). L7 calls this with both numbers when it sees the arrow.
    """
    if function_timeout_s > visibility_timeout_s:
        raise PartConfigError(
            f"function {function!r} has timeout_seconds {function_timeout_s}, longer than the visibility timeout "
            f"of queue {queue!r} ({visibility_timeout_s} s): a message would return to the queue while a run still "
            f"holds it; set the queue's visibility timeout to at least {function_timeout_s} s")


# Why: a synchronous invoke answers at most this much (Lambda quotas)
_RESPONSE_MAX = 6_291_556


# Why: the Lambda Python runtime writes a Decimal (what DynamoDB reads give) as a number, unlike plain json
def _marshal(value):
    if isinstance(value, decimal.Decimal):
        return int(value) if value.as_tuple().exponent >= 0 else float(value)
    raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


@register("function")
class FunctionPart(HttpPart):
    """Kind `function`. Why an HTTP part: a gateway, function URL or load balancer forwards an HttpRequest to it
    exactly as to a server (front.Network.send), so the request path needs no special case."""

    # Why: pubsub.link accepts a subscription to a part that declares it takes pushes, without naming compute kinds.
    accepts_push = True

    # Why every setting is checked here: a canvas value of the wrong type must stop the world with a clear message.
    def __init__(self, name, spec, env):
        super().__init__(name, spec, env)
        lat = env.latency
        self._env_cause = env.cause
        self._invoke_us = ms_to_us(lat["invoke_ms"], "invoke_ms")
        self._cold_us = ms_to_us(lat["cold_start_ms"], "cold_start_ms")
        self._idle_gap_ms = lat["idle_gap_ms"]
        azure = spec.get("component") == "azure.functions"
        self._http_limit_us = _AZURE_HTTP_LIMIT_US if azure else None
        self.timeout_seconds = _whole(spec, "timeout_seconds", _AZURE_DEFAULT_TIMEOUT_S if azure else DEFAULT_TIMEOUT_S,
                                      1, lat["timeout_max_s"], name)
        self._timeout_ms = self.timeout_seconds * 1000
        cap = spec.get("max_concurrency")
        # Why None means unlimited: 24 12.5's default; the account limit still caps it (capacity.yaml).
        self.max_concurrency = None if cap is None else _whole(spec, "max_concurrency", None, 1,
                                                               lat["concurrency_max"], name)
        # Why a cap that is never None: with no max_concurrency the account's default limit (capacity.yaml
        # concurrency_max) still stops new runs, so a burst cannot grow environments without bound.
        self._cap = lat["concurrency_max"] if self.max_concurrency is None else self.max_concurrency
        # Why min_warm <= max_concurrency: Lambda's provisioned concurrency cannot exceed reserved concurrency [S164].
        self.min_warm = _whole(spec, "min_warm", 0, 0, self._cap, name)
        self.trigger = spec.get("trigger", "http")
        if self.trigger not in TRIGGERS:
            raise PartConfigError(f"function {name!r}: trigger must be one of {', '.join(TRIGGERS)}, "
                                  f"got {self.trigger!r}")
        # Why a stream of its own: request ids repeat per seed whatever other parts draw (rand.py).
        self._rng = env.rand.stream(f"function:{name}")
        self.environments = [FunctionEnvironment(i, True) for i in range(1, self.min_warm + 1)]
        # Why a sorted list of free indexes: picking the lowest free warm environment walks only the free ones, and
        # releasing is one insort; the busy ones are never scanned.
        self._free = [e.index for e in self.environments]
        self._busy = 0
        self._handler = None
        self._init = None
        # Why None unless a cloud library sets it: an app of many functions (Azure Functions' FunctionApp) builds its
        # own events and picks the function; a `handler(event, context)` file never has one
        self.app = None
        # Why off unless a design uses katta.aws (cloud/aws/lambda_host.py): other designs keep ignoring a returned
        # `batchItemFailures`
        self.partial_batches = False
        # Why in the part: an Event invoke happens inside a request, and the part's state is what a race replay keeps.
        # [due_ms, attempt, payload text, causes]
        self.queued = []
        self._stats.update({"invocations": 0, "errors": 0, "timeouts": 0, "throttles": 0, "cold_starts": 0})

    # ---- the reader's code (registered by L6) ------------------------------------------------------------------
    def set_handler(self, handler, init=None):
        """Register `handler(event, context, environment)` and the optional `init(environment)` (module-level code).

        Why init apart: Lambda runs module-level code once per environment, before the first handler call there, and
        again after a cold start; the handler alone runs on every invocation [S166].
        """
        if not callable(handler) or (init is not None and not callable(init)):
            raise TypeError("a function's handler and init must be callable")
        self._handler = handler
        self._init = init

    # ---- environments -----------------------------------------------------------------------------------------
    def can_run(self):
        """Whether an invocation would start now. Why: the world's queue poller asks before receiving, so a full
        function leaves messages in the queue (they wait) instead of taking and throttling them."""
        return not self.down and self._busy < self._cap

    def _acquire(self, now):
        """The environment a run uses, or None when the cap is reached. Why the lowest free warm one first: reuse
        avoids a cold start, and a fixed order keeps traces identical; then a free cold slot; then a new one."""
        if self._busy >= self._cap:
            return None
        pick = None
        for i in self._free:
            e = self.environments[i - 1]
            if e.warm(now, self._idle_gap_ms):
                pick = e
                break
        if pick is None and self._free:
            pick = self.environments[self._free[0] - 1]
        if pick is None:
            pick = FunctionEnvironment(len(self.environments) + 1, False)
            self.environments.append(pick)
        else:
            del self._free[bisect_left(self._free, pick.index)]
        self._busy += 1
        return pick

    # Why: a finished run frees its environment and starts its idle time
    def _release(self, e, now):
        e.last_end_ms = now
        self._busy -= 1
        insort(self._free, e.index)

    # Why every environment goes cold: a restart is a redeploy; min_warm ones are provisioned again ahead of requests.
    def restart(self):
        super().restart()
        for e in self.environments:
            if e.initialized or e.generation:
                e.reset()
            e.prewarmed = e.provisioned

    # ---- one invocation ---------------------------------------------------------------------------------------
    def _invoke(self, build_event, ctx):
        """Run the handler once for the event `build_event(request_id)` builds, and set the call's latency.

        Why the work stays done after a timeout: Python cannot be stopped mid-statement here, so writes made before
        the deadline AND after it are kept (unverified simplification: Lambda cuts the run at the deadline). The
        caller still waits only until the deadline, and the environment is reset as Lambda resets it after a
        timeout (unverified).
        """
        if self._handler is None:
            raise RuntimeError(f"function {self.name!r} has no handler registered")
        clock = self._clock
        e = self._acquire(clock.now_ms)
        if e is None:
            self._stats["throttles"] += 1
            ctx.latency_us = self._refused_us
            ctx.detail = {"throttled": True, "in_flight": self._busy}
            return _Run("throttled")
        self._stats["invocations"] += 1
        e.runs += 1
        cold_us, cold = 0, False
        try:
            if not e.warm(clock.now_ms, self._idle_gap_ms) or not e.initialized:
                if not e.prewarmed:
                    cold, cold_us = True, self._cold_us
                    self._stats["cold_starts"] += 1
                if e.initialized:
                    e.reset()
                e.prewarmed = False
                if self._init is not None:
                    try:
                        self._init(e)
                    except Exception as exc:  # noqa: BLE001  (an init error fails this invocation; init reruns next time)
                        self._stats["errors"] += 1
                        # Why a reset: Lambda throws away an environment whose init failed, so the next call starts
                        # from a fresh module (empty memory, a new generation) instead of a half-run one.
                        e.reset()
                        return _Run("error", error=exc, env=e, cold=cold)
                e.initialized = True
            request_id = str(uuid.UUID(int=self._rng.getrandbits(128), version=4))
            start = clock.now_ms
            context = LambdaContext(request_id, clock, start + self._timeout_ms, self.name)
            # Why the event is built outside the handler's try: a fault in building it is the simulator's bug and
            # must raise loudly, not be reported as the reader's function error.
            event = build_event(request_id)
            try:
                value = self._handler(event, context, e)
                run = _Run("ok", value=value, request_id=request_id, env=e, cold=cold)
            except Exception as exc:  # noqa: BLE001  (any handler error is a function error, 24 12.4)
                run = _Run("error", error=exc, request_id=request_id, env=e, cold=cold)
            elapsed = clock.now_ms - start
            if elapsed + self.extra_latency_ms > self._timeout_ms:
                # Why a timeout replaces an error: the caller saw the deadline pass before any raise could reach it,
                # so a run that raised late is one timeout, never an error and a timeout counted twice.
                self._stats["timeouts"] += 1
                e.reset()
                run = _Run("timeout", request_id=request_id, env=e, cold=cold)
                cold_us += max(0, self._timeout_ms - elapsed) * 1000
            else:
                if run.kind == "error":
                    self._stats["errors"] += 1
                cold_us += self.extra_latency_ms * 1000
            return run
        finally:
            ctx.latency_us = self._invoke_us + cold_us
            # Why the end includes this call's own latency: the world moves the clock by it after the call, and the
            # idle gap counts from when the run really ended, so back-to-back calls one gap apart stay warm.
            self._release(e, clock.now_ms + ctx.latency_us // 1000)
            ctx.detail = {"environment": e.index, "generation": e.generation, "cold": cold}

    # ---- HTTP trigger (the HttpPart contract) -------------------------------------------------------------------
    def serve(self, req, ctx, options):
        """One HTTP request: the v2 event in, the proxy-integration response out (24 12.2 to 12.4)."""
        if self._http_limit_us is None:
            return self._serve_http(req, ctx, options)
        start = self._clock.now_ms
        resp = self._serve_http(req, ctx, options)
        # Why after the run: the work is done and stays done; only the caller's wait ends
        if (self._clock.now_ms - start) * 1000 + ctx.latency_us > self._http_limit_us:
            return error_response(504, "gateway_timeout")
        return resp

    # Why apart: serve adds the service's own limit on how long an answer may take
    def _serve_http(self, req, ctx, options):
        if self.app is not None:
            return self.app.serve(self, req, ctx)
        route_key = options.get("route_key", "$default")
        epoch_ms = self._clock.epoch_ms
        run = self._invoke(lambda rid: http_event(req, rid, epoch_ms, route_key), ctx)
        if run.kind == "throttled":
            # Why the header: Lambda names the throttle TooManyRequestsException (24 12.2, unverified on HTTP); the
            # body and Retry-After follow Decision C9 like every other 429 of the judge.
            return error_response(429, "too_many_requests", {"Retry-After": str(THROTTLE_RETRY_AFTER_S),
                                                             "X-Amzn-ErrorType": "TooManyRequestsException"})
        if run.kind == "timeout":
            ctx.detail["error"] = {"kind": "Timeout",
                                   "message": f"Task timed out after {self.timeout_seconds:.2f} seconds"}
            return error_response(504, "gateway_timeout")
        if run.kind == "error":
            # Why the record when there is one: see server.py; it names the reader's own error type
            ctx.detail["error"] = getattr(run.error, "record", None) or {"kind": type(run.error).__name__,
                                                                          "message": str(run.error)}
            return JSONResponse(error_body(run.error), 502)
        resp, reason = to_http_response(run.value)
        if resp is None:
            self._stats["errors"] += 1
            # Why the reason in the trace only: the caller sees what API Gateway sends, the reader sees why.
            ctx.detail["error"] = {"kind": "MalformedResponse", "message": reason}
            return error_response(502, "bad_gateway")
        return resp

    # ---- queue and pub/sub triggers (called by the world's consumer runtime) ------------------------------------
    def handle(self, request, ctx):
        """The Part contract: HTTP as every HTTP part; `QUEUE_BATCH` (queue name, messages) and `PUSH` (delivery)
        from the world's consumer runtime. Why ops on one entry: the world records every invocation as a hop the
        same way, whatever started it."""
        if request.op == "QUEUE_BATCH":
            return self.run_queue_batch(request.args[0], request.args[1], ctx)
        if request.op == "PUSH":
            return self.run_push(request.args[0], ctx)
        if request.op == "SCHEDULE":
            return self.run_scheduled(request.args[0], ctx)
        if request.op == "INVOKE":
            return self.run_invoke(request.args[0], ctx)
        if request.op == "INVOKE_ASYNC":
            return self.queue_invoke(request.args[0], ctx)
        if request.op == "INVOKE_QUEUED":
            return self.run_queued(request.args[0], ctx)
        if request.op == "STREAM_BATCH":
            return self.run_stream_batch(request.args[0], request.args[1], ctx)
        if request.op == "TASK":
            return self.run_task(request.args[0], ctx)
        if request.op == "APP":
            return self.app.invoke(self, request.args[0], ctx)
        return super().handle(request, ctx)

    def run_queue_batch(self, queue_name, messages, ctx):
        """Run the handler on one batch received from `queue_name` and say what the world does with it.

        Returns {"outcome", "delete", "request_id", "error"}: `ok` lists every receipt handle to delete; `error` and
        `timeout` delete nothing, so the whole batch returns after its visibility timeout (no partial batch failures
        yet, 24 12.3; a returned `batchItemFailures` is ignored); `throttled` and `unavailable` mean the batch was not
        run, so it simply waits (24 12.2: "a queue message simply waits"), which is not a failure.
        """
        if not messages:
            raise ValueError("run_queue_batch: a batch has at least one message")
        ctx.operation = f"SQS {queue_name}"
        run = self._run_event(lambda rid: queue_event(queue_name, messages), ctx)
        result = self._batch_result(run, [m["ReceiptHandle"] for m in messages])
        if self.partial_batches and run.kind == "ok":
            failed = failed_items(run.value, [m["MessageId"] for m in messages])
            if failed:
                result["delete"] = [m["ReceiptHandle"] for m in messages if m["MessageId"] not in failed]
                result["failed"] = len(failed)
        return result

    # Why apart from run_queue_batch: a stream keeps a position, so the answer is where the batch failed
    def run_stream_batch(self, stream_name, event, ctx):
        """One batch of a Kinesis shard. `failed_at` is the first sequence number to run again (None: all done)."""
        ctx.operation = f"Kinesis {stream_name}"
        ids = [r["kinesis"]["sequenceNumber"] for r in event["Records"]]
        run = self._run_event(lambda rid: event, ctx)
        result = self._batch_result(run, [])
        failed = failed_items(run.value, ids) if run.kind == "ok" else ids
        result["failed_at"] = min(failed, key=int) if failed else None
        return result

    # Why the value goes back as JSON text: an invoke's answer crosses the service as bytes, never as the same object
    def run_invoke(self, payload, ctx):
        """A synchronous invoke from code: {"outcome", "payload" (JSON text), "error", "request_id"}."""
        ctx.operation = "Invoke"
        run = self._run_event(lambda rid: json.loads(payload), ctx)
        out = self._batch_result(run, [])
        out["payload"] = "null"
        if run.kind == "ok":
            failed = None
            try:
                # Why bytes as they are: the runtime sends them without writing JSON
                out["payload"] = run.value.decode("utf-8", "replace") if isinstance(run.value, bytes) else \
                    json.dumps(run.value, default=_marshal)
            except (TypeError, ValueError) as err:
                failed = {"errorMessage": f"Unable to marshal response: {err}", "errorType": "Runtime.MarshalError"}
            if failed is None and len(out["payload"]) > _RESPONSE_MAX:
                out["payload"], failed = "null", {
                    "errorMessage": f"Response payload size exceeded maximum allowed payload size ({_RESPONSE_MAX} "
                                    "bytes).", "errorType": "Function.ResponseSizeTooLarge"}
            if failed is not None:
                self._stats["errors"] += 1
                out["outcome"], out["error"] = "error", failed
        return out

    # Why only queued here: the run happens on the world's next step, as Lambda's own queue delivers it later
    def queue_invoke(self, payload, ctx):
        """An invoke with InvocationType Event."""
        ctx.operation = "InvokeAsync"
        ctx.latency_us = self._refused_us
        if self.down:
            return False
        self.queued.append([self._clock.now_ms, 1, payload, self._env_cause.ids])
        return True

    # Why: flushing or restarting the function keeps what Lambda holds for it; only running it takes an event out
    def run_queued(self, payload, ctx):
        ctx.operation = "Invoke (Event)"
        return self._batch_result(self._run_event(lambda rid: json.loads(payload), ctx), [])

    def run_push(self, delivery, ctx):
        """Run the handler on one pub/sub push (an item of PubSubPart.take_push_deliveries()).

        Same outcomes as a queue batch; the world applies SNS's asynchronous retries and the subscription's
        dead-letter queue on `error` or `timeout` (24 12.2: two retries for an asynchronous invoke).
        """
        if self.app is not None:
            return self.app.push(self, delivery, ctx)
        ctx.operation = f"{'EventBridge' if delivery.get('eventbridge') else 'SNS'} {delivery['topic']}"
        return self._batch_result(self._run_event(lambda rid: push_event(delivery), ctx), [])

    def run_scheduled(self, fire, ctx):
        """Run the handler on one scheduler fire (an item of SchedulerPart.take_fires()): the event is the fire's
        payload, as EventBridge Scheduler passes a Lambda target its Input [S167]. Same outcomes as a push; the
        scheduler's own retry policy (report_result) decides what a failure leads to, so no Lambda retries are added
        here (Decided by Claude, owner to confirm: the scheduler's policy is the one the reader configures).

        Why a deep copy: the handler may change its event, and a retry or the duplicate fire must see the payload.
        """
        if self.app is not None:
            return self.app.schedule(self, fire, ctx)
        ctx.operation = f"Scheduler {fire['schedule']}"
        return self._batch_result(self._run_event(lambda rid: copy.deepcopy(fire["payload"]), ctx), [])

    def run_task(self, data, ctx):
        """Run the handler for one workflow task: the event is the state's input and the return value its output, as
        Step Functions invokes a Lambda function."""
        ctx.operation = "Workflow task"
        if self.app is not None:
            return {"outcome": "refused", "value": None,
                    "error": {"errorType": "States.TaskFailed", "errorMessage": "a workflow can only call a function "
                              "with a plain handler"}}
        run = self._run_event(lambda rid: copy.deepcopy(data), ctx)
        return {"outcome": run.kind, "value": run.value,
                "error": error_body(run.error) if run.kind == "error" else None}

    # Why a down function answers "unavailable" (not an exception): the poller keeps the work, as for a throttle.
    def _run_event(self, build, ctx):
        if self.down:
            ctx.latency_us = self._refused_us
            return _Run("unavailable")
        return self._invoke(build, ctx)

    # Why one shape for both triggers: the consumer runtime reads one result type
    @staticmethod
    def _batch_result(run, handles):
        return {"outcome": run.kind, "delete": handles if run.kind == "ok" else [], "request_id": run.request_id,
                "error": error_body(run.error) if run.kind == "error" else None}

    # Why: the meter and the result screen read invocations, errors, timeouts, throttles and cold starts
    def stats(self):
        out = super().stats()
        out["environments"] = len(self.environments)
        out["in_flight"] = self._busy
        return out

