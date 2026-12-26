# The part of the S3 twin that both sides run word for word: our world (ours.js) and a real S3-compatible server
# (scripts/twin-record-s3.py). `s3` is the boto3 client of that side; BUCKET is the bucket each case starts empty.


# Why this filter: request ids, times, upload and version ids differ by nature; everything a program branches on stays
def plain(v, key=None):
    if key in ("LastModified", "ResponseMetadata", "Initiated", "CreationDate"):
        return "-"
    if key in ("VersionId", "UploadId", "NextContinuationToken", "ContinuationToken", "NextUploadIdMarker",
               "CopySourceVersionId", "DeleteMarkerVersionId"):
        return "null" if v == "null" else "set"
    if isinstance(v, dict):
        return {k: plain(v[k], k) for k in sorted(v)
                if not k.startswith("Checksum") and k != "ResponseMetadata" and not noise(k, v[k])}
    if isinstance(v, list):
        return [plain(x) for x in v]
    if isinstance(v, str) and len(v) > 100:
        return [len(v), v[:3]]
    return v


# Why left out: what this gateway sends and S3 does not (S3's API reference: EncodingType only when asked for; an empty
# Prefix or Delimiter may be left out), the account names, and the address inside Location
def noise(k, x):
    return k in ("EncodingType", "Initiator", "Owner", "Location") or (k in ("Prefix", "Delimiter") and x == "")


# Why "$big": a part of a multipart upload must be 5 MiB, which no case file should spell out
def value(v):
    if isinstance(v, dict) and "$big" in v:
        return v["$char"] * v["$big"]
    if isinstance(v, dict):
        return {k: value(x) for k, x in v.items()}
    if isinstance(v, list):
        return [value(x) for x in v]
    return v


def run_step(step, saved):
    op, kwargs = step[0], value(step[1])
    keep = step[2] if len(step) > 2 else None
    # Why "$name": an ETag, upload id or token of an earlier answer is used by the later call
    def fill(v):
        if isinstance(v, str) and v.startswith("$"):
            return saved[v[1:]]
        if isinstance(v, dict):
            return {k: fill(x) for k, x in v.items()}
        if isinstance(v, list):
            return [fill(x) for x in v]
        return v
    kwargs = fill(kwargs)
    kwargs.setdefault("Bucket", BUCKET)
    reply = getattr(s3, op)(**kwargs)
    if keep:
        saved[keep[1]] = reply[keep[0]]
    shown = dict(reply)
    # Why: the gateway adds Size to an upload's reply; S3 sends it only for directory buckets
    if op == "put_object":
        shown.pop("Size", None)
    # Why: S3 sends no StorageClass for a STANDARD object on a read of one object; the gateway does
    if op in ("get_object", "head_object") and shown.get("StorageClass") == "STANDARD":
        del shown["StorageClass"]
    if "Body" in shown:
        data = shown["Body"].read().decode("utf-8")
        shown["Body"] = data
    out = plain(shown)
    out["status"] = reply["ResponseMetadata"]["HTTPStatusCode"]
    return out


def run_case(case):
    saved, out = {}, []
    for step in case["steps"]:
        # Why one try per step: the reader's code carries on after a refused call
        try:
            out.append(run_step(step, saved))
        except Exception as e:
            response = getattr(e, "response", None)
            if response:
                out.append({"error": type(e).__name__, "code": response["Error"]["Code"],
                            "status": response["ResponseMetadata"]["HTTPStatusCode"]})
            else:
                out.append({"error": type(e).__name__})
    return out
