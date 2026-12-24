"""boto3's `s3vectors` client over the vector database parts. `indexName` is a collection of a part's file and
`vectorBucketName` the part (with one vector part, any name).

Putting, querying, getting and deleting are the calls `vector("name")` makes (parts/vector.py); the default namespace is
used. Behaviour follows the Amazon S3 Vectors API Reference (docs.aws.amazon.com/AmazonS3/latest/API/), read 2026-12-24.
"""

from ...errors import PineconeApiException, PineconeNotFoundException, ServiceException
from ...parts import vector_native  # noqa: F401  (adds what only boto3 calls to the part)
from . import managed
from .errors import EndpointConnectionError, ReadTimeoutError

_DECLARED = "vector buckets and indexes are the vector part and the collections of its file (.yaml)"
_ARN = f"arn:aws:s3vectors:{managed.ACCOUNT}:bucket/"


def service(world):
    """The S3 Vectors service of one world."""

    def holders(parts, name):
        return [(n, name) for n, part in parts if name in part.collections]

    find, _, call = managed.road(world, "vector-database", "index", "vector", holders, code="ConflictException")

    def run(params, op, wire, *args):
        name, bucket = params.get("indexName"), params.get("vectorBucketName")
        if params.get("indexArn"):
            bucket, _, name = params["indexArn"].split(":bucket/", 1)[-1].partition("/index/")
        found = find(name)
        if found is None:
            raise managed.error("NotFoundException", f"The specified index {bucket}/{name} could not be found.", wire,
                                404)
        try:
            return call(found[0], op, (name, "", *args))
        # Why first (it is a kind of the next one): the part answers as its own library; boto3 raises a refused
        # connection and a read timeout
        except ServiceException as err:
            url = f"https://s3vectors.{found[0]}.amazonaws.com"
            raise (ReadTimeoutError(url) if err.status == 504 else EndpointConnectionError(url)) from None
        except PineconeNotFoundException as err:
            raise managed.error("NotFoundException", err.reason, wire, 404) from None
        except PineconeApiException as err:
            raise managed.error("ValidationException", err.reason, wire) from None

    def values(data, wire):
        if "float32" not in data:
            raise managed.error("ValidationException", "a vector's data is {\"float32\": [...]}", wire)
        return list(data["float32"])

    def put_vectors(client, params):
        vectors = [(v["key"], values(v["data"], "PutVectors"), dict(v.get("metadata") or {}))
                   for v in params["vectors"]]
        run(params, "upsert", "PutVectors", vectors)
        return {}

    def get_vectors(client, params):
        found = run(params, "fetch", "GetVectors", list(params["keys"]))
        return {"vectors": [{"key": key,
                             **({"data": {"float32": v["values"]}} if params.get("returnData") else {}),
                             **({"metadata": v["metadata"]} if params.get("returnMetadata") else {})}
                            for key, v in found.items()]}

    def delete_vectors(client, params):
        run(params, "delete", "DeleteVectors", list(params["keys"]), False, None)
        return {}

    def list_vectors(client, params):
        if params.get("segmentCount"):
            raise managed.error("ValidationException", "parallel segments are not simulated", "ListVectors")
        found = run(params, "fetch_list", "ListVectors", bool(params.get("returnData")), bool(params.get("returnMetadata")))
        start, most = int(params.get("nextToken") or 0), params.get("maxResults") or 500
        out = {"vectors": [{"key": v["id"], **({"data": {"float32": v["values"]}} if "values" in v else {}),
                            **({"metadata": v["metadata"]} if "metadata" in v else {})}
                           for v in found[start:start + most]]}
        if start + most < len(found):
            out["nextToken"] = str(start + most)
        return out

    def query_vectors(client, params):
        stats = []
        matches = run(params, "query", "QueryVectors", values(params["queryVector"], "QueryVectors"), None,
                      params["topK"], params.get("filter"), False, bool(params.get("returnMetadata")))
        metric = find(params.get("indexName") or params["indexArn"].rsplit("/", 1)[-1])
        metric = metric and metric_of(metric)
        for m in matches:
            one = {"key": m["id"]}
            if params.get("returnDistance"):
                # Why turned round: S3 Vectors answers a distance, smaller is nearer; cosine distance is 1 - similarity
                one["distance"] = m["score"] if metric == "euclidean" else 1 - m["score"] if metric == "cosine" \
                    else -m["score"]
            if "metadata" in m:
                one["metadata"] = m["metadata"]
            stats.append(one)
        return {"vectors": stats, "distanceMetric": metric}

    # Why from the file: the metric of an index is fixed where it is declared
    metrics = {name: metric for _, part in world.parts_of_kind("vector-database")
               for name, (_, metric) in part.collections.items()}

    def metric_of(found):
        return metrics.get(found[1])

    handlers = {"put_vectors": put_vectors, "get_vectors": get_vectors, "delete_vectors": delete_vectors,
                "list_vectors": list_vectors, "query_vectors": query_vectors}
    return managed.service("s3vectors", handlers, "in the vector part's file (.yaml)", why=_DECLARED)


def firehose(world):
    """`firehose`: a data pipeline part reads a stream or a bucket; nothing puts records to it."""
    return managed.service(
        "firehose", {}, "in the pipeline's file (.py)",
        why="direct put is not simulated: a data pipeline reads an event stream or a bucket, so put the record there "
            "(kinesis put_record or s3 put_object) and draw the pipeline after it")
