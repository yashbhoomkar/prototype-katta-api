"""boto3's `timestream-write` client over the time-series database parts, and `timestream-query`, which is refused.
`TableName` is a bucket of a part's file.

A record is the point `timeseries("name")` writes (parts/timeseries.py): MeasureName is the measurement, the dimensions
are its tags and the value is the field `value` (a MULTI record's measures are fields). Behaviour follows the Amazon
Timestream API Reference (docs.aws.amazon.com/timestream/latest/developerguide/), read 2026-12-24.
"""

from ...errors import ApiException
from . import managed
from .errors import EndpointConnectionError, ReadTimeoutError

_DECLARED = "databases and tables are the time-series part and the buckets of its file (.yaml)"
_QUERY = ("Timestream's SQL is not simulated: read with timeseries(\"name\").query(bucket, measurement, start) of "
          "katta")
_PER_SECOND = {"SECONDS": 1, "MILLISECONDS": 1000, "MICROSECONDS": 1_000_000, "NANOSECONDS": 1_000_000_000}
_VALUES = {"DOUBLE": float, "BIGINT": int, "VARCHAR": str, "BOOLEAN": lambda text: text.lower() == "true",
           "TIMESTAMP": int}
# Why: the service's limit on the records of one write (WriteRecords)
_RECORDS_MAX = 100


def service(world):
    """The Timestream write service of one world."""

    def holders(parts, name):
        return [(n, name) for n, part in parts if name in part.buckets]

    find, _, call = managed.road(world, "time-series-database", "table", "timeseries", holders,
                                 code="ConflictException")

    def bad(message):
        return managed.error("ValidationException", message, "WriteRecords")

    def point(record):
        name, kind = record.get("MeasureName"), record.get("MeasureValueType", "DOUBLE")
        try:
            if kind == "MULTI":
                fields = {m["Name"]: _VALUES[m["Type"]](m["Value"]) for m in record["MeasureValues"]}
            else:
                fields = {"value": _VALUES[kind](record["MeasureValue"])}
            at = record.get("Time")
            at = None if at is None else int(at) * 1000 // _PER_SECOND[record.get("TimeUnit", "MILLISECONDS")]
        except (KeyError, ValueError):
            raise bad("a record needs MeasureName, a value of its MeasureValueType and a numeric Time") from None
        return name, {d["Name"]: d["Value"] for d in record.get("Dimensions") or ()}, fields, at

    def write_records(client, params):
        records, common = params["Records"], params.get("CommonAttributes") or {}
        if not 1 <= len(records) <= _RECORDS_MAX:
            raise bad(f"a write takes 1 to {_RECORDS_MAX} records")
        points = [point({**common, **r, "Dimensions": [*common.get("Dimensions", ()), *r.get("Dimensions", ())]})
                  for r in records]
        table = params["TableName"]
        found = find(table)
        if found is None:
            raise managed.error("ResourceNotFoundException", f"The table {table} does not exist.", "WriteRecords", 404)
        try:
            call(found[0], "write", (table, points))
        except ApiException as err:
            url = f"https://ingest.timestream.{found[0]}.amazonaws.com"
            if err.status in (503, 504):
                raise (ReadTimeoutError(url) if err.status == 504 else EndpointConnectionError(url)) from None
            code = "RejectedRecordsException" if err.status == 422 else "ValidationException"
            raise managed.error(code, err.reason, "WriteRecords") from None
        total = len(points)
        return {"RecordsIngested": {"Total": total, "MemoryStore": total, "MagneticStore": 0}}

    # Why: copied code asks for the account's endpoint first; here it is the client's own
    def describe_endpoints(client, params):
        return {"Endpoints": [{"Address": "ingest.timestream.us-east-1.amazonaws.com", "CachePeriodInMinutes": 1440}]}

    return managed.service("timestream-write", {"write_records": write_records,
                                                "describe_endpoints": describe_endpoints},
                           "in the time-series part's file (.yaml)", why=_DECLARED)


def query(world):
    """The Timestream query service: refused, with where to read instead."""
    return managed.service("timestream-query", {}, "in the time-series part's file (.yaml)", why=_QUERY)
