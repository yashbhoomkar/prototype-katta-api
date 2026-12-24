"""Vertex AI Vector Search (`aiplatform_v1`, google-cloud-aiplatform 2.13) over the vector database parts.

An index (the last piece of its name) and a `deployed_index_id` name a collection of a part's file; with one collection
on the canvas every id means it. Upserting, searching, reading and removing are the calls `vector("name")` makes
(parts/vector.py), in its default namespace, so state, cost and time are the same through both. A datapoint's
restricts and numeric_restricts are the vector's metadata. Each query of a request is one search of the part.
"""

from ...errors import PineconeApiException
from ...parts import vector_native  # noqa: F401  (adds what only the cloud clients call to the part)
from .. import common as shared
from . import common, errors, managed

_WHERE = "indexes and their endpoints are the vector part and the collections of its file (.yaml)"
_OPS = {"LESS": "$lt", "LESS_EQUAL": "$lte", "EQUAL": "$eq", "GREATER_EQUAL": "$gte", "GREATER": "$gt",
        "NOT_EQUAL": "$ne"}
_NUMBERS = ("value_int", "value_float", "value_double")

Restriction = managed.proto("Restriction", "namespace allow_list* deny_list*")
NumericRestriction = managed.proto("NumericRestriction", "namespace value_int value_float value_double op")
IndexDatapoint = managed.proto(
    "IndexDatapoint", "datapoint_id feature_vector* sparse_embedding restricts* numeric_restricts* crowding_tag "
    "embedding_metadata", {"restricts": Restriction, "numeric_restricts": NumericRestriction},
    Restriction=Restriction, NumericRestriction=NumericRestriction)
Query = managed.proto("Query", "datapoint neighbor_count per_crowding_attribute_neighbor_count rrf "
                      "approximate_neighbor_count fraction_leaf_nodes_to_search_override",
                      {"datapoint": IndexDatapoint})
FindNeighborsRequest = managed.proto("FindNeighborsRequest", "index_endpoint deployed_index_id queries* "
                                     "return_full_datapoint", {"queries": Query}, Query=Query)
ReadIndexDatapointsRequest = managed.proto("ReadIndexDatapointsRequest", "index_endpoint deployed_index_id ids*")
UpsertDatapointsRequest = managed.proto("UpsertDatapointsRequest", "index datapoints* update_mask",
                                        {"datapoints": IndexDatapoint})
RemoveDatapointsRequest = managed.proto("RemoveDatapointsRequest", "index datapoint_ids*")
TYPES = (IndexDatapoint, FindNeighborsRequest, ReadIndexDatapointsRequest, UpsertDatapointsRequest,
         RemoveDatapointsRequest)

Neighbor = managed.proto("Neighbor", "datapoint distance sparse_distance")
NearestNeighbors = managed.proto("NearestNeighbors", "id neighbors*")
FindNeighborsResponse = managed.proto("FindNeighborsResponse", "nearest_neighbors*")
ReadIndexDatapointsResponse = managed.proto("ReadIndexDatapointsResponse", "datapoints*")
Empty = managed.proto("Empty", "")


def _translate(err):
    """The vector part speaks Pinecone's errors, with HTTP statuses; Google says the same with these classes."""
    if isinstance(err, PineconeApiException):
        cls = {404: errors.NotFound, 503: errors.ServiceUnavailable,
               504: errors.DeadlineExceeded}.get(err.status, errors.InvalidArgument)
        return cls(str(err.reason))
    return managed.translate(err)


def _as(cls, value):
    """A message given as itself or as a dict."""
    return value if isinstance(value, cls) else cls(value)


def _number(restriction):
    for field in _NUMBERS:
        value = getattr(restriction, field)
        if value is not None:
            return int(value) if field == "value_int" else float(value)
    raise errors.InvalidArgument("a numeric restrict needs value_int, value_float or value_double")


def _metadata(point):
    """A datapoint's restricts as the vector's metadata."""
    out = dict(point.embedding_metadata or {})
    for one in point.restricts:
        one = _as(Restriction, one)
        if one.deny_list:
            raise errors.InvalidArgument("deny_list on a stored datapoint is not simulated: put it on the query")
        out[str(one.namespace)] = [str(token) for token in one.allow_list]
    for one in point.numeric_restricts:
        one = _as(NumericRestriction, one)
        out[str(one.namespace)] = _number(one)
    return out


def _filter(point):
    """A query's restricts as the part's metadata filter."""
    terms = []
    for one in point.restricts:
        one = _as(Restriction, one)
        for op, tokens in (("$in", one.allow_list), ("$nin", one.deny_list)):
            if tokens:
                terms.append({str(one.namespace): {op: [str(token) for token in tokens]}})
    for one in point.numeric_restricts:
        one = _as(NumericRestriction, one)
        op = _OPS.get(str(getattr(one.op, "name", one.op)))
        if op is None:
            raise errors.InvalidArgument(f"a numeric restrict of a query needs op, one of {', '.join(_OPS)}")
        # Why $exists: a datapoint without the number never passes, also for NOT_EQUAL
        terms.append({str(one.namespace): {op: _number(one), "$exists": True}})
    return {"$and": terms} if terms else None


def _datapoint(key, values, meta):
    """A stored vector read back as a datapoint."""
    restricts, numbers = [], []
    for name, value in (meta or {}).items():
        if type(value) in (int, float):
            field = "value_int" if type(value) is int else "value_double"
            numbers.append(NumericRestriction(namespace=name, **{field: value}))
        else:
            tokens = value if isinstance(value, list) else [value]
            restricts.append(Restriction(namespace=name, allow_list=[str(t) for t in tokens]))
    return IndexDatapoint(datapoint_id=key, feature_vector=list(values or []), restricts=restricts,
                          numeric_restricts=numbers)


