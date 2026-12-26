# Names every Kafka twin case can use, the same text on both sides. `stream(name)` is defined by each side.

# Why sorted by partition: Kafka promises an order only inside one partition
def take(c, n, tries=20):
    out = []
    for _ in range(tries):
        for tp, recs in c.poll(timeout_ms=500).items():
            out += recs
        if len(out) >= n:
            break
    return sorted(out, key=lambda r: (r.partition, r.offset))

def plain(v):
    if hasattr(v, "_fields"):
        if "value" in v._fields:
            return [v.partition, v.offset, plain(v.key), plain(v.value), plain(list(v.headers))]
        if "log_start_offset" in v._fields:
            return [v.partition, v.offset]
        if v._fields == ("topic", "partition"):
            return v.partition
        if "metadata" in v._fields:
            return v.offset
    if v is None or isinstance(v, (bool, str, int, float)):
        return v
    if isinstance(v, bytes):
        return {"bytes": v.decode("utf-8", "replace")}
    if isinstance(v, dict):
        return {str(plain(k)): plain(x) for k, x in v.items()}
    if isinstance(v, (set, frozenset)):
        return sorted(plain(x) for x in v)
    if isinstance(v, (list, tuple)):
        return [plain(x) for x in v]
    return "object"

def failure(e):
    return {"error": type(e).__name__}
