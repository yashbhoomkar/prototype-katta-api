"""boto3's `cloudwatch`, `logs` and `xray` clients over the monitoring parts. A namespace or log group that is a part's
name picks that part; with one monitoring part on the canvas every name means it.

One value in `put_metric_data` is the call `increment` of `monitoring("name")` makes (parts/monitoring.py); batches and
reading back are in parts/monitoring_native.py. A metric is its name and its dimensions; namespaces are accepted and
not kept apart, and an alarm of the part's file sees every dimension of its name. Behaviour follows the Amazon CloudWatch, CloudWatch Logs and AWS X-Ray API References
(docs.aws.amazon.com), read 2026-12-24.
"""

import json
import math

from .. import common as shared
from ...parts import monitoring_native  # noqa: F401  (adds what only boto3 calls to the part)
from . import managed

_STATS = {"Sum": sum, "Average": lambda v: sum(v) / len(v), "Minimum": min, "Maximum": max, "SampleCount": len}
_DECLARED = "alarms are declared in the monitoring part's file (.yaml); log groups are that part"
# Why: the service's limits (PutMetricData: 1000 values; PutLogEvents: 10,000 events)
_METRICS_MAX, _EVENTS_MAX = 1000, 10_000


def _road(world, noun):
    find, parts, call = managed.road(world, "monitoring", noun, "monitoring", managed.named_or_only)

    def at(name, op):
        found = find(name.rsplit("/", 1)[-1]) if name is not None else None
        if found is None and name is None and len(parts()) == 1:
            return parts()[0]
        if found is None:
            raise managed.error("ResourceNotFoundException", f"The specified {noun} does not exist: {name}", op)
        return found[0]

    return at, parts, call


def _page(params, rows, key, default, token_key="NextToken"):
    start, most = int(params.get(token_key) or 0), params.get("MaxResults") or default
    out = {key: rows[start:start + most]}
    if start + most < len(rows):
        out[token_key] = str(start + most)
    return out


def _dimensions(given):
    """Dimensions in one order. Why sorted: CloudWatch identifies a metric by the set, not the order."""
    return tuple(sorted((d["Name"], d["Value"]) for d in given or ()))


def _key(name, given):
    """The series a read names: the name alone, or the name with exactly those dimensions."""
    dimensions = _dimensions(given)
    return (name, dimensions) if dimensions else name