def build(world):
    """{name: module}: the vector clients of `aiplatform_v1` for this world."""

    def holders(parts, name):
        found = [(n, name) for n, part in parts if name in part.collections]
        every = [(n, collection) for n, part in parts for collection in part.collections]
        return found or (every if len(every) == 1 else [])

    find, _, call = shared.road(
        world, "gcp", "vector-database", "index", "vector", holders,
        lambda why, message: (errors.InvalidArgument if why == "duplicate" else errors.NotFound)(message),
        _translate, catch=(managed.ClientError, managed.ReadTimeoutError, managed.EndpointConnectionError,
                           managed.ApiException, PineconeApiException),
        nothing="there is no Google Cloud vector database part on the canvas")

    def run(name, op, *args):
        key = str(name).rsplit("/", 1)[-1]
        found = find(key)
        if found is None:
            raise errors.NotFound(f"Index {name!r} is not found")
        return call(found[0], op, (found[1], "", *args))

    # Why copied out here: the distance in an answer depends on the collection's metric
    metrics = {(n, c): spec[1] for n, part in world.parts_of_kind("vector-database")
               for c, spec in part.collections.items()}

    def metric_of(name):
        return metrics[find(str(name).rsplit("/", 1)[-1])]

    def upsert(self, args):
        points = [_as(IndexDatapoint, p) for p in managed.need(args, "datapoints")]
        for p in points:
            if p.sparse_embedding is not None or p.crowding_tag is not None:
                raise errors.InvalidArgument("sparse embeddings and crowding tags are not simulated")
        run(managed.need(args, "index"), "upsert",
            [(p.datapoint_id, [float(v) for v in p.feature_vector], _metadata(p)) for p in points])
        return Empty()

    def remove(self, args):
        run(managed.need(args, "index"), "delete", [str(i) for i in managed.need(args, "datapoint_ids")], False, None)
        return Empty()

    def find_neighbors(self, args):
        name = managed.need(args, "deployed_index_id")
        full = bool(args.get("return_full_datapoint"))
        answers = []
        for query in managed.need(args, "queries"):
            query = _as(Query, query)
            if query.datapoint is None:
                raise errors.InvalidArgument("each query needs a datapoint")
            if query.rrf is not None or query.datapoint.sparse_embedding is not None:
                raise errors.InvalidArgument("hybrid (sparse) queries are not simulated")
            point = _as(IndexDatapoint, query.datapoint)
            vector = [float(v) for v in point.feature_vector] or None
            matches = run(name, "query", vector, None if vector else point.datapoint_id or None,
                          query.neighbor_count or 10, _filter(point), full, full)
            metric = metric_of(name)
            neighbors = []
            for m in matches:
                # Why: cosine is answered as a distance (1 - similarity); dot product and squared L2 as they are
                distance = 1 - m["score"] if metric == "cosine" else m["score"]
                stored = _datapoint(m["id"], m.get("values"), m.get("metadata"))
                neighbors.append(Neighbor(datapoint=stored, distance=distance))
            answers.append(NearestNeighbors(id=point.datapoint_id or "", neighbors=neighbors))
        return FindNeighborsResponse(nearest_neighbors=answers)

    def read(self, args):
        found = run(managed.need(args, "deployed_index_id"), "fetch", [str(i) for i in managed.need(args, "ids")])
        return ReadIndexDatapointsResponse(datapoints=[_datapoint(k, v["values"], v["metadata"])
                                                       for k, v in found.items()])

    class IndexServiceClient(managed.Client):
        """aiplatform_v1.IndexServiceClient."""

        __slots__ = ()

        index_path = staticmethod(lambda project, location, index:
                                  f"projects/{project}/locations/{location}/indexes/{index}")

    class MatchServiceClient(managed.Client):
        """aiplatform_v1.MatchServiceClient."""

        __slots__ = ()

    class IndexEndpointServiceClient(managed.Client):
        """aiplatform_v1.IndexEndpointServiceClient: endpoints are set up outside a handler."""

        __slots__ = ()

        index_endpoint_path = staticmethod(lambda project, location, index_endpoint:
                                           f"projects/{project}/locations/{location}/indexEndpoints/{index_endpoint}")

    MatchServiceClient.index_endpoint_path = IndexEndpointServiceClient.__dict__["index_endpoint_path"]
    managed.methods(IndexServiceClient, {"upsert_datapoints": ("~index ~datapoints ~update_mask", upsert),
                                         "remove_datapoints": ("~index ~datapoint_ids", remove)})
    managed.methods(MatchServiceClient, {
        "find_neighbors": ("~index_endpoint ~deployed_index_id ~queries ~return_full_datapoint", find_neighbors),
        "read_index_datapoints": ("~index_endpoint ~deployed_index_id ~ids", read)})
    common_ops = "cancel_operation delete_operation get_iam_policy get_location get_operation list_locations " \
                 "list_operations set_iam_policy test_iam_permissions wait_operation"
    shared.management(IndexServiceClient, common_ops + " create_index delete_index get_index list_indexes update_index",
                      _WHERE)
    shared.management(MatchServiceClient, common_ops, _WHERE)
    shared.management(IndexEndpointServiceClient, common_ops + " create_index_endpoint delete_index_endpoint "
                      "deploy_index get_index_endpoint list_index_endpoints mutate_deployed_index undeploy_index "
                      "update_index_endpoint", _WHERE)
    return {"aiplatform_v1": common.namespace("aiplatform_v1", {
        "IndexServiceClient": IndexServiceClient, "MatchServiceClient": MatchServiceClient,
        "IndexEndpointServiceClient": IndexEndpointServiceClient, **{cls.__name__: cls for cls in TYPES}})}
