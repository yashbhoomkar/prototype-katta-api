"""`from katta.gcp import bigquery`: google-cloud-bigquery 3.47 over the data warehouse parts. A dataset that is a part's
name picks that part; with one warehouse on the canvas every name means it, and a table is a table of the part's file.

A query is the SELECT `warehouse("name").query` runs and a load is its `load_rows`, so state, cost and time are the same
through both. The job is finished when `query` returns. The SQL is the warehouse part's (PostgreSQL-like): table names
in backticks or after FROM and JOIN lose their project and dataset, `@name` and `?` parameters and `IN UNNEST(@list)`
work, and anything else of BigQuery's own dialect is refused by the engine. Signatures follow the installed SDK.
"""

import inspect
import itertools
import json
import re

from ...errors import ClientError, Error as SqlError, OperationalError as SqlDown, UndefinedTable
from ...parts import warehouse_native  # noqa: F401  (adds streaming inserts to the part)
from .. import common as shared
from . import common, errors, managed

_WHERE = "tables are CREATE TABLE statements in the warehouse's file (.sql)"
# Why a cap: every job keeps its result rows, and a long run makes one a request; get_job is for the recent ones
_JOBS_KEPT = 100
# Why: Google refuses a streaming insert over 10 MB or over 50,000 rows as invalid
_STREAM_MAX_BYTES, _STREAM_MAX_ROWS = 10 * 1000 * 1000, 50_000
# Why: a repeated insertId is dropped only for about a minute, so a later retry is stored twice
_DEDUP_MS = 60_000
# Why: a table takes 1,500 load jobs a day, refilled through the day, so a load job per request runs out. The burst is
# our estimate (Google gives none): one hour's share, so hourly and every-minute batch jobs pass
_LOADS_A_DAY, _LOAD_BURST = 1500, 60
_TEXT = re.compile(r"('(?:[^'\\]|\\.)*'|\"(?:[^\"\\]|\\.)*\")")
_TICKED = re.compile(r"`([^`]*)`")
_FROM = re.compile(r"\b(from|join)\s+((?:[\w-]+\.){1,2})(\w+)", re.I)
_PARAM = re.compile(r"\bin\s+unnest\s*\(\s*(?:@(\w+)|(\?))\s*\)|@(\w+)|(\?)", re.I)


class ScalarQueryParameter:
    """bigquery.ScalarQueryParameter: a name (None for `?`), a type and a value."""

    def __init__(self, name, type_, value):
        self.name, self.type_, self.value = name, type_, value


class ArrayQueryParameter:
    """bigquery.ArrayQueryParameter: for `IN UNNEST(@name)`."""

    def __init__(self, name, array_type, values):
        self.name, self.array_type, self.values = name, array_type, list(values)


def _query_settings(dry_run, destination, write_disposition):
    """Refuse what a query job here cannot do. Why one function: the config is checked when made and again when used,
    since code sets these as attributes after the constructor."""
    if dry_run or destination is not None:
        raise errors.BadRequest("dry_run and destination tables are not simulated")
    if write_disposition not in (None, "WRITE_APPEND"):
        raise errors.BadRequest("write_disposition needs a destination table, which is not simulated")


def _load_settings(write_disposition):
    """As _query_settings, for a load."""
    if write_disposition not in (None, "WRITE_APPEND"):
        raise errors.BadRequest("only WRITE_APPEND is simulated: a load adds rows")


class QueryJobConfig:
    """bigquery.QueryJobConfig: the parameters are used; settings that change no rows are accepted."""

    def __init__(self, query_parameters=None, default_dataset=None, dry_run=False, use_query_cache=None,
                 use_legacy_sql=False, maximum_bytes_billed=None, labels=None, priority=None, destination=None,
                 write_disposition=None):
        _query_settings(dry_run, destination, write_disposition)
        self.destination, self.dry_run = destination, dry_run
        self.query_parameters = list(query_parameters or [])
        self.default_dataset, self.use_query_cache, self.use_legacy_sql = default_dataset, use_query_cache, use_legacy_sql
        self.maximum_bytes_billed, self.labels, self.priority = maximum_bytes_billed, labels, priority
        self.write_disposition = write_disposition


