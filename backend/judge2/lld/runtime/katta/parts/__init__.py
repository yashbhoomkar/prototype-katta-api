"""The part simulators. Importing this package registers every one of them (see registry.py)."""

from . import sql, cache, kv, docs, widecol, blob, search, queue, pubsub, stream  # noqa: F401  (imported for their `@register` side effect)
# Why a second line: the front parts (L4d) register here; kept apart so parallel phases merge cleanly.
from . import server, lb, gateway, cdn, waf, dns, outside  # noqa: F401,E402
# Why its own line (L4c part 2): the worker consumer runtime; parallel phases each add a line so merges stay clean.
from . import worker  # noqa: F401,E402
# Why a line of its own: L4c part 2's function part (24-FORMATS.md section 12) registers here; parallel phases each add
# a line, so merges stay clean.
from . import function  # noqa: F401,E402
# Why its own line (L4c part 2): the scheduler registers here; parallel phases each add a line so merges stay clean.
from . import scheduler  # noqa: F401,E402
# L16b: the managed services (kinds that had no client)
from . import realtime, notification, workflow  # noqa: F401,E402
from . import vector  # noqa: F401,E402
from . import timeseries  # noqa: F401,E402
from . import graph  # noqa: F401,E402
from . import files  # noqa: F401,E402
from . import identity  # noqa: F401,E402
from . import secrets  # noqa: F401,E402
from . import mlmodel  # noqa: F401,E402
from . import monitoring  # noqa: F401,E402
from . import warehouse  # noqa: F401,E402
from . import pipeline  # noqa: F401,E402
from . import coordination  # noqa: F401,E402
# Why after sql: it takes that simulator's place, adding the standby that `target_session_attrs` asks for
from . import sql_replica  # noqa: F401,E402
