"""azure-monitor-ingestion and -query over the monitoring parts: upload rows to a custom table and query them with a
small part of KQL (kql.py). The stream `Custom-Orders_CL` fills the table `Orders_CL`.

One upload is one request, as `monitoring("name").log` is. Signatures follow azure-monitor-ingestion 1.1.0 and
azure-monitor-query 2.0.0.
"""

import datetime as _dt
import enum

from ...clients.managed import plain
from ...parts import monitoring_azure  # noqa: F401  (adds custom tables to the part)
from . import kql, managed
from .common import options
from .errors import HttpResponseError


class LogsQueryStatus(str, enum.Enum):
    """azure.monitor.query.LogsQueryStatus."""

    SUCCESS = "Success"
    PARTIAL = "PartialError"
    FAILURE = "Failure"


class LogsTableRow:
    """A row read by position or by column name."""

    def __init__(self, columns, values):
        self._columns, self._row = columns, values

    def __getitem__(self, column):
        return self._row[column] if isinstance(column, int) else self._row[self._columns.index(column)]

    def __iter__(self):
        return iter(self._row)

    def __len__(self):
        return len(self._row)

    def __repr__(self):
        return repr(self._row)


class LogsTable:
    """One result table: name, columns, columns_types, rows."""

    def __init__(self, name="", columns=(), columns_types=(), rows=()):
        self.name, self.columns, self.columns_types = name, list(columns), list(columns_types)
        self.rows = [LogsTableRow(self.columns, list(values)) for values in rows]


class LogsQueryResult:
    """A successful query: its tables."""

    def __init__(self, tables=()):
        self.tables, self.status = list(tables), LogsQueryStatus.SUCCESS
        self.statistics = self.visualization = None

    def __iter__(self):
        return iter(self.tables)


class LogsQueryError:
    """A failed entry of a batch."""

    def __init__(self, code, message):
        self.code, self.message, self.status = code, message, LogsQueryStatus.FAILURE

    def __str__(self):
        return f"{self.code}: {self.message}"


class LogsBatchQuery:
    """One query of query_batch."""

    def __init__(self, workspace_id, query, *, timespan, **kwargs):
        self.workspace_id, self.query, self.timespan = workspace_id, query, timespan


def _span(timespan):
    """(from, to) in epoch ms of a timespan; None is open. Why naive means UTC: the SDK sends it so."""
    def ms(moment):
        moment = moment if moment.tzinfo else moment.replace(tzinfo=_dt.timezone.utc)
        return int(moment.timestamp() * 1000)

    if timespan is None:
        return None, None, None
    if isinstance(timespan, _dt.timedelta):
        return None, None, int(timespan.total_seconds() * 1000)
    start, end = timespan
    if isinstance(end, _dt.timedelta):
        return ms(start), ms(start + end), None
    return ms(start), ms(end), None