class LoadJobConfig:
    """bigquery.LoadJobConfig: rows are appended; a schema is the part's file."""

    def __init__(self, schema=None, write_disposition=None, source_format=None, autodetect=None,
                 ignore_unknown_values=False):
        _load_settings(write_disposition)
        self.schema, self.write_disposition, self.source_format = schema, write_disposition, source_format
        self.autodetect, self.ignore_unknown_values = autodetect, ignore_unknown_values


class SchemaField:
    """bigquery.SchemaField."""

    def __init__(self, name, field_type, mode="NULLABLE", description=None, fields=()):
        self.name, self.field_type, self.mode = name, field_type, mode
        self.description, self.fields = description, tuple(fields)


class DatasetReference:
    """bigquery.DatasetReference."""

    def __init__(self, project, dataset_id):
        self.project, self.dataset_id = project, dataset_id

    def table(self, table_id):
        return TableReference(self, table_id)


class TableReference:
    """bigquery.TableReference: a dataset and a table id."""

    def __init__(self, dataset_ref, table_id):
        self.project, self.dataset_id, self.table_id = dataset_ref.project, dataset_ref.dataset_id, table_id

    def __str__(self):
        return f"{self.project}.{self.dataset_id}.{self.table_id}"


class Table(TableReference):
    """bigquery.Table: made from "project.dataset.table" or a reference."""

    def __init__(self, table_ref, schema=None):
        if isinstance(table_ref, str):
            pieces = table_ref.split(".")
            if len(pieces) != 3:
                raise ValueError("table_id must be a fully-qualified ID in standard SQL format, "
                                 f"e.g., \"project.dataset.table_id\", got {table_ref}")
            table_ref = TableReference(DatasetReference(*pieces[:2]), pieces[2])
        super().__init__(table_ref, table_ref.table_id)
        self.schema = list(schema or [])


class WriteDisposition:
    """bigquery.WriteDisposition."""

    WRITE_APPEND, WRITE_TRUNCATE, WRITE_EMPTY = "WRITE_APPEND", "WRITE_TRUNCATE", "WRITE_EMPTY"


class Row:
    """bigquery.Row: a value by position, key or attribute."""

    def __init__(self, values, field_to_index):
        self._xxx_values, self._xxx_field_to_index = tuple(values), dict(field_to_index)

    def __getattr__(self, name):
        if name.startswith("_") or name not in self._xxx_field_to_index:
            raise AttributeError(f"no row field {name!r}")
        return self._xxx_values[self._xxx_field_to_index[name]]

    def __getitem__(self, key):
        if isinstance(key, str):
            if key not in self._xxx_field_to_index:
                raise KeyError(f"no row field {key!r}")
            key = self._xxx_field_to_index[key]
        return self._xxx_values[key]

    def __iter__(self):
        return iter(self._xxx_values)

    def __len__(self):
        return len(self._xxx_values)

    def __eq__(self, other):
        return isinstance(other, Row) and self._xxx_values == other._xxx_values

    def get(self, key, default=None):
        return self[key] if key in self._xxx_field_to_index else default

    def keys(self):
        return self._xxx_field_to_index.keys()

    def values(self):
        return [self._xxx_values[i] for i in self._xxx_field_to_index.values()]

    def items(self):
        return [(k, self._xxx_values[i]) for k, i in self._xxx_field_to_index.items()]

    def __repr__(self):
        return f"Row({self._xxx_values!r}, {self._xxx_field_to_index!r})"


