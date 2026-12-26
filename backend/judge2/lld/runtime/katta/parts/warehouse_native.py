"""What the warehouse does only for cloud libraries (cloud/aws/analytics.py, cloud/gcp/bigquery.py): streaming
inserts, and a query that is
started, watched and read afterwards. It runs as `query` does, and its result is ready after the time the scan takes.

Every op starts with `query_`, so the meter and the engine count each as a read request.
"""

from ..errors import Error as SqlError
from .managed import extends
from .warehouse import WarehousePart

_LOAD = WarehousePart._do_load_rows


@extends(WarehousePart)
class WarehouseNative:
    """Added to WarehousePart; uses its `_do_query`."""

    def _do_load_rows(self, ctx, table, rows, streaming=None, typed=False):
        """`load_rows`, or with `streaming` = (skip invalid, ignore unknown) BigQuery's streaming insert: a row with a
        column the table lacks is reported by its index, and without `skip invalid` it stops the others."""
        if streaming is None:
            return _LOAD(self, ctx, table, rows, None, typed)
        skip, ignore = streaming
        known = set(self._columns.get(table, ()))
        if not known:
            return _LOAD(self, ctx, table, rows)
        good, errors = [], []
        for at, row in enumerate(rows):
            if ignore:
                row = {k: v for k, v in row.items() if k in known}
            extra = sorted(set(row) - known)
            if extra or not row:
                what = f"no such field: {extra[0]}." if extra else "empty row"
                errors.append({"index": at, "errors": [{"reason": "invalid", "message": what}]})
            else:
                good.append((at, row))
        if good and not (errors and not skip):
            try:
                _LOAD(self, ctx, table, [row for _, row in good])
                return {"rows": len(good), "errors": errors}
            except SqlError:
                pass   # a value the engine refuses: found row by row below, only on this path
        if good:
            good, refused = self._tried(table, good)
            errors += refused
        if errors and not skip:
            errors += [{"index": at, "errors": [{"reason": "stopped", "message": ""}]} for at, _ in good]
            good = []
        if good:
            _LOAD(self, ctx, table, [row for _, row in good])
        return {"rows": len(good), "errors": sorted(errors, key=lambda e: e["index"])}

    def _tried(self, table, rows):
        """([rows the engine takes], [errors by index]). Why each row alone and then undone: BigQuery names the rows it
        refuses, and the engine names none in a statement of many."""
        good, errors, db = [], [], self._sql._db
        for at, row in rows:
            db.execute("SAVEPOINT katta_try")
            try:
                self._run(f'INSERT INTO {table} ({", ".join(row)}) VALUES ({", ".join(["%s"] * len(row))})',
                          list(row.values()))
                good.append((at, row))
            except SqlError as err:
                errors.append({"index": at, "errors": [{"reason": "invalid", "message": str(err)}]})
            finally:
                db.execute("ROLLBACK TO katta_try")
                db.execute("RELEASE katta_try")
        return good, errors

    def _do_query_start(self, ctx, query, params):
        call_us = ctx.latency_us
        run = {"query": query, "error": None, "columns": [], "rows": [], "bytes": 0, "cancelled": False,
               "submitted": self._clock.now_ms}
        try:
            reply = self._do_query(ctx, query, params)
            run.update(columns=reply["columns"], rows=reply["rows"], bytes=reply["total_bytes_processed"])
        except Exception as err:  # noqa: BLE001  (a bad statement is a FAILED query, not a failed start)
            run["error"] = getattr(err, "response", {}).get("Error", {}).get("Message") or str(err)
        # Why taken off the call: starting returns at once; the scan is what the caller waits for by asking again
        run["ready"] = self._clock.now_ms + -(-(ctx.latency_us - call_us) // 1000)
        ctx.latency_us = call_us
        self._asked += 1
        query_id = f"00000000-0000-4000-8000-{self._asked:012d}"
        self._runs[query_id] = run
        return {"id": query_id, "total_bytes_processed": run["bytes"]}

    def _do_query_status(self, ctx, query_id):
        run = self._runs.get(query_id)
        if run is None:
            return None
        state = "CANCELLED" if run["cancelled"] else "RUNNING" if self._clock.now_ms < run["ready"] else \
            "FAILED" if run["error"] else "SUCCEEDED"
        done = {} if state == "RUNNING" else {"completed": self._date(max(run["ready"], run["submitted"]))}
        return {"state": state, "query": run["query"], "error": run["error"], "bytes": run["bytes"],
                "rows": len(run["rows"]), "submitted": self._date(run["submitted"]),
                "ms": max(0, run["ready"] - run["submitted"]), **done}

    def _do_query_results(self, ctx, query_id):
        status = self._do_query_status(ctx, query_id)
        if status is None or status["state"] != "SUCCEEDED":
            return {"state": status and status["state"]}
        run = self._runs[query_id]
        return {"state": "SUCCEEDED", "columns": list(run["columns"]), "rows": [dict(r) for r in run["rows"]]}

    def _do_query_stop(self, ctx, query_id):
        run = self._runs.get(query_id)
        if run is None:
            return None
        if self._clock.now_ms < run["ready"]:
            run["cancelled"] = True
        return {}
