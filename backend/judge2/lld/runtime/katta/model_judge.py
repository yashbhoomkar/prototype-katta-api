"""The behaviour model over recorded requests (plan phase L9, 23-LLD-JUDGE-PLAN.md section 7.2): `matches_model`.

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot write their expected responses down, so
they ask the problem's model.py whether the reader's answers are allowed. model.py is ours (trusted), server-only, and
is passed in as text; reader code never sees this module's namespace.
"""

import itertools
import json

from .clock import EPOCH_MS

# Why cached by text: one problem's model is used for every test of every design; compiling it again repeats work.
_MODELS = {}


def _model_class(source):
    """model.py's `Model`. Why exec in a fresh namespace: it is a file of one problem, not a module of the runtime."""
    found = _MODELS.get(source)
    if found is None:
        namespace = {"__name__": "katta_behaviour_model"}
        exec(compile(source, "model.py", "exec"), namespace)
        found = _MODELS[source] = namespace["Model"]
    return found


def _observe(model, event):
    """None when the model allows the answer (and records it), else its reason. Why epoch times: the model's contract."""
    return model.observe(event["method"], event["path"], event["body"], EPOCH_MS + event["sent_ms"],
                         EPOCH_MS + event["done_ms"], (event["status"], event["response"]), event.get("query"))


def _first_reason(model, events):
    """The first refused event's reason, or None. Why lazy: a refused event leaves the model unchanged, stop there."""
    return next((reason for reason in (_observe(model, e) for e in events) if reason), None)


def _group_reason(state, group):
    """None when some one-at-a-time order of the racing requests, then the later ones, is allowed; else one reason.

    Why permutations: "the responses must match some one-at-a-time order" (L-G10); a race has two requests, so two."""
    reason = None
    for order in itertools.permutations(group["race"]):
        reason = _first_reason(state.copy(), [*order, *group["after"]])
        if reason is None:
            return None
    return reason


def judge(req):
    """{"model", "history": [events], "groups": [{"race", "after"}]} -> {"history": None | reason, "groups": [...]}.

    Why history once and groups after it: every schedule of a race starts from the same set-up, so the model's state is
    built once and copied per order; groups that asked and answered the same are judged once.
    """
    state = _model_class(req["model"])()
    failed = _first_reason(state, req.get("history", []))
    if failed is not None:
        return {"history": failed, "groups": []}
    memo, out = {}, []
    for group in req.get("groups", []):
        # Why times are left out of the key: the same seed gives each schedule the same times to within a few
        # milliseconds, and the model allows a whole second around an expiry
        key = json.dumps([[[e["method"], e["path"], e.get("query"), e["body"], e["status"], e["response"]] for e in group[part]]
                          for part in ("race", "after")], sort_keys=True)
        if key not in memo:
            memo[key] = _group_reason(state, group)
        out.append(memo[key])
    return {"history": None, "groups": out}
