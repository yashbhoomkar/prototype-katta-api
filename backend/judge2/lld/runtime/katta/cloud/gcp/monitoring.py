"""`from katta.gcp import logging, monitoring_v3, trace_v1, trace_v2`: Cloud Logging 3.17, Monitoring 2.32 and Trace
1.21 over the monitoring parts. With one monitoring part on the canvas every project means it.

A log line is what `monitoring("name").log` writes and one time series is what `gauge` writes, so state, cost and time
are the same through both. A custom metric's name is its type without "custom.googleapis.com/", which is what an alarm
in the part's file names. Trace spans are counted, not kept. Signatures follow the installed SDKs.
"""

import collections
import enum
import json

from ...parts import monitoring_native  # noqa: F401  (adds batches and reads to the part)
from .. import common as shared
from . import common, errors, managed

_WHERE = "metrics, logs and alarms belong to the monitoring part; its alarms are in the part's file (.yaml)"
# Why: a LogEntry over 256 KB or an entries.write request over 10 MB is refused by Google
_ENTRY_MAX, _REQUEST_MAX = 256 * 1024, 10 * 1000 * 1000
# Why: entries.list is 60 requests a minute a project, so a design that reads logs for each request fails
_READS_A_MINUTE = 60
# Why: one time series takes one point every 5 s at most; a counter written per request breaks this at any traffic
_SERIES_GAP_MS = 5000
# Why: a metric descriptor takes 30 labels
_LABELS_MAX = 30
_PREFIX = "custom.googleapis.com/"
_SEVERITIES = "DEFAULT DEBUG INFO NOTICE WARNING ERROR CRITICAL ALERT EMERGENCY".split()
# Why: the aligners that are a plain sum of the values of a period
_ALIGNERS = {"ALIGN_SUM": sum, "ALIGN_MEAN": lambda v: sum(v) / len(v), "ALIGN_MAX": max, "ALIGN_MIN": min,
             "ALIGN_COUNT": len}


class LogEntry:
    """One line read back."""

    def __init__(self, severity, payload, timestamp, log_name):
        self.severity, self.payload, self.timestamp, self.log_name = severity, payload, timestamp, log_name


def _fields(class_name, /, **defaults):
    """A message whose nested messages and maps exist before they are written to, as protobuf's do."""
    return type(class_name, (common.Message,), {"_fields": defaults})


Metric = _fields("Metric", type="", labels=dict)
MonitoredResource = _fields("MonitoredResource", type="", labels=dict)
TypedValue = _fields("TypedValue", bool_value=None, int64_value=None, double_value=None, string_value=None,
                     distribution_value=None)
TimeInterval = _fields("TimeInterval", end_time=None, start_time=None)
Point = _fields("Point", interval=None, value=None)
TimeSeries = _fields("TimeSeries", metric=Metric, resource=MonitoredResource, metadata=None, metric_kind=None,
                     value_type=None, points=list, unit=None, description=None)
Point._types = {"interval": TimeInterval, "value": TypedValue}
TimeSeries._types = {"metric": Metric, "resource": MonitoredResource, "points": Point}
Span = _fields("Span", span_id=None, name=None, kind=None, start_time=None, end_time=None, parent_span_id=None,
               labels=dict, display_name=None, attributes=None)
Trace = _fields("Trace", project_id=None, trace_id=None, spans=list)


class Aligner(str, enum.Enum):
    """Aggregation.Aligner."""

    ALIGN_NONE, ALIGN_SUM, ALIGN_MEAN = "ALIGN_NONE", "ALIGN_SUM", "ALIGN_MEAN"
    ALIGN_MAX, ALIGN_MIN, ALIGN_COUNT = "ALIGN_MAX", "ALIGN_MIN", "ALIGN_COUNT"


Aggregation = _fields("Aggregation", alignment_period=None, per_series_aligner=None, cross_series_reducer=None,
                      group_by_fields=list)
Aggregation.Aligner = Aligner
ListView = common.Enum("TimeSeriesView", "FULL HEADERS", start=0)
ListTimeSeriesRequest = _fields("ListTimeSeriesRequest", name=None, filter=None, interval=None, aggregation=None,
                                view=None, secondary_aggregation=None, order_by=None, page_size=None, page_token=None)
