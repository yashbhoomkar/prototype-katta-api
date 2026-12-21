"""The part simulators. Importing this package registers every one of them (see registry.py)."""

from . import sql, cache, kv, docs, widecol, blob, search, queue, pubsub, stream  # noqa: F401  (imported for their `@register` side effect)
