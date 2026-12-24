"""azure-kusto-data over the time-series database parts: queries in a small part of KQL (kql.py). The database is a
bucket, the table a measurement; its columns are Timestamp, the tags and the fields. A query is one request of the
part, as `timeseries("name").query` is. Ingestion reads files, blobs, frames or streams, none of which a handler has
here, so it refuses: points are written with `timeseries("name").write`. Signatures follow azure-kusto-data and
azure-kusto-ingest 7.0.0.
"""

import datetime as _dt

from ..common import management
from . import kql, managed
from .common import options
from .errors import HttpResponseError

_NO_INGEST = ("ingestion is not simulated (it reads files, blobs, frames or streams): write points with "
              "timeseries(\"name\").write of katta")
_NO_MGMT = ("management commands are not simulated: databases are buckets declared in the time-series database's "
            "file (.yaml)")


class KustoServiceError(HttpResponseError):
    """azure.kusto.data.exceptions.KustoServiceError: the service refused the request."""


def _refused(err):
    """An Azure-shaped error as the Kusto library raises it."""
    out = KustoServiceError(err.message)
    out.status_code, out.error_code = err.status_code, err.error_code
    return out


class KustoResultColumn:
    """One column: its name, type and position."""

    def __init__(self, column_name, column_type, ordinal):
        self.column_name, self.column_type, self.ordinal = column_name, column_type, ordinal


class KustoResultRow:
    """A row read by position or by column name."""

    def __init__(self, columns, row):
        self._columns, self._row = columns, row

    def __getitem__(self, key):
        if isinstance(key, int):
            return self._row[key]
        for column in self._columns:
            if column.column_name == key:
                return self._row[column.ordinal]
        raise LookupError(key)

    def __iter__(self):
        return iter(self._row)

    def __len__(self):
        return len(self._row)

    @property
    def columns_count(self):
        return len(self._columns)

    def to_dict(self):
        return {c.column_name: self._row[c.ordinal] for c in self._columns}

    def to_list(self):
        return list(self._row)


class KustoResultTable:
    """The primary result: columns and rows."""

    def __init__(self, names, rows):
        values = [[r.get(n) for n in names] for r in rows]
        self.table_name = self.table_kind = "PrimaryResult"
        self.columns = [KustoResultColumn(n, kql.type_name(v[i] for v in values), i) for i, n in enumerate(names)]
        self.raw_rows = values

    @property
    def rows(self):
        return [KustoResultRow(self.columns, v) for v in self.raw_rows]

    @property
    def rows_count(self):
        return len(self.raw_rows)

    def __iter__(self):
        return iter(self.rows)

    def __len__(self):
        return len(self.raw_rows)

    def __bool__(self):
        return bool(self.columns)

    def __getitem__(self, i):
        return self.rows[i]

    def to_dict(self):
        return {"name": self.table_name, "kind": self.table_kind,
                "data": [KustoResultRow(self.columns, v).to_dict() for v in self.raw_rows]}


class KustoResponseDataSet:
    """What execute returns: `primary_results[0]` is the answer."""

    errors_count = 0

    def __init__(self, table):
        self.primary_results = [table]
        self.tables = [table]

    def __getitem__(self, key):
        return self.tables[key]

    def __len__(self):
        return len(self.tables)

    def __iter__(self):
        return iter(self.tables)

    def iter_primary_results(self):
        return iter(self.primary_results)

    def get_exceptions(self):
        return []


