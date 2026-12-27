# Names every cloud twin case can use, the same text on both sides.

# Why tags for times and bytes: the clocks differ by design, the type the reader's code sees must not
def plain(v):
    if v is None or isinstance(v, (bool, int, float)):
        return v
    if isinstance(v, str):
        # Why .value: the SDKs answer some fields as str enums, which the reader compares with text
        return v.value if hasattr(v, "value") else v
    if isinstance(v, (bytes, bytearray)):
        return {"bytes": bytes(v).decode("utf-8", "replace")}
    if hasattr(v, "isoformat"):
        return "<datetime>"
    if isinstance(v, dict):
        return {str(k): plain(x) for k, x in v.items()}
    if isinstance(v, (set, frozenset)):
        return sorted(plain(x) for x in v)
    try:
        return [plain(x) for x in v]
    except TypeError:
        return {"object": type(v).__name__}


# Why the class, status and code but not the message: a reader's code branches on these three
def failure(e):
    out = {"error": type(e).__name__}
    try:
        if e.status_code is not None:
            out["status"] = e.status_code
    except AttributeError:
        pass
    try:
        if e.error_code is not None:
            out["code"] = plain(e.error_code)
    except AttributeError:
        pass
    # Why: boto3 says which error it is in the reply, not in the class
    try:
        if isinstance(e.response, dict):
            out["code"] = e.response["Error"]["Code"]
    except AttributeError:
        pass
    return out