def build(world):
    """{name: object} of the two log clients for this world."""
    find, parts, call = managed.road(world, "monitoring", "monitoring", "monitoring", managed.named_or_only)
    datetime_cls = world.sandbox.facade_attr("datetime", "datetime")
    clock = world.clock

    def date(epoch_ms):
        return datetime_cls.fromtimestamp(epoch_ms / 1000, _dt.timezone.utc)

    def epoch(value):
        """A `TimeGenerated` value in epoch milliseconds, or None when it is not a time. A time with no zone is UTC."""
        if not isinstance(value, str):
            return None
        try:
            when = datetime_cls.fromisoformat(value)
        except ValueError:
            return None
        return int((when if when.tzinfo else when.replace(tzinfo=_dt.timezone.utc)).timestamp() * 1000)

    def rule_part(address):
        return managed.pick(find, "monitoring", address)

    def answer(held, table, stages, timespan):
        """The result of one query over what the part gave for its table."""
        if held is None:
            raise managed.error(400, "BadArgumentError", f"SemanticError: '{table}' table not found: nothing was "
                                "uploaded to it (LogsIngestionClient, stream Custom-" + table + ")")
        start, end, last = _span(timespan)
        if last is not None:
            start = clock.epoch_ms - last
        columns, rows = ["TimeGenerated"], []
        for uploaded, row in held:
            # Why the row's own time first: a row says when it happened; the upload time only fills a row without one
            own = epoch(row.get("TimeGenerated"))
            at = uploaded if own is None else own
            if (start is None or at >= start) and (end is None or at <= end):
                made = {**row, "TimeGenerated": date(at)}
                columns += [c for c in made if c not in columns]
                rows.append(made)
        columns, rows = kql.run(stages, columns, rows, date(clock.epoch_ms))
        values = [[r.get(c) for c in columns] for r in rows]
        types = [kql.type_name(r[i] for r in values) for i in range(len(columns))]
        return LogsQueryResult([LogsTable("PrimaryResult", columns, types, values)])

    class _Client:
        __slots__ = ()

        def close(self):
            """Nothing is connected."""

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    class LogsIngestionClient(_Client):
        """azure.monitor.ingestion.LogsIngestionClient."""

        __slots__ = ("_address",)

        def __init__(self, endpoint, credential=None, **kwargs):
            self._address = str(endpoint)

        @options("content_encoding")
        def upload(self, rule_id, stream_name, logs, *, on_error=None, **kwargs):
            if not isinstance(logs, list) or not all(isinstance(r, dict) for r in logs):
                raise ValueError("logs must be a list of dictionaries")
            if not rule_id or not str(stream_name).startswith("Custom-"):
                raise managed.error(400, "InvalidStream", "give the rule id and a stream named Custom-<table>")
            if logs:
                call(rule_part(self._address), "log_rows", (stream_name[len("Custom-"):],
                                                            plain(logs, "Upload", "logs")))

    class LogsQueryClient(_Client):
        """azure.monitor.query.LogsQueryClient."""

        __slots__ = ()

        def __init__(self, credential, **kwargs):
            pass

        def _one(self, workspace, query, timespan):
            table, stages = kql.split(query)
            held = call(rule_part(workspace), "get_rows", ((table,),))[0]
            return answer(held, table, stages, timespan)

        @options("headers")
        def query_workspace(self, workspace_id, query, *, timespan, server_timeout=None, include_statistics=False,
                            include_visualization=False, additional_workspaces=None, **kwargs):
            if additional_workspaces:
                raise HttpResponseError("one query over several workspaces is not simulated")
            return self._one(workspace_id, query, timespan)

        @options()
        def query_resource(self, resource_id, query, *, timespan, server_timeout=None, include_statistics=False,
                           include_visualization=False, additional_workspaces=None, **kwargs):
            return self._one(str(resource_id).rstrip("/").rsplit("/", 1)[-1], query, timespan)

        @options()
        def query_batch(self, queries, **kwargs):
            asked, grouped, out = [], {}, [None] * len(queries)
            for i, entry in enumerate(queries):
                got = entry if isinstance(entry, dict) else vars(entry)
                table, stages = kql.split(got["query"])
                part = rule_part(got.get("workspace_id") or got.get("workspace"))
                asked.append((table, stages, got.get("timespan")))
                grouped.setdefault(part, []).append(i)
            # Why one call per part: a batch is one request
            for part, indexes in grouped.items():
                held = call(part, "get_rows", (tuple(asked[i][0] for i in indexes),))
                for i, rows in zip(indexes, held):
                    try:
                        out[i] = answer(rows, *asked[i])
                    except HttpResponseError as err:
                        out[i] = LogsQueryError(err.error_code, err.message)
            return out

    return {cls.__name__: cls for cls in (LogsIngestionClient, LogsQueryClient)}


PLAIN = (LogsQueryStatus, LogsTableRow, LogsTable, LogsQueryResult, LogsQueryError, LogsBatchQuery)
