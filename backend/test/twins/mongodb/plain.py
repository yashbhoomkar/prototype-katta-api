# Why one file for both sides: the recorder (real MongoDB) and ours.js (simulator) must turn an answer into the same JSON.
# Why no getattr or type tricks: the text also runs inside the reader's sandbox.


def plain(v):
    if v is None or isinstance(v, (bool, str)):
        return v
    if isinstance(v, int):
        return int(v)
    if isinstance(v, float):
        # Why tagged: JSON would turn 2.0 into 2 and lose the type the reader's code sees
        return {"float": repr(float(v))}
    if isinstance(v, datetime):
        return {"date": v.isoformat(timespec="milliseconds")}
    # Why only a tag: an id is random on both sides
    if isinstance(v, ObjectId):
        return "ObjectId"
    if isinstance(v, dict):
        return {str(k): plain(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [plain(x) for x in v]
    name = type(v).__name__
    if name == "InsertOneResult":
        return {"inserted": plain(v.inserted_id)}
    if name == "InsertManyResult":
        return {"inserted": plain(v.inserted_ids)}
    if name == "UpdateResult":
        return {"matched": v.matched_count, "modified": v.modified_count, "upserted": plain(v.upserted_id)}
    if name == "DeleteResult":
        return {"deleted": v.deleted_count}
    if name == "BulkWriteResult":
        return {"inserted": v.inserted_count, "matched": v.matched_count, "modified": v.modified_count,
                "deleted": v.deleted_count, "upserted": v.upserted_count}
    # Why a list: a cursor's documents are the answer
    return [plain(x) for x in v]


def failure(e):
    """Errors are compared by class and server code; messages carry server internals."""
    out = {"error": type(e).__name__}
    try:
        out["code"] = e.code
    except AttributeError:
        pass
    try:
        d = e.details
        if "writeErrors" in d:
            out["writes"] = [[w["index"], w["code"]] for w in d["writeErrors"]]
            out["counts"] = [d["nInserted"], d["nMatched"], d["nModified"], d["nRemoved"], d["nUpserted"]]
    except (AttributeError, TypeError, KeyError):
        pass
    try:
        if e.has_error_label("TransientTransactionError"):
            out["transient"] = True
    except AttributeError:
        pass
    return out
