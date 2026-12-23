"""`warehouse(name)`: the reader's client of a data warehouse: `load_rows` in batches and `query` with SQL."""

from ..parts.managed import refusal
from .managed import factory, text


class QueryResult(list):
    """The rows as dicts, with `total_bytes_processed`, the figure a warehouse bills by."""

    total_bytes_processed = 0


class WarehouseClient:
    __slots__ = ("_call",)

    def __init__(self, call):
        self._call = call

    def load_rows(self, table, rows):
        if not isinstance(rows, (list, tuple)) or not rows or not all(
                isinstance(r, dict) and all(isinstance(k, str) for k in r) for r in rows):
            raise refusal("ValidationException", "rows must be a non-empty list of dicts", "LoadRows")
        # Why copied: the call is kept for traces and replays, and the reader may change theirs afterwards
        return self._call("load_rows", text(table, "LoadRows", "table"), [dict(r) for r in rows])

    def query(self, sql, params=None):
        reply = self._call("query", text(sql, "Query", "sql"),
                           list(params) if isinstance(params, (list, tuple)) else params)
        result = QueryResult(reply["rows"])
        result.total_bytes_processed = reply["total_bytes_processed"]
        return result


def make_warehouse_client(world):
    return factory(world, "data-warehouse", "warehouse", WarehouseClient)