def build(world):
    """{name: object} of the Kusto clients for this world."""
    find, parts, call = managed.road(world, "time-series-database", "time-series database", "timeseries",
                                     managed.named_or_only)
    datetime_cls = world.sandbox.facade_attr("datetime", "datetime")
    clock = world.clock

    def date(epoch_ms):
        return datetime_cls.fromtimestamp(epoch_ms / 1000, _dt.timezone.utc)

    class KustoConnectionStringBuilder:
        """azure.kusto.data.KustoConnectionStringBuilder: the cluster's address; how to sign in is not checked."""

        __slots__ = ("data_source",)

        def __init__(self, connection_string):
            text = str(connection_string)
            self.data_source = text.split(";")[0].split("=", 1)[-1].strip().rstrip("/")

        def __str__(self):
            return f"Data Source={self.data_source}"

    # Why all the same: every way of signing in is accepted and none is checked
    def signed_in(cls, connection_string, *args, **kwargs):
        return cls(connection_string)

    for way in ("aad_user_password", "aad_user_token", "aad_application_key", "aad_application_certificate",
                "aad_application_certificate_sni", "aad_application_token", "aad_device", "az_cli",
                "aad_managed_service_identity", "token_provider", "async_token_provider", "interactive_login",
                "azure_token_credential", "no"):
        name = f"with_{way}" + ("_authentication" if way not in ("token_provider", "async_token_provider",
                                                                 "interactive_login", "azure_token_credential") else "")
        setattr(KustoConnectionStringBuilder, name, classmethod(signed_in))

    class _Client:
        __slots__ = ("_address",)

        def __init__(self, kcsb, *args, **kwargs):
            self._address = (kcsb if isinstance(kcsb, KustoConnectionStringBuilder)
                             else KustoConnectionStringBuilder(kcsb)).data_source

        def _refuse(self, method, where, args, kwargs):
            return HttpResponseError(f"{method} is a management operation and is not run from code: {where}")

        def close(self):
            """Nothing is connected."""

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    class KustoClient(_Client):
        """azure.kusto.data.KustoClient."""

        __slots__ = ()

        def _query(self, database, query):
            if str(query).lstrip().startswith("."):
                raise _refused(HttpResponseError(_NO_MGMT))
            try:
                table, stages = kql.split(query)
                part = managed.pick(find, "time-series database", self._address)
                # Why every point of the measurement: the filters run here, and the call costs the same as any query
                got, columns = call(part, "query", (database, table, 0, None, None, None, None, None, True))
                merged = {}
                for head, at, value in got:
                    tags = tuple((k, v) for k, v in head.items() if k not in ("_measurement", "_field"))
                    row = merged.setdefault((at, tags), {"Timestamp": date(at), **dict(tags)})
                    row[head["_field"]] = value
                rows = [merged[key] for key in sorted(merged)]
                names = ["Timestamp"]
                # Why the schema last: a table whose points have all expired still has its columns
                for row in [*rows, columns]:
                    names += [n for n in row if n not in names]
                names, rows = kql.run(stages, names, rows, date(clock.epoch_ms))
            except KustoServiceError:
                raise
            except HttpResponseError as err:
                # Why this shape: Kusto answers an unknown table with a semantic error of a bad request, not a 404
                if err.status_code == 404 and "table expression" in err.message:
                    err = managed.error(400, "General_BadRequest", "Request is invalid and cannot be executed. "
                                        f"Semantic error: SEM0100: {err.message}")
                raise _refused(err) from None
            return KustoResponseDataSet(KustoResultTable(names, rows))

        @options()
        def execute(self, database, query, properties=None, **kwargs):
            return self._query(database, query)

        @options()
        def execute_query(self, database, query, properties=None, **kwargs):
            return self._query(database, query)

        @options("timeout")
        def execute_streaming_query(self, database, query, properties=None, **kwargs):
            return self._query(database, query)

        @options()
        def execute_mgmt(self, database, query, properties=None, **kwargs):
            raise _refused(HttpResponseError(_NO_MGMT))

        @options()
        def execute_streaming_ingest(self, database, table, stream=None, blob_url=None, stream_format=None,
                                     properties=None, mapping_name=None, **kwargs):
            raise _refused(HttpResponseError(_NO_INGEST))

    class KustoStreamingIngestClient(_Client):
        """azure.kusto.ingest.KustoStreamingIngestClient: refused."""

        __slots__ = ()

        @options()
        def ingest_from_blob(self, blob_descriptor, ingestion_properties, client_request_id=None, **kwargs):
            raise _refused(HttpResponseError(_NO_INGEST))

        @options("data_format")
        def ingest_from_dataframe(self, df, ingestion_properties, **kwargs):
            raise _refused(HttpResponseError(_NO_INGEST))

        @options()
        def ingest_from_file(self, file_descriptor, ingestion_properties, **kwargs):
            raise _refused(HttpResponseError(_NO_INGEST))

        @options()
        def ingest_from_stream(self, stream_descriptor, ingestion_properties, **kwargs):
            raise _refused(HttpResponseError(_NO_INGEST))

    class QueuedIngestClient(KustoStreamingIngestClient):
        """azure.kusto.ingest.QueuedIngestClient: refused."""

        __slots__ = ()

        @options()
        def upload_blob(self, containers, descriptor, database, table, stream, proxy_dict=None, max_retries=None,
                        **kwargs):
            raise _refused(HttpResponseError(_NO_INGEST))

    management(KustoClient, "set_http_retries set_proxy validate_endpoint validate_endpoint_async", _NO_MGMT)
    management(KustoStreamingIngestClient, "set_proxy", _NO_MGMT)
    return {cls.__name__: cls for cls in (KustoConnectionStringBuilder, KustoClient, KustoStreamingIngestClient,
                                          QueuedIngestClient)}


PLAIN = (KustoServiceError, KustoResultColumn, KustoResultRow, KustoResultTable, KustoResponseDataSet)