class RowIterator:
    """The rows of a result, with `total_rows` and `schema`. Why all in hand: the part answered with every row."""

    def __init__(self, columns, rows, size=None):
        index = {name: i for i, name in enumerate(columns)}
        self._rows = [Row([r[c] for c in columns], index) for r in rows]
        self.total_rows, self.schema = len(self._rows), [SchemaField(c, "STRING") for c in columns]
        self._size = size

    def __iter__(self):
        return iter(self._rows)

    @property
    def pages(self):
        size = self._size or len(self._rows) or 1
        for at in range(0, len(self._rows), size):
            yield iter(self._rows[at:at + size])

    def to_dataframe(self, *args, **kwargs):
        raise errors.BadRequest("pandas is not available here: loop over the rows")


class _Job:
    """A finished job: its result, or the error `result()` raises."""

    state = "DONE"

    def __init__(self, job_id, result=None, error=None, **facts):
        self.job_id, self._result, self._error = job_id, result, error
        self.errors = None if error is None else [{"reason": "invalidQuery", "message": error.message}]
        self.error_result = None if error is None else self.errors[0]
        self.__dict__.update(facts)

    def result(self, *args, **kwargs):
        if self._error is not None:
            raise self._error
        return self._result

    def done(self, *args, **kwargs):
        return True

    def __iter__(self):
        return iter(self.result())


class QueryJob(_Job):
    """What `query` returns."""


class LoadJob(_Job):
    """What `load_table_from_json` returns."""


MESSAGES = (ScalarQueryParameter, ArrayQueryParameter, QueryJobConfig, LoadJobConfig, SchemaField, DatasetReference,
            TableReference, Table, WriteDisposition, Row, QueryJob, LoadJob)


def statement(sql, parameters):
    """(SQL for the part, params or None, dataset or None) of a BigQuery statement."""
    named = {p.name: p for p in parameters if p.name is not None}
    positional = iter([p for p in parameters if p.name is None])
    datasets, values = [], []

    def table(found):
        pieces = found[1].split(".")
        if len(pieces) > 1:
            datasets.append(pieces[-2])
        return pieces[-1]

    def after(found):
        datasets.append(found[2].split(".")[-2])
        return f"{found[1]} {found[3]}"

    def parameter(found):
        name = found[1] or found[3]
        given = named.get(name) if name else next(positional, None)
        if given is None:
            raise errors.BadRequest(f"Query parameter {'@' + name if name else '?'} not found")
        if found[0].lower().startswith("in"):
            if not isinstance(given, ArrayQueryParameter):
                raise errors.BadRequest("UNNEST needs an ArrayQueryParameter")
            values.extend(given.values)
            # Why a query of no rows for an empty array: `IN (NULL)` is unknown, so `NOT IN` would drop every row
            return f"IN ({', '.join(['%s'] * len(given.values)) or 'SELECT 1 WHERE 1 = 0'})"
        if isinstance(given, ArrayQueryParameter):
            raise errors.BadRequest("an array parameter is read with IN UNNEST(...)")
        values.append(given.value)
        return "%s"

    pieces = _TEXT.split(str(sql).strip().rstrip(";"))
    for i in range(0, len(pieces), 2):
        piece = _FROM.sub(after, _TICKED.sub(table, pieces[i]))
        pieces[i] = piece.replace("%", "%%") if parameters else piece
        if parameters:
            pieces[i] = _PARAM.sub(parameter, pieces[i])
    if parameters:
        for i in range(1, len(pieces), 2):
            pieces[i] = pieces[i].replace("%", "%%")
    elif any(_PARAM.search(p) for p in pieces[0::2]):
        raise errors.BadRequest("the query has parameters: give them in job_config=QueryJobConfig(query_parameters=[...])")
    return "".join(pieces), values if parameters else None, datasets[0] if datasets else None


