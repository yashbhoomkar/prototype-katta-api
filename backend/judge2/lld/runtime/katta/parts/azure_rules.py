"""What an Azure service does not have, although the basic part of its kind does (test/twins/documents/azure.yaml).

Why one file: a basic part is the union of what the three clouds offer, so a design drawn with one Azure service could
lean on a feature only another product has and still pass. The settings are refused when the world is built, the calls
when they are made. A part drawn with no component id, or with another cloud's, is never touched.
"""


class ServiceHasNoSuchCall(Exception):
    """A call the drawn Azure service does not offer. Why its own class: the trace then names the reason, not a fault."""


# Why a table: a call is looked up once per part when the world is built and costs one dict look-up after that.
_NO_CALLS = {
    # Why: Notification Hubs sends to apps on devices only, never email or text messages
    "azure.notification-hubs": (("send_email", "send_sms", "send_mail"),
                                "Azure Notification Hubs sends push notifications to apps only, not email or SMS; "
                                "use Azure Communication Services"),
    # Why: a workforce directory is not where customers register themselves
    "azure.entra-id": (("sign_up",), "Microsoft Entra ID holds an organisation's own users; customers sign themselves "
                                     "up in Microsoft Entra External ID"),
    # Why: Grafana only reads data sources, so nothing can be stored in it
    "azure.managed-grafana": (("put_metric", "log", "log_rows", "put_batch", "log_batch", "put_segments"),
                              "Azure Managed Grafana shows data kept elsewhere; send metrics and logs to Azure Monitor"),
}


def refused_calls(component):
    """{operation: why} for the calls `component` does not offer, or None."""
    entry = _NO_CALLS.get(component)
    return dict.fromkeys(entry[0], entry[1]) if entry else None


def _mappings(value):
    """The mappings of a list or of a mapping's values. Why tolerant: the part has its own checks for a bad shape."""
    items = value.values() if isinstance(value, dict) else value if isinstance(value, list) else ()
    return [v for v in items if isinstance(v, dict)]


def _dns(config, _):
    # Why: Azure DNS only answers from record sets; failover and weighted answers are Traffic Manager's
    for i, record in enumerate(_mappings((config.get("dns") or {}).get("records"))):
        routing = record.get("routing") or {}
        if routing.get("policy", "simple") != "simple" or "health_check" in routing:
            return (("dns", "records", i), "Azure DNS has no failover, weighted routing or health checks; draw Azure "
                                           "Traffic Manager (or Front Door) for that")


def _ddos(config, _):
    # Why: DDoS Protection works on layers 3 and 4; it cannot read a path, a method or count a client's requests
    if (config.get("waf") or {}).get("rules"):
        return (("waf", "rules"), "Azure DDoS Protection has no HTTP rules (it works at layers 3 and 4); use Azure Web "
                                  "Application Firewall for them")


def _layer4(config, _):
    # Why: Azure Load Balancer passes TCP and UDP through, so anything that needs the HTTP request is not there
    body = config.get("load_balancer") or {}
    for i, rule in enumerate(_mappings(body.get("rules"))):
        if set(rule) - {"forward_to"}:
            return (("load_balancer", "rules", i), "Azure Load Balancer works at layer 4: it cannot route by path or "
                                                   "method, or answer or redirect itself; use Application Gateway")
    for name, group in (body.get("target_groups") or {}).items():
        if isinstance(group, dict) and (group.get("stickiness") or {}).get("enabled"):
            return (("load_balancer", "target_groups", name), "Azure Load Balancer has no cookie stickiness (it works "
                                                              "at layer 4); use Application Gateway")


def _firewall(config, target_component):
    # Why: the Web Application Firewall is a policy on a front service, not a box that fits before any part
    if target_component and target_component.startswith("azure.") \
            and target_component not in ("azure.application-gateway", "azure.front-door"):
        return (("waf",), "Azure Web Application Firewall runs on Application Gateway or Front Door only")


def _queues(config):
    return [(name, q) for name, q in (config.get("queues") or {}).items() if isinstance(q, dict)]


def _storage_queue(config, _):
    # Why: a Storage queue is a plain queue: no order, no sessions, no duplicate detection, no dead-letter sub-queue.
    # `dead_letter` stays: it stands for the poison queue the Functions host or the reader's own worker writes to
    for name, q in _queues(config):
        for key in ("sessions", "max_delivery_count", "duplicate_detection_seconds"):
            if q.get(key) not in (None, False):
                return (("queues", name, key), f"Azure Queue Storage has no {key}; the reader checks the message's "
                                               "dequeue count itself, or use Azure Service Bus")
        if q.get("type") == "fifo":
            return (("queues", name, "type"), "Azure Queue Storage does not keep order; use Service Bus sessions")


def _service_bus(config, _):
    # Why: a Service Bus lock is at most 5 minutes; longer work must renew it
    for name, q in _queues(config):
        if (q.get("visibility_timeout_seconds") or 0) > 300:
            return (("queues", name, "visibility_timeout_seconds"),
                    "Azure Service Bus locks a message for at most 5 minutes (300 s); renew the lock for longer work")


_SETTINGS = {
    "azure.dns": _dns,
    "azure.ddos-protection": _ddos,
    "azure.load-balancer": _layer4,
    "azure.web-application-firewall": _firewall,
    "azure.queue-storage": _storage_queue,
    "azure.service-bus": _service_bus,
}


def settings_problem(spec, components):
    """(path in the file, message) for the first setting the drawn service does not have, or None.
    `components`: part name -> component id of every part, for the one rule that looks at its target."""
    check = _SETTINGS.get(spec.get("component"))
    if check is None:
        return None
    target = spec.get("target") or next(iter(spec.get("arrows") or ()), None)
    return check(spec.get("config") or {}, components.get(target))
