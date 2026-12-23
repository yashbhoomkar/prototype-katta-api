"""Cloud Scheduler's job operations (EventBridge Scheduler's too, with `aws.` names: both prefixes are 4 letters) on the scheduler part: read a job, pause, resume, run now, delete.

Why apart from scheduler.py and loaded on the first such call: a scheduler is otherwise never called from code. The
jobs are the schedules of the part's file; code cannot add or change one while running.
"""

from ..errors import ClientError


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
