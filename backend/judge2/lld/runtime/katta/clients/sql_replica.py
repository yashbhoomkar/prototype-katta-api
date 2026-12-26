"""`sql(name, target_session_attrs=...)`: libpq's own words for which server of a database a connection is for.

Why a wrapper around clients/sql.py: without the setting, or with one that means the primary, the connection is exactly
the one that file makes. A standby connection is the same class; only its calls go to the part's standby
(parts/sql_replica.py).
"""

import re

from ..errors import OperationalError
from .sql import Connection, make_sql_client

# Why libpq's list: the values a reader may pass
_PRIMARY = (None, "any", "primary", "read-write")   # "any" goes to the first host, which is the primary
_STANDBY = {"standby": "server is not in hot standby mode", "read-only": "session is not read-only",
            "prefer-standby": None}   # value -> libpq's words when there is no standby (None: take the primary)
# Why read from the files: the committed data must be kept from before the first connection, which may be made inside a
# transaction. The same two patterns decide in transformers/old_reads.js whether L-G17 runs
_SETTING = re.compile(r"target_session_attrs")
_VALUE = re.compile(r"""["'](prefer-standby|standby|read-only)["']""")
# Why dropped: the starter's notes name the setting in comments, which asks for nothing
_COMMENT = re.compile(r"^\s*#.*$", re.M)


def make_sql_replica_client(world, files):
    """The `sql` function of one world; `files`: the design's sources by path."""
    primary_sql = make_sql_client(world)
    code = [_COMMENT.sub("", text) for path, text in files.items() if path.endswith(".py")]
    if any(_SETTING.search(t) for t in code) and any(_VALUE.search(t) for t in code):
        for name in world.part_names("sql-database"):
            world.part(name).arm()

    def sql(name, row_factory=None, target_session_attrs=None):
        # Why first: an unknown database or row_factory fails as it does without the setting
        connection = primary_sql(name, row_factory)
        if target_session_attrs in _PRIMARY:
            return connection
        if not isinstance(target_session_attrs, str) or target_session_attrs not in _STANDBY:
            raise OperationalError(f'connection failed: invalid target_session_attrs value: "{target_session_attrs}"')
        part = world.part(name)
        if not part.replicas:
            missing = _STANDBY[target_session_attrs]
            if missing is None:
                return connection
            raise OperationalError(f'connection failed: connection to server for "{name}" failed: {missing}')
        part.arm()

        # Why an operation of its own: the race runner takes a primary's rows ahead of an "execute", never a standby's
        def send(query, params):
            return world.call_part(name, "replica", ("execute", query, params))

        def step(op, *args):
            return world.call_part(name, "replica", (op, *args))

        return Connection(send, step, row_factory == "dict")

    return sql
