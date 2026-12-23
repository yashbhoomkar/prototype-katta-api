"""The leaderboard's behaviour model (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every expected response by hand,
so they ask this model which responses the description allows after a given history. It is a plain, single-process
description of the two endpoints, written from problem.yaml. It is not a design and is never sent to the browser.
"""

import copy as _copy
from urllib.parse import unquote

# Why 5000: "a top list may be at most 5 seconds old" (problem.yaml).
FRESH_MS = 5000
# Why 100: the length of a top list (problem.yaml).
LIST_SIZE = 100


def _refuse(what, response, allowed):
    """One reason text for both endpoints. Why cut: a list of 100 must not flood the result screen."""
    return f"{what} gave {response[0]} {response[1]}; allowed: {allowed}"[:600]


class Model:
    """The state of the service as the description defines it: each player's game and score, and when it changed."""

    def __init__(self):
        # Why the history and not only the latest: a list may be up to 5 seconds old, so an older score may still show.
        # player_id -> [(accepted_ms, game_id, score), ...] in the order accepted
        self.players = {}

    def copy(self):
        """An independent copy, to try another order of the same racing requests."""
        return _copy.deepcopy(self)

    def _allowed(self, game, since_ms):
        """player_id -> the scores they may show with in this game (None: may be absent) in a list this fresh."""
        out = {}
        for player, history in self.players.items():
            options = set()
            # Why absent first: before their first accepted score a player is in no list.
            if history[0][0] > since_ms:
                options.add(None)
            for i, (_, its_game, score) in enumerate(history):
                # Why: a score counts if it was still the player's one at some moment the list may be from
                if i + 1 == len(history) or history[i + 1][0] > since_ms:
                    options.add(score if its_game == game else None)
            out[player] = options
        return out

    def _top(self, game, sent_ms, response):
        """Why per player: any list at most 5 seconds old is right, however the service keeps it."""
        allowed = self._allowed(game, sent_ms - FRESH_MS)
        body = response[1] if isinstance(response[1], dict) else {}
        entries = body.get("entries")
        ok = (response[0] == 200 and body.get("game_id") == game and isinstance(entries, list)
              and len(entries) <= LIST_SIZE
              and all(isinstance(e, dict) and isinstance(e.get("player_id"), str) and type(e.get("score")) is int
                      for e in entries))
        if ok:
            # Why (-score, player_id): highest first, equal scores by player id as text (problem.yaml)
            order = [(-e["score"], e["player_id"]) for e in entries]
            listed = {e["player_id"] for e in entries}
            ok = (all(a < b for a, b in zip(order, order[1:])) and len(listed) == len(entries)
                  and all(e["score"] in allowed.get(e["player_id"], ()) for e in entries))
            for player, options in allowed.items():
                if ok and player not in listed and None not in options:
                    # Why: a player who must be in this game may be left out only below a full list
                    ok = len(entries) == LIST_SIZE and any((-s, player) > order[-1] for s in options)
        if ok:
            return None
        now = {p: h[-1][2] for p, h in self.players.items() if h[-1][1] == game}
        best = sorted(now.items(), key=lambda kv: (-kv[1], kv[0]))[:8]
        return _refuse(f"GET /games/{game}/top", response,
                       f"200 with the top {LIST_SIZE} of at most 5 s ago; {len(now)} players now, best {best}")

    def _submit(self, game, body, done_ms, response):
        """Why the score first: a score below zero is refused and changes nothing."""
        what = f"POST /games/{game}/scores {body}"
        player, score = body["player_id"], int(body["score"])
        got = response[1] if isinstance(response[1], dict) else {}
        if score < 0:
            ok = response[0] == 400 and got.get("error") == "invalid_score"
            return None if ok else _refuse(what, response, "400 invalid_score")
        kept = {"player_id": player, "game_id": game, "score": score}
        if response[0] != 200 or any(got.get(k) != v for k, v in kept.items()):
            return _refuse(what, response, f"200 {kept}")
        self.players.setdefault(player, []).append((done_ms, game, score))
        return None

    # Why the unused query: every problem's model is called with the same arguments (L-G10, L-G11).
    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):
        """None if `response` is allowed after the history so far (and record it), else the reason it is not."""
        parts = [unquote(p) for p in path.split("/")[1:]]
        if method == "GET" and len(parts) == 3 and parts[0] == "games" and parts[2] == "top":
            return self._top(parts[1], sent_ms, response)
        if method == "POST" and len(parts) == 3 and parts[0] == "games" and parts[2] == "scores":
            return self._submit(parts[1], body, done_ms, response)
        # Why an error, not a pass: a request the description does not have means the test itself is wrong.
        raise ValueError(f"the leaderboard has no endpoint {method} {path}")