def service(world):
    """The CloudWatch metrics service of one world."""
    at, parts, call = _road(world, "namespace")

    def values_of(datum):
        name = datum["MetricName"]
        if "StatisticValues" in datum:
            raise managed.error("InvalidParameterValue", "StatisticValues are not simulated: send Value or Values",
                                "PutMetricData")
        if ("Value" in datum) == ("Values" in datum):
            raise managed.error("InvalidParameterCombination", "give one of Value or Values for each metric",
                                "PutMetricData")
        values = datum.get("Values", [datum.get("Value")])
        counts = datum.get("Counts", [1] * len(values))
        out = [v for v, n in zip(values, counts) for _ in range(int(n))]
        if not all(math.isfinite(v) for v in out):
            raise managed.error("InvalidParameterValue", "a value is a finite number", "PutMetricData")
        dimensions = _dimensions(datum.get("Dimensions"))
        return [(name, v, dimensions) if dimensions else (name, v) for v in out]

    def put_metric_data(client, params):
        data = params.get("MetricData")
        if not data or len(data) > _METRICS_MAX:
            raise managed.error("MissingParameter" if not data else "InvalidParameterValue",
                                f"MetricData holds 1 to {_METRICS_MAX} metrics", "PutMetricData")
        values = [pair for datum in data for pair in values_of(datum)]
        part = at(params["Namespace"], "PutMetricData")
        if len(values) == 1:
            call(part, "put_metric", values[0])
        else:
            call(part, "put_batch", (values,))
        return {}

    def read(namespace, queries, params, op):
        start, end = (shared.epoch(params[k]) for k in ("StartTime", "EndTime"))
        return call(at(namespace, op), "get_statistics", (queries, int(start * 1000), int(end * 1000)))

    def get_metric_statistics(client, params):
        if params.get("ExtendedStatistics") or not params.get("Statistics"):
            raise managed.error("InvalidParameterCombination", "give Statistics; percentiles are not simulated",
                                "GetMetricStatistics")
        [groups] = read(params["Namespace"], [(_key(params["MetricName"], params.get("Dimensions")),
                                                params["Period"] * 1000)], params,
                        "GetMetricStatistics")
        return {"Label": params["MetricName"],
                "Datapoints": [{"Timestamp": when, "Unit": params.get("Unit", "None"),
                                **{s: float(_STATS[s](values)) for s in params["Statistics"]}}
                               for when, values in groups]}

    def get_metric_data(client, params):
        queries = []
        for query in params["MetricDataQueries"]:
            stat = query.get("MetricStat")
            if stat is None or stat["Stat"] not in _STATS:
                raise managed.error("ValidationError", f"only MetricStat queries with {', '.join(_STATS)} are "
                                    "simulated: no expressions or percentiles", "GetMetricData")
            queries.append((query, stat))
        namespace = queries[0][1]["Metric"].get("Namespace") if queries else None
        found = read(namespace, [(_key(s["Metric"]["MetricName"], s["Metric"].get("Dimensions")), s["Period"] * 1000)
                                 for _, s in queries], params,
                     "GetMetricData")
        down = params.get("ScanBy", "TimestampDescending") == "TimestampDescending"
        results = []
        for (query, stat), groups in zip(queries, found):
            if down:
                groups = groups[::-1]
            if query.get("ReturnData", True):
                results.append({"Id": query["Id"], "Label": query.get("Label", stat["Metric"]["MetricName"]),
                                "Timestamps": [when for when, _ in groups],
                                "Values": [float(_STATS[stat["Stat"]](v)) for _, v in groups],
                                "StatusCode": "Complete"})
        return {"MetricDataResults": results, "Messages": []}

    def list_metrics(client, params):
        rows = [{"Namespace": params.get("Namespace") or part, "MetricName": n,
                 "Dimensions": [{"Name": k, "Value": v} for k, v in dimensions]}
                for part in parts() for n, dimensions in call(part, "list_metrics")
                if params.get("MetricName") in (None, n)]
        return _page(params, rows, "Metrics", 500)

    def describe_alarms(client, params):
        wanted = params.get("AlarmNames")
        rows = [{"AlarmName": a["name"], "MetricName": a["metric"], "Namespace": part, "StateValue": a["state"],
                 "Threshold": float(a["threshold"]), "Period": a["period_s"], "EvaluationPeriods": 1,
                 "ComparisonOperator": "GreaterThanThreshold" if a["above"] else "LessThanThreshold"}
                for part in parts() for a in call(part, "get_alarms")
                if (wanted is None or a["name"] in wanted) and a["name"].startswith(params.get("AlarmNamePrefix", ""))
                and params.get("StateValue") in (None, a["state"])]
        return _page({**params, "MaxResults": params.get("MaxRecords")}, rows, "MetricAlarms", 100)

    handlers = {"put_metric_data": put_metric_data, "get_metric_statistics": get_metric_statistics,
                "get_metric_data": get_metric_data, "list_metrics": list_metrics, "describe_alarms": describe_alarms}
    return managed.service("cloudwatch", handlers, "in the monitoring part's file (.yaml)", why=_DECLARED,
                           special={"set_alarm_state": "an alarm's state is worked out from its metric"})


