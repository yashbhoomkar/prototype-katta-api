"""`vector(name)`: the reader's client of a vector database, shaped like Pinecone's Python client
(`pc.Index("x").upsert / query / fetch / delete`). Why Pinecone and not Qdrant: its calls take plain dicts and lists,
so no model classes are needed to copy an example. Errors have its names (PineconeApiException, PineconeNotFoundException)."""

from ..errors import PineconeApiException
from .managed import Reply, factory, plain


def _one(raw):
    """One vector as (id, values, metadata), from either form the library takes."""
    if isinstance(raw, dict) and set(raw) <= {"id", "values", "metadata"} and {"id", "values"} <= set(raw):
        key, values, meta = raw["id"], raw["values"], raw.get("metadata")
    elif isinstance(raw, tuple) and len(raw) in (2, 3):
        key, values, meta = (*raw, None)[:3]
    else:
        raise PineconeApiException(400, 'a vector is {"id", "values", "metadata"} or (id, values, metadata)')
    return (key, plain(values, "upsert", "values"), plain(meta or {}, "upsert", "metadata"))


def _plain_list(value, op, what):
    return None if value is None else plain(value, op, what)


class Index:
    __slots__ = ("_call", "_name")

    def __init__(self, call, name):
        self._call = call
        self._name = name

    def upsert(self, vectors, namespace=""):
        if not isinstance(vectors, (list, tuple)):
            raise PineconeApiException(400, "vectors must be a list")
        return Reply(self._call("upsert", self._name, namespace, [_one(v) for v in vectors]))

    def fetch(self, ids, namespace=""):
        found = self._call("fetch", self._name, namespace, _plain_list(ids, "fetch", "ids"))
        return Reply(vectors={k: Reply(v) for k, v in found.items()}, namespace=namespace)

    def delete(self, ids=None, delete_all=False, namespace="", filter=None):
        return Reply(self._call("delete", self._name, namespace, _plain_list(ids, "delete", "ids"), bool(delete_all),
                                _plain_list(filter, "delete", "filter")))

    def query(self, vector=None, id=None, top_k=10, namespace="", filter=None, include_values=False,
              include_metadata=False):
        found = self._call("query", self._name, namespace, _plain_list(vector, "query", "vector"), id, top_k,
                           _plain_list(filter, "query", "filter"), bool(include_values), bool(include_metadata))
        return Reply(matches=[Reply(m) for m in found], namespace=namespace)

    def describe_index_stats(self):
        return Reply(self._call("describe_index_stats", self._name, ""))


class VectorClient:
    __slots__ = ("_call",)

    def __init__(self, call):
        self._call = call

    def Index(self, name):
        return Index(self._call, name)


def make_vector_client(world):
    return factory(world, "vector-database", "vector", VectorClient)
