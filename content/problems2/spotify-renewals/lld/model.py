"""The behaviour model of spotify-renewals (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/members", "join"),
    ("POST", "/renewals/run", "run_renewals"),
    ("DELETE", "/members/{member_id}", "cancel"),
    ("GET", "/members/{member_id}", "show_member"),
]


def error(status, code):
    """The description's error body, always {"error": "<code>"}."""
    return status, {"error": code}


def match(template, path):
    """The path parameters when `path` fits `template`, else None."""
    want, have = template.split("/"), path.split("/")
    if len(want) != len(have):
        return None
    found = {}
    for w, h in zip(want, have):
        if w.startswith("{"):
            found[w[1:-1]] = h
        elif w != h:
            return None
    return found


class Model:
    """The state of the service as the description defines it."""

    def __init__(self):
        self.start()

    def copy(self):
        """An independent copy, to try another order of the same racing requests."""
        return _copy.deepcopy(self)

    # Why the time range: a request may be handled at any moment between its sending and its answer.
    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):
        """None if `response` is allowed after the history so far (and record it), else the reason it is not."""
        self.sent, self.done = sent_ms, done_ms
        status, got = response[0], response[1] if isinstance(response[1], dict) else {}
        for verb, template, name in ROUTES:
            found = match(template, path) if verb == method else None
            if found is None:
                continue
            want_status, want = getattr(self, name)(got, body or {}, **found, **(query or {}))
            # Why extra fields pass: only the described fields are the service's promise.
            if status == want_status and all(k in got and got[k] == v for k, v in want.items()):
                return None
            return f"{method} {path} gave {status} {got}; allowed: {want_status} {want}"[:600]
        raise ValueError(f"the description has no endpoint {method} {path}")

    # ---- the rules of this problem: each method gets the answer (for ids the service picks), the body, the path and the query ----

    def start(self):
        # Why: members by id, who has joined, and the last days that were run.
        self.members = {}
        self.customers = set()
        self.latest = ""
        self.latest_at = 0
        self.recent = {}

    def as_day(self, text):
        import datetime
        try:
            day = datetime.date.fromisoformat(text)
        except ValueError:
            return None
        # Why: the statement takes no day after 2100-12-31.
        return day if day.isoformat() == text and text <= "2100-12-31" else None

    def month_after(self, text, anchor):
        import datetime
        day = datetime.date.fromisoformat(text)
        year, month = day.year + (day.month == 12), day.month % 12 + 1
        last = (datetime.date(year + (month == 12), month % 12 + 1, 1) - datetime.timedelta(days=1)).day
        return datetime.date(year, month, min(anchor, last)).isoformat()

    def join(self, got, body):
        day = self.as_day(body["starts_on"])
        if day is None:
            return error(400, "invalid_day")
        if body["customer_id"] in self.customers:
            return error(409, "already_member")
        self.customers.add(body["customer_id"])
        member_id = (got or {}).get("member_id") or "m%d" % len(self.members)
        paid = self.month_after(day.isoformat(), day.day)
        self.members[member_id] = {"paid": paid, "anchor": day.day, "cancelled": False, "other": None, "until": 0}
        # Why either date: a run of the last 60 seconds that is still being worked through may or may not reach a new member.
        if self.sent - self.recent.get(paid, -100000) < 60000:
            self.members[member_id].update(other=self.month_after(paid, day.day), until=self.recent[paid] + 60000)
        return 201, {"member_id": member_id, "paid_until": paid}

    def run_renewals(self, got, body):
        if self.as_day(body["day"]) is None:
            return error(400, "invalid_day")
        day = body["day"]
        for m in self.members.values():
            if not m["cancelled"] and m["paid"] == day:
                # Why the old date stays possible: the work may take 60 seconds.
                m.update(paid=self.month_after(day, m["anchor"]), other=day, until=self.done + 60000)
        self.recent[day] = self.done
        if day > self.latest:
            self.latest, self.latest_at = day, self.done
        return 202, {"day": day}

    def settle(self, member, said):
        # Why the answer is taken over: while the work of a run is under way, both dates are right.
        if member["other"] is not None:
            if said == member["other"] and (self.sent < member["until"] or said > member["paid"]):
                return said
            if self.sent >= member["until"]:
                member["other"] = None
        return member["paid"]

    def cancel(self, got, body, member_id):
        member = self.members.get(member_id)
        if member is None:
            return error(404, "not_found")
        if not member["cancelled"]:
            member["paid"] = self.settle(member, (got or {}).get("ends_on"))
            member["cancelled"], member["other"] = True, None
        return 200, {"ends_on": member["paid"]}

    def show_member(self, got, body, member_id):
        member = self.members.get(member_id)
        if member is None:
            return error(404, "not_found")
        paid = self.settle(member, (got or {}).get("paid_until"))
        answer = {"active": True, "paid_until": paid}
        if member["cancelled"] and self.latest >= paid:
            answer["active"] = False
            # Why left open: the statement gives the run 60 seconds.
            if self.sent - self.latest_at < 60000:
                del answer["active"]
        return 200, answer