def logs(world):
    """The CloudWatch Logs service of one world."""
    at, parts, call = _road(world, "log group")

    def group(params, op):
        name = params.get("logGroupName") or params.get("logGroupIdentifier")
        return at(name, op), name

    def create_log_stream(client, params):
        call(group(params, "CreateLogStream")[0], "log_stream", (params["logStreamName"], True))
        return {}

    def put_log_events(client, params):
        events = params["logEvents"]
        if not events or len(events) > _EVENTS_MAX:
            raise managed.error("InvalidParameterException", f"a batch holds 1 to {_EVENTS_MAX} events",
                                "PutLogEvents")
        call(group(params, "PutLogEvents")[0], "log_batch",
             (params["logStreamName"], [(e["timestamp"], e["message"]) for e in events]))
        return {"nextSequenceToken": "1"}

    def events_of(params, op):
        start, end = params.get("startTime", 0), params.get("endTime")
        return [e for e in call(group(params, op)[0], "log_read") if e[1] >= start and (end is None or e[1] < end)]

    def get_log_events(client, params):
        rows = [{"timestamp": t, "message": m, "ingestionTime": ingested}
                for stream, t, m, ingested in events_of(params, "GetLogEvents") if stream == params["logStreamName"]]
        limit, token = params.get("limit") or 10_000, params.get("nextToken")
        # Why a token is a place in the stream: `f/<n>` reads on from n, `b/<n>` reads what is before n. At the end the
        # reply hands back the token it was given, which is how the standard loop knows to stop
        if token is None:
            start = 0 if params.get("startFromHead") else max(0, len(rows) - limit)
            end = min(len(rows), start + limit)
        else:
            way, slash, place = str(token).partition("/")
            if way not in ("f", "b") or not slash or not place.isdecimal():
                raise managed.error("InvalidParameterException", "The specified nextToken is invalid.",
                                    "GetLogEvents")
            at = int(place)
            start, end = (at, max(at, min(len(rows), at + limit))) if way == "f" else (max(0, at - limit), at)
        return {"events": rows[start:end], "nextForwardToken": f"f/{end}", "nextBackwardToken": f"b/{start}"}

    def filter_log_events(client, params):
        # Why words only: the pattern language has its own syntax; a plain term or quoted text is what code uses
        pattern = params.get("filterPattern") or ""
        if any(c in pattern for c in "{[?-%"):
            raise managed.error("InvalidParameterException", "only plain words and quoted text are simulated in "
                                "filterPattern", "FilterLogEvents")
        words = [pattern.strip('"')] if pattern.startswith('"') else pattern.split()
        names, prefix = params.get("logStreamNames"), params.get("logStreamNamePrefix", "")
        rows = [{"logStreamName": stream, "timestamp": t, "message": m, "ingestionTime": ingested, "eventId": str(i)}
                for i, (stream, t, m, ingested) in enumerate(events_of(params, "FilterLogEvents"))
                if (names is None or stream in names) and stream.startswith(prefix) and all(w in m for w in words)]
        return {**_page({**params, "MaxResults": params.get("limit"), "NextToken": params.get("nextToken")}, rows,
                        "events", 10_000, "nextToken"), "searchedLogStreams": []}

    def describe_log_streams(client, params):
        part, _ = group(params, "DescribeLogStreams")
        rows = [{"logStreamName": s} for s in call(part, "log_stream", (None, False))
                if s.startswith(params.get("logStreamNamePrefix", ""))]
        return _page({**params, "MaxResults": params.get("limit")}, rows, "logStreams", 50, "nextToken")

    def describe_log_groups(client, params):
        prefix = params.get("logGroupNamePrefix", "")
        rows = [{"logGroupName": p} for p in parts() if p.startswith(prefix)]
        return _page({**params, "MaxResults": params.get("limit")}, rows, "logGroups", 50, "nextToken")

    handlers = {"create_log_stream": create_log_stream, "put_log_events": put_log_events,
                "get_log_events": get_log_events, "filter_log_events": filter_log_events,
                "describe_log_streams": describe_log_streams, "describe_log_groups": describe_log_groups}
    return managed.service("logs", handlers, "in the monitoring part's file (.yaml)",
                           why="Logs Insights queries, live tail and field discovery are not simulated: use "
                               "filter_log_events")


def xray(world):
    """The X-Ray service of one world: segments are taken and counted, nothing is read back."""
    at, _, call = _road(world, "daemon")

    def put_trace_segments(client, params):
        good, bad = 0, []
        for document in params["TraceSegmentDocuments"]:
            try:
                segment = json.loads(document)
                if not all(segment.get(k) for k in ("id", "name", "trace_id", "start_time")):
                    raise ValueError
                good += 1
            except (ValueError, AttributeError):
                bad.append({"Id": "", "ErrorCode": "ParseError", "Message": "a segment is JSON with id, name, "
                            "trace_id and start_time"})
        call(at(None, "PutTraceSegments"), "put_segments", (good,))
        return {"UnprocessedTraceSegments": bad}

    def put_telemetry_records(client, params):
        call(at(None, "PutTelemetryRecords"), "put_segments", (0,))
        return {}

    return managed.service("xray", {"put_trace_segments": put_trace_segments,
                                    "put_telemetry_records": put_telemetry_records},
                           "in the monitoring part's file (.yaml)",
                           why="traces are taken and counted, not stored: none can be read back or sampled")
