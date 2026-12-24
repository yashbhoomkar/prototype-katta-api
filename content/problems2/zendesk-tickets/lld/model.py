"""The behaviour model of zendesk-tickets (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/agents/{agent_id}", "set_agent"),
    ("POST", "/tickets", "add_ticket"),
    ("POST", "/tickets/{ticket_id}/close", "close_ticket"),
    ("GET", "/agents/{agent_id}/tickets", "list_tickets"),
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
        # Why: the agents, the tickets and the waiting line are all that the description remembers.
        self.agents = {}
        self.tickets = {}
        self.keys = {}
        self.waiting = []

    def give(self):
        # Why a loop: one change can free more than one place.
        while self.waiting:
            free = sorted((len(a["open"]), i) for i, a in self.agents.items() if a["online"] and len(a["open"]) < a["most"])
            if not free:
                return
            ticket_id = self.waiting.pop(0)
            self.tickets[ticket_id]["agent"] = free[0][1]
            self.agents[free[0][1]]["open"].append(ticket_id)

    def set_agent(self, got, body, agent_id):
        if not 1 <= body["most"] <= 20:
            return error(400, "invalid_most")
        agent = self.agents.setdefault(agent_id, {"open": []})
        agent.update(online=body["online"], most=body["most"])
        self.give()
        return 200, {"agent_id": agent_id}

    def add_ticket(self, got, body):
        ticket_id = self.keys.get(body["ticket_key"])
        if ticket_id is None:
            ticket_id = (got or {}).get("ticket_id") or "t%d" % (len(self.tickets) + 1)
            self.keys[body["ticket_key"]] = ticket_id
            self.tickets[ticket_id] = {"agent": None, "open": True, "n": len(self.tickets)}
            self.waiting.append(ticket_id)
            self.give()
        answer = {"ticket_id": ticket_id}
        if self.tickets[ticket_id]["agent"] is not None:
            answer["agent_id"] = self.tickets[ticket_id]["agent"]
        return 201, answer

    def close_ticket(self, got, body, ticket_id):
        ticket = self.tickets.get(ticket_id)
        if ticket is None:
            return error(404, "not_found")
        if ticket["open"]:
            ticket["open"] = False
            if ticket_id in self.waiting:
                self.waiting.remove(ticket_id)
            else:
                self.agents[ticket["agent"]]["open"].remove(ticket_id)
            self.give()
        return 200, {"closed": True}

    def list_tickets(self, got, body, agent_id):
        agent = self.agents.get(agent_id)
        if agent is None:
            return error(404, "not_found")
        return 200, {"ticket_ids": sorted(agent["open"], key=lambda t: self.tickets[t]["n"])}