ListTimeSeriesRequest.TimeSeriesView = ListView
METRIC_TYPES = (TimeSeries, Point, TimeInterval, TypedValue, Aggregation, ListTimeSeriesRequest)


def build(world):
    """{name: module} of `logging`, `monitoring_v3`, `trace_v1` and `trace_v2` for this world."""
    _, parts, call = managed.road(world, "monitoring", "monitoring service", "monitoring")
    new_datetime = world.sandbox.facade_attr("datetime", "datetime")
    zero = new_datetime(1970, 1, 1, tzinfo=shared._UTC_ZERO.tzinfo)

    newest = {}                    # (part, series) -> end time (epoch ms) of its latest point
    reads = collections.deque()    # sim ms of the list_entries calls of the last minute

    # Why by component: logs, metrics and spans are three Google services, so a design may draw all three. With one
    # part, that part is asked and refuses what it does not hold (parts/monitoring.py)
    def service(component):
        found = parts()
        own = [n for n in found if world.component_of(n) == component]
        if len(own) == 1:
            return own[0]
        if len(found) != 1:
            raise errors.InvalidArgument(f"this library names no monitoring part: draw one {component} part")
        return found[0]

    def line_of(payload, severity):
        severity = str(severity or "DEFAULT").upper()
        if severity not in _SEVERITIES:
            raise errors.InvalidArgument(f"Invalid value at 'entries[0].severity': {severity!r}")
        if isinstance(payload, dict):
            try:
                payload = json.dumps(payload)
            except (TypeError, ValueError):
                raise TypeError("the payload of log_struct must be JSON data") from None
        text = str(payload)
        # Why the length first: encoding is only needed for a line that could be over (a character is 4 bytes at most)
        if len(text) * 4 > _ENTRY_MAX and len(text.encode()) > _ENTRY_MAX:
            raise errors.InvalidArgument(f"Log entry with size {len(text.encode())} exceeds maximum size of 256 KB")
        return severity, text

    def read(logger_name, filter_, order_by, max_results):
        wanted = None
        if filter_:
            words = filter_.replace(" ", "")
            for op in (">=", "="):
                if words.startswith("severity" + op) and words[len("severity" + op):] in _SEVERITIES:
                    wanted = (op, _SEVERITIES.index(words[len("severity" + op):]))
            if wanted is None:
                raise errors.InvalidArgument("only the filters severity=X and severity>=X are simulated")
        now = world.clock.now_ms
        while reads and reads[0] <= now - 60_000:
            reads.popleft()
        if len(reads) >= _READS_A_MINUTE:
            raise errors.ResourceExhausted("Quota exceeded for quota metric 'Read requests': 60 entries.list requests "
                                           "a minute; a log bucket is not a database")
        reads.append(now)
        out = []
        for stream, at, message, _ in call(service("gcp.cloud-logging"), "log_read"):
            severity, _, text = message.partition(" ")
            if severity not in _SEVERITIES or (logger_name is not None and stream != logger_name):
                continue
            rank = _SEVERITIES.index(severity)
            if wanted and not (rank >= wanted[1] if wanted[0] == ">=" else rank == wanted[1]):
                continue
            name = f"projects/{common.PROJECT}/logs/{stream}"
            out.append(LogEntry(severity, text, zero + (new_datetime.resolution * int(at * 1000)), name))
        if order_by and "desc" in order_by.lower():
            out.reverse()
        return iter(out[:max_results])

    class Batch:
        """logger.batch(): lines sent in one request."""

        def __init__(self, logger_name):
            self._name, self._lines = logger_name, []

        def _add(self, payload, severity):
            level, text = line_of(payload, severity)
            self._lines.append((world.clock.epoch_ms, f"{level} {text}"))

        def log_text(self, text, **kw):
            self._add(text, kw.get("severity"))

        def log_struct(self, info, **kw):
            self._add(info, kw.get("severity"))

        def log_empty(self, **kw):
            self._add("", kw.get("severity"))

        def log(self, message=None, **kw):
            self._add("" if message is None else message, kw.get("severity"))

        def log_proto(self, message, **kw):
            raise errors.InvalidArgument("protobuf payloads are not simulated: use log_struct")

        def commit(self, *, client=None, partial_success=True):
            if self._lines:
                if sum(len(text) for _, text in self._lines) > _REQUEST_MAX:
                    raise errors.InvalidArgument("Request payload size exceeds the limit: 10485760 bytes")
                lines, self._lines = self._lines, []
                call(service("gcp.cloud-logging"), "log_batch", (self._name, lines))

        def __enter__(self):
            return self

        def __exit__(self, kind, value, trace):
            if kind is None:
                self.commit()
            return False

    class Logger:
        """One named log."""

        def __init__(self, name, client=None, *, labels=None, resource=None):
            self.name, self.labels = name, labels

        def _write(self, payload, severity):
            level, text = line_of(payload, severity)
            call(service("gcp.cloud-logging"), "log", (level, text, self.name))

        def log_text(self, text, *, client=None, **kw):
            self._write(text, kw.get("severity"))

        def log_struct(self, info, *, client=None, **kw):
            self._write(info, kw.get("severity"))

        def log_empty(self, *, client=None, **kw):
            self._write("", kw.get("severity"))

        def log(self, message=None, *, client=None, **kw):
            self._write("" if message is None else message, kw.get("severity"))

        def log_proto(self, message, *, client=None, **kw):
            raise errors.InvalidArgument("protobuf payloads are not simulated: use log_struct")

        def batch(self, *, client=None):
            return Batch(self.name)

        def list_entries(self, *, resource_names=None, filter_=None, order_by=None, max_results=None, page_size=None,
                         page_token=None):
            return read(self.name, filter_, order_by, max_results)

        def delete(self, logger_name=None, *, client=None):
            raise errors.FailedPrecondition(f"deleting a log is not simulated: {_WHERE}")

    class LoggingClient(managed.Client):
        """logging.Client."""

        __slots__ = ("project",)

        def __init__(self, *, project=None, credentials=None, _http=None, _use_grpc=None, client_info=None,
                     client_options=None):
            self.project = project or common.PROJECT

        def logger(self, name, *, labels=None, resource=None):
            return Logger(name, self, labels=labels, resource=resource)

        def list_entries(self, *, resource_names=None, filter_=None, order_by=None, max_results=None, page_size=None,
                         page_token=None):
            return read(None, filter_, order_by, max_results)

        def setup_logging(self, *, log_level=20, excluded_loggers=(), **kw):
            raise errors.FailedPrecondition("the `logging` module's lines do not reach the monitoring part: write them "
                                            "with client.logger(name).log_text(...)")

        def get_default_handler(self, **kw):
            raise errors.FailedPrecondition("logging handlers are not simulated: use client.logger(name).log_text(...)")

        def flush_handlers(self):
            """There are no handlers to flush."""

    LoggingClient.__name__ = LoggingClient.__qualname__ = "Client"
    shared.management(LoggingClient, "list_metrics list_sinks metric sink", _WHERE)

    # ---- metrics -------------------------------------------------------------------------------------------------------
    def value_of(point):
        value = point.value if isinstance(point.value, TypedValue) else TypedValue(point.value)
        for field in ("double_value", "int64_value", "bool_value"):
            got = getattr(value, field)
            if got is not None:
                return int(got) if field == "bool_value" else got
        raise errors.InvalidArgument("a point needs a double_value, int64_value or bool_value (strings and "
                                     "distributions are not simulated)")

    def write(self, args):
        managed.need(args, "name")
        given = args.get("time_series") or []
        # Why before anything is written: a request of the wrong size is refused whole
        if not given or len(given) > 200:
            raise errors.InvalidArgument("time_series takes 1 to 200 series")
        part = service("gcp.cloud-monitoring")
        now, data, seen, late = world.clock.epoch_ms, [], set(), None
        for series in given:
            series = series if isinstance(series, TimeSeries) else TimeSeries(series)
            if not series.metric.type or not series.points:
                raise errors.InvalidArgument("each time series needs metric.type and one point")
            if len(series.points) != 1:
                raise errors.InvalidArgument("One or more TimeSeries could not be written: Only one point can be "
                                             "written per TimeSeries per request.")
            labels = series.metric.labels or {}
            if len(labels) > _LABELS_MAX:
                raise errors.InvalidArgument(f"a metric takes {_LABELS_MAX} labels at most")
            point = series.points[0]
            point = point if isinstance(point, Point) else Point(point)
            value = value_of(point)
            # Why the labels and resource too: each set of their values is a time series of its own
            resource = series.resource
            key = (part, series.metric.type, tuple(sorted((k, str(v)) for k, v in labels.items())), resource.type,
                   tuple(sorted((k, str(v)) for k, v in (resource.labels or {}).items())))
            if key in seen:
                raise errors.InvalidArgument("Duplicate TimeSeries encountered. Only one point can be written per "
                                             "TimeSeries per request")
            seen.add(key)
            interval = point.interval
            if interval is not None and not isinstance(interval, TimeInterval):
                interval = TimeInterval(interval)
            end = None if interval is None else common.millis(interval.end_time, "end_time")
            end = now if end is None else end
            last = newest.get(key)
            # Why not raised at once: Google writes the series it can and reports the others
            if last is not None and end - last < _SERIES_GAP_MS:
                late = late or (errors.InvalidArgument(
                    "Points must be written in order. One or more of the points specified had an older end time than "
                    "the most recent point") if end <= last else errors.FailedPrecondition(
                    "One or more points were written more frequently than the maximum sampling period configured for "
                    "the metric"))
                continue
            newest[key] = end
            data.append((series.metric.type.removeprefix(_PREFIX), value))
        if len(data) == 1:
            call(part, "put_metric", data[0])
        elif data:
            call(part, "put_batch", (data,))
        if late is not None:
            raise late

    def list_series(self, args):
        managed.need(args, "name")
        text = str(managed.need(args, "filter")).replace(" ", "")
        head = 'metric.type="'
        if not text.startswith(head) or not text.endswith('"') or "AND" in text:
            raise errors.InvalidArgument('the filter simulated is metric.type="..." alone')
        kind = text[len(head):-1]
        interval = args.get("interval")
        interval = interval if isinstance(interval, TimeInterval) else TimeInterval(interval)
        start, end = common.millis(interval.start_time, "start_time"), common.millis(interval.end_time, "end_time")
        if end is None:
            raise errors.InvalidArgument("interval.end_time is required")
        aggregation = args.get("aggregation")
        period, make = 1, None
        if aggregation is not None:
            aggregation = aggregation if isinstance(aggregation, Aggregation) else Aggregation(aggregation)
            if aggregation.cross_series_reducer not in (None, 0, "REDUCE_NONE"):
                raise errors.InvalidArgument("cross series reducers are not simulated")
            make = _ALIGNERS.get(str(getattr(aggregation.per_series_aligner, "value", aggregation.per_series_aligner)))
            period = common.duration_ms(aggregation.alignment_period, "alignment_period")
            if make is None or not period:
                raise errors.InvalidArgument("aggregation needs alignment_period and per_series_aligner (sum, mean, "
                                             "max, min or count)")
        groups = call(service("gcp.cloud-monitoring"), "get_statistics", ([(kind.removeprefix(_PREFIX), period)],
                                                     start if start is not None else end, end + 1))[0]
        points = [Point(interval=TimeInterval(start_time=at, end_time=at), value=TypedValue(double_value=v))
                  for at, values in reversed(groups) for v in ([make(values)] if make else values)]
        series = [TimeSeries(metric=Metric(type=kind), points=points)] if points else []
        return common.Pager(lambda token: common.paged(series, token, args.get("page_size"), "time_series"),
                            "time_series", args.get("page_token"))

    class MetricServiceClient(managed.Client):
        """monitoring_v3.MetricServiceClient."""

        __slots__ = ()

        common_project_path = staticmethod(lambda project: f"projects/{project}")
        project_path = common_project_path

    managed.methods(MetricServiceClient, {
        "create_time_series": ("name time_series", write), "create_service_time_series": ("name time_series", write),
        "list_time_series": ("name filter interval ~aggregation ~secondary_aggregation ~order_by view ~page_size ~page_token",
                             list_series)})
    shared.management(MetricServiceClient, "create_metric_descriptor delete_metric_descriptor get_metric_descriptor "
                      "get_monitored_resource_descriptor list_metric_descriptors list_monitored_resource_descriptors",
                      _WHERE)

    class QueryServiceClient(managed.Client):
        """monitoring_v3.QueryServiceClient: MQL is not simulated."""

        __slots__ = ()

    def query(self, args):
        raise errors.InvalidArgument("Monitoring Query Language is not simulated: use list_time_series")

    managed.methods(QueryServiceClient, {"query_time_series": ("~name ~query ~page_size ~page_token", query)})
    # Why one table: the settings clients of Monitoring differ only in what they manage
    settings_clients = {}
    for name, operations in (
            ("AlertPolicyServiceClient", "create_alert_policy delete_alert_policy get_alert_policy list_alert_policies "
             "update_alert_policy"),
            ("NotificationChannelServiceClient", "create_notification_channel delete_notification_channel "
             "get_notification_channel get_notification_channel_descriptor get_notification_channel_verification_code "
             "list_notification_channel_descriptors list_notification_channels "
             "send_notification_channel_verification_code update_notification_channel verify_notification_channel"),
            ("SnoozeServiceClient", "create_snooze get_snooze list_snoozes update_snooze"),
            ("UptimeCheckServiceClient", "create_uptime_check_config delete_uptime_check_config "
             "get_uptime_check_config list_uptime_check_configs list_uptime_check_ips update_uptime_check_config")):
        made = type(name, (managed.Client,), {"__slots__": ()})
        shared.management(made, operations, "an alarm is a rule under alarms: in the monitoring part's file (.yaml)")
        settings_clients[name] = made

    # ---- traces --------------------------------------------------------------------------------------------------------
    def put_spans(count):
        call(service("gcp.cloud-trace"), "put_segments", (count,))

    def patch(self, args):
        managed.need(args, "project_id")
        traces = args.get("traces")
        traces = traces.get("traces", []) if isinstance(traces, dict) else getattr(traces, "traces", traces)
        put_spans(sum(len(t.get("spans", []) if isinstance(t, dict) else t.spans) for t in traces or []))

    def write_spans(self, args):
        managed.need(args, "name")
        put_spans(len(args.get("spans") or []))

    def no_reads(self, args):
        raise errors.FailedPrecondition("spans are counted, not kept: there is no trace to read back")

    TraceServiceClient = type("TraceServiceClient", (managed.Client,), {"__slots__": ()})
    managed.methods(TraceServiceClient, {
        "patch_traces": ("project_id traces", patch), "get_trace": ("project_id trace_id", no_reads),
        "list_traces": ("project_id ~view ~page_size ~page_token ~start_time ~end_time ~filter ~order_by", no_reads)})
    TraceWriter = type("TraceServiceClient", (managed.Client,), {"__slots__": ()})
    managed.methods(TraceWriter, {"batch_write_spans": ("name spans", write_spans)})

    def create_span(self, request=None, *, retry=None, timeout=None, metadata=()):
        put_spans(1)
        return request

    TraceWriter.create_span = create_span
    Traces = _fields("Traces", traces=list)
    return {
        "logging": common.namespace("logging", {"Client": LoggingClient, "Logger": Logger, "DESCENDING": "timestamp desc",
                                                "ASCENDING": "timestamp asc"}),
        "monitoring_v3": common.namespace("monitoring_v3", {
            "MetricServiceClient": MetricServiceClient, "QueryServiceClient": QueryServiceClient, **settings_clients,
            **{cls.__name__: cls for cls in METRIC_TYPES}}),
        "trace_v1": common.namespace("trace_v1", {"TraceServiceClient": TraceServiceClient, "Trace": Trace,
                                                  "TraceSpan": Span, "Traces": Traces}),
        "trace_v2": common.namespace("trace_v2", {"TraceServiceClient": TraceWriter, "Span": Span})}
