"""The realtime gateway simulator: the long-lived connections of the callers' apps, the groups (rooms) they are in,
and what the design pushes to them. Shaped like Azure Web PubSub's service (hub, groups, users).

What it keeps from the real service: a message to a connection that is gone is dropped without an error (at most
once, no replay after a reconnect), one unit holds a fixed number of connections, one message has a largest size and
the service takes a bounded number of messages a second. Not modelled: messages FROM a client to the design (a client
calls the design's HTTP endpoints instead), and connect or disconnect events.

The file is `<name>.yaml`, and may be empty:
    auto_join: [everyone]     # groups every new connection is put in
"""

import json

from .base import ClientFacing, PartConfigError, config_line
from .managed import ManagedPart, refusal, settings
from .registry import register


@register("realtime-gateway")
class RealtimePart(ManagedPart, ClientFacing):
    def __init__(self, name, spec, env):
        lat = env.latency
        super().__init__(name, env, lat["send_ms"])
        config = settings(spec, {"auto_join"})
        auto = config.get("auto_join") or []
        if not isinstance(auto, list) or not all(isinstance(g, str) and g for g in auto):
            raise PartConfigError("auto_join is a list of group names", config_line(spec.get("lines"), "auto_join"))
        self._auto_join = tuple(auto)
        units = (spec.get("sizes") or {}).get("nodes") or 1
        self._capacity = lat["connections_per_unit"] * units
        self._message_max = lat["message_max_bytes"]
        self._rate = lat["messages_per_s"]
        # connection id -> user id or None; group -> ids (a dict used as an ordered set)
        self._connections = {}
        self._groups = {}
        self._inbox = {}
        # Why kept here though only Azure's client adds to it: a connection made later joins its user's groups
        self._user_groups = {}
        # Why one window: the quota is per second of the simulated clock
        self._window = (-1, 0)
        self._stats = {"requests": 0, "delivered": 0, "dropped": 0, "throttled": 0, "refused_connections": 0}
        self._ops = {"send_to_connection": self._to_connection, "send_to_group": self._to_group,
                     "send_to_user": self._to_user, "send_to_all": self._to_all,
                     "add_connection_to_group": self._join, "remove_connection_from_group": self._leave,
                     "connection_exists": self._exists, "close_connection": self._close}

    def handle(self, request, ctx):
        ctx.operation = request.op
        self._open(ctx)
        self._stats["requests"] += 1
        # Why the fallback: realtime_native.py adds operations that only a cloud's client calls
        return (self._ops.get(request.op) or getattr(self, "_do_" + request.op))(ctx, *request.args)

    # ---- sending ----------------------------------------------------------------------------------------------
    def _deliver(self, ctx, ids, message):
        """Put one message in the inbox of every open connection of `ids`; returns how many got it."""
        text = message if isinstance(message, str) else json.dumps(message, separators=(",", ":"))
        if len(text.encode("utf-8")) > self._message_max:
            raise refusal("PayloadTooLargeException", f"the message is over {self._message_max} bytes",
                          "PostToConnection", 413)
        live = [i for i in ids if i in self._connections]
        second = self._clock.now_ms // 1000
        used = self._window[1] if self._window[0] == second else 0
        if used + max(1, len(live)) > self._rate:
            self._stats["throttled"] += 1
            raise refusal("LimitExceededException", "Rate exceeded", "PostToConnection", 429)
        self._window = (second, used + max(1, len(live)))
        for i in live:
            self._inbox[i].append(message if isinstance(message, str) else json.loads(text))
        self._stats["delivered"] += len(live)
        self._stats["dropped"] += len(ids) - len(live)
        ctx.detail = {"delivered": len(live), "gone": len(ids) - len(live)}

    def _to_connection(self, ctx, connection_id, message):
        self._deliver(ctx, [connection_id], message)

    def _to_group(self, ctx, group, message):
        self._deliver(ctx, list(self._groups.get(group, ())), message)

    def _to_user(self, ctx, user, message):
        self._deliver(ctx, [i for i, u in self._connections.items() if u == user], message)

    def _to_all(self, ctx, message):
        self._deliver(ctx, list(self._connections), message)

    # ---- groups and connections -------------------------------------------------------------------------------
    def _join(self, ctx, group, connection_id):
        if connection_id not in self._connections:
            raise refusal("GoneException", f"there is no connection {connection_id}", "AddConnectionToGroup", 410)
        self._groups.setdefault(group, {})[connection_id] = True

    def _leave(self, ctx, group, connection_id):
        self._groups.get(group, {}).pop(connection_id, None)

    def _exists(self, ctx, connection_id):
        return connection_id in self._connections

    def _close(self, ctx, connection_id):
        self.disconnect(connection_id)

    # ---- what a client does (test steps) ----------------------------------------------------------------------
    def connect(self, id, user=None):
        if self.down or (id not in self._connections and len(self._connections) >= self._capacity):
            self._stats["refused_connections"] += 1
            return {"connected": False}
        self.disconnect(id)
        self._connections[id] = user
        self._inbox[id] = []
        for group in (*self._auto_join, *self._user_groups.get(user, ())):
            self._groups.setdefault(group, {})[id] = True
        return {"connected": True}

    def disconnect(self, id):
        self._connections.pop(id, None)
        for members in self._groups.values():
            members.pop(id, None)

    def received(self, id):
        got = self._inbox.get(id, [])
        if id in self._inbox:
            self._inbox[id] = []
        return got

    # Why: a restart of the gateway drops every socket, which is what clients of a real one see
    def kill(self):
        super().kill()
        self._connections.clear()
        self._groups.clear()

    def flush(self):
        self._connections.clear()
        self._groups.clear()
        self._inbox.clear()
        self._user_groups.clear()

    def snapshot(self):
        return {"connections": dict(self._connections), "groups": {g: sorted(m) for g, m in self._groups.items() if m},
                "inbox": {i: list(v) for i, v in self._inbox.items()}}

    def stats(self):
        return {**self._stats, "connections": len(self._connections)}