def build(world):
    """{"bigquery": module} for this world."""
    find, parts, call = managed.road(world, "data-warehouse", "warehouse", "warehouse")
    jobs, numbers = {}, itertools.count(1)
    sent = {}       # (part, table, insertId) -> sim ms; in time order, as the clock only moves forward
    loads = {}      # (part, table) -> (load jobs it may start now, sim ms of that count)

    def part_for(dataset):
        part = find(dataset) if dataset else None
        if part is None:
            if len(parts()) != 1:
                raise errors.NotFound(f"Not found: Dataset {common.PROJECT}:{dataset} (a dataset is named after its "
                                      "warehouse part)")
            part = parts()[0]
        return part

    # Why one road: the engine's errors are SQL's; BigQuery answers them with its HTTP classes
    def ask(part, op, args, table=None):
        try:
            return call(part, op, args)
        except UndefinedTable as err:
            raise errors.NotFound(f"Not found: Table {table or err} was not found") from None
        except SqlDown as err:
            raise errors.ServiceUnavailable(str(err)) from None
        except (SqlError, ClientError) as err:
            raise errors.BadRequest(str(err)) from None
        except errors.InvalidArgument as err:
            if "no table" in err.message:
                raise errors.NotFound(f"Not found: Table {table}: {err.message}") from None
            raise errors.BadRequest(err.message) from None

    def target(table):
        """(part, table name) of a table reference or its "project.dataset.table" text."""
        if isinstance(table, TableReference):
            return part_for(table.dataset_id), table.table_id
        pieces = str(table).replace(":", ".").split(".")
        if len(pieces) < 2:
            raise ValueError(f"table_id must be a fully-qualified ID in standard SQL format, got {table}")
        return part_for(pieces[-2]), pieces[-1]

    def keep(job):
        jobs.pop(job.job_id, None)
        jobs[job.job_id] = job
        if len(jobs) > _JOBS_KEPT:
            del jobs[next(iter(jobs))]
        return job

    def new_id(job_id, prefix):
        return job_id or f"{prefix or 'job_'}{next(numbers)}"

    def run(query, job_config, page_size=None):
        if job_config is not None:
            _query_settings(job_config.dry_run, job_config.destination, job_config.write_disposition)
        sql, params, dataset = statement(query, job_config.query_parameters if job_config else [])
        if dataset is None and job_config is not None and job_config.default_dataset is not None:
            dataset = str(getattr(job_config.default_dataset, "dataset_id", job_config.default_dataset)).split(".")[-1]
        reply = ask(part_for(dataset), "query", (sql, params))
        return RowIterator(reply["columns"], reply["rows"], page_size), reply["total_bytes_processed"]

    def load(destination, rows, config):
        if config is not None:
            _load_settings(config.write_disposition)
        part, table = target(destination)
        # Why before the job runs: failed load jobs count against the table too
        now = world.clock.now_ms
        left, at = loads.get((part, table), (_LOAD_BURST, now))
        left = min(_LOAD_BURST, left + (now - at) * _LOADS_A_DAY / 86_400_000)
        if left < 1:
            raise errors.Forbidden("Exceeded rate limits: too many table update operations for this table (load jobs: "
                                   "1,500 a table a day). Stream rows with insert_rows_json, or load them in batches")
        loads[(part, table)] = (left - 1, now)
        rows = [dict(r) for r in rows]
        if config is not None and config.ignore_unknown_values:
            ask(part, "load_rows", (table, rows, (False, True)), table)
        else:
            ask(part, "load_rows", (table, rows), table)
        return len(rows)

    def stream(table, rows, skip, ignore, ids=None):
        part, name = target(table)
        if len(rows) > _STREAM_MAX_ROWS:
            raise errors.BadRequest(f"too many rows present in the request, limit: {_STREAM_MAX_ROWS}")
        # Why once a request: the limit is on the whole body
        if len(json.dumps(rows, default=str)) > _STREAM_MAX_BYTES:
            raise errors.BadRequest("Request payload size exceeds the limit: 10485760 bytes")
        ids = list(ids) if isinstance(ids, (list, tuple)) else []
        now = world.clock.now_ms
        # Why from the front only: the oldest ids are first, so expired ones cost nothing to find
        while sent and next(iter(sent.values())) <= now - _DEDUP_MS:
            del sent[next(iter(sent))]
        kept, keys = [], []        # the rows to send with their index in the request, and their ids
        fresh = set()
        for index, row in enumerate(rows):
            key = (part, name, ids[index]) if index < len(ids) and ids[index] is not None else None
            if key is not None and (key in sent or key in fresh):
                continue
            fresh.add(key)
            kept.append((index, row))
            keys.append(key)
        refused = ask(part, "load_rows", (name, [row for _, row in kept], (bool(skip), bool(ignore))), name)["errors"]
        failed = {e["index"] for e in refused}
        for at, key in enumerate(keys):
            if key is not None and at not in failed:
                sent[key] = now
        return [{**e, "index": kept[e["index"]][0]} for e in refused]

    class Client(managed.Client):
        """bigquery.Client."""

        __slots__ = ("project", "location")

        def __init__(self, project=None, credentials=None, _http=None, location=None, default_query_job_config=None,
                     default_load_job_config=None, client_info=None, client_options=None):
            self.project, self.location = project or common.PROJECT, location

        def close(self):
            """Nothing is connected."""

        def query(self, query, job_config=None, job_id=None, job_id_prefix=None, location=None, project=None, retry=None,
                  timeout=None, job_retry=None, api_method=None, timestamp_precision=None):
            made = new_id(job_id, job_id_prefix)
            try:
                rows, scanned = run(query, job_config)
            except errors.BadRequest as err:
                return keep(QueryJob(made, error=err, query=query, total_bytes_processed=None))
            return keep(QueryJob(made, rows, query=query, total_bytes_processed=scanned))

        def query_and_wait(self, query, *, job_config=None, location=None, project=None, api_timeout=None,
                           wait_timeout=None, retry=None, job_retry=None, page_size=None, max_results=None,
                           query_results_format=None, compression_codec=None, timestamp_precision=None):
            rows = run(query, job_config, page_size)[0]
            if max_results is not None:
                rows._rows = rows._rows[:max_results]
            return rows

        def insert_rows_json(self, table, json_rows, row_ids=None, skip_invalid_rows=None, ignore_unknown_values=None,
                             template_suffix=None, retry=None, timeout=None):
            if not isinstance(json_rows, (list, tuple)) or not all(isinstance(r, dict) for r in json_rows):
                raise TypeError("json_rows argument should be a sequence of dicts")
            return stream(table, [dict(r) for r in json_rows], skip_invalid_rows, ignore_unknown_values, row_ids)

        def insert_rows(self, table, rows, selected_fields=None, **kwargs):
            schema = selected_fields or getattr(table, "schema", None)
            rows = list(rows)
            if not all(isinstance(r, dict) for r in rows):
                if not schema:
                    raise ValueError("Could not determine schema for table. Call client.get_table() or pass in a list of "
                                     "schema fields to the selected_fields argument.")
                rows = [r if isinstance(r, dict) else {f.name: v for f, v in zip(schema, r)} for r in rows]
            return stream(table, [dict(r) for r in rows], kwargs.get("skip_invalid_rows"),
                          kwargs.get("ignore_unknown_values"), kwargs.get("row_ids"))

        def load_table_from_json(self, json_rows, destination, num_retries=6, job_id=None, job_id_prefix=None,
                                 location=None, project=None, job_config=None, timeout=None):
            made = new_id(job_id, job_id_prefix)
            try:
                count = load(destination, json_rows, job_config)
            except errors.BadRequest as err:
                return keep(LoadJob(made, error=err, output_rows=None))
            job = keep(LoadJob(made, output_rows=count))
            job._result = job
            return job

        def list_rows(self, table, selected_fields=None, max_results=None, page_token=None, start_index=None,
                      page_size=None, retry=None, timeout=None, *, timestamp_precision=None):
            part, name = target(table)
            columns = ", ".join(f.name for f in selected_fields) if selected_fields else "*"
            if not re.fullmatch(r"\w+", name) or (selected_fields and not re.fullmatch(r"[\w, ]+", columns)):
                raise errors.BadRequest("invalid table or field name")
            reply = ask(part, "query", (f"SELECT {columns} FROM {name}", None), name)
            start = int(page_token or start_index or 0)
            rows = reply["rows"][start:None if max_results is None else start + max_results]
            return RowIterator(reply["columns"], rows, page_size)

        def dataset(self, dataset_id, project=None):
            return DatasetReference(project or self.project, dataset_id)

        def get_job(self, job_id, project=None, location=None, retry=None, timeout=None):
            if job_id not in jobs:
                raise errors.NotFound(f"Not found: Job {self.project}:{job_id}")
            return jobs[job_id]

        def list_jobs(self, project=None, parent_job=None, max_results=None, page_token=None, all_users=None,
                      retry=None, timeout=None, state_filter=None, min_creation_time=None, max_creation_time=None,
                      page_size=None):
            return list(jobs.values())[::-1][:max_results]

        # Why nothing to stop: every job here is finished when it is made
        def cancel_job(self, job_id, project=None, location=None, retry=None, timeout=None):
            return self.get_job(job_id)

        def get_service_account_email(self, project=None, retry=None, timeout=None):
            return common.Credentials.service_account_email

    def refused(what, fields):
        names = fields.split()

        def method(self, *args, **kwargs):
            raise errors.BadRequest(f"{what} is not simulated: {_WHERE}")

        kind = inspect.Parameter.POSITIONAL_OR_KEYWORD
        method.__signature__ = inspect.Signature([inspect.Parameter(n, kind, default=None) for n in ["self", *names]])
        return method

    for name, what, fields in (
            ("copy_table", "copying a table", "sources destination job_id job_id_prefix location project job_config"),
            ("create_job", "creating a job from its API form", "job_config"),
            ("delete_job_metadata", "deleting a job", "job_id project location not_found_ok"),
            ("extract_table", "exporting a table to Cloud Storage",
             "source destination_uris job_id job_id_prefix location project job_config source_type"),
            ("get_dataset", "reading a dataset's settings", "dataset_ref dataset_view"),
            ("list_datasets", "listing datasets", "project include_all filter max_results page_token page_size"),
            ("get_routine", "a routine", "routine_ref"),
            ("list_routines", "listing routines", "dataset max_results page_token page_size"),
            ("job_from_resource", "a job from its API form", "resource"),
            ("list_partitions", "partitioning", "table"),
            ("load_table_from_dataframe", "loading a pandas frame",
             "dataframe destination num_retries job_id job_id_prefix location project job_config parquet_compression"),
            ("insert_rows_from_dataframe", "loading a pandas frame", "table dataframe selected_fields chunk_size"),
            ("load_table_from_file", "loading a file",
             "file_obj destination rewind size num_retries job_id job_id_prefix location project job_config"),
            ("load_table_from_uri", "loading from Cloud Storage",
             "source_uris destination job_id job_id_prefix location project job_config"),
            ("schema_from_json", "reading a schema file", "file_or_path"),
            ("schema_to_json", "writing a schema file", "schema_list destination")):
        setattr(Client, name, refused(what, fields))
    shared.management(Client, "create_dataset create_routine create_table delete_dataset delete_model delete_routine "
                      "delete_table get_iam_policy get_model get_table list_models list_projects list_tables "
                      "set_iam_policy test_iam_permissions update_dataset update_model update_routine update_table",
                      _WHERE)
    names = {cls.__name__: cls for cls in (Client, *MESSAGES)}
    return {"bigquery": common.namespace("bigquery", names)}
