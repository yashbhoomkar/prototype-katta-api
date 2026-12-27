"""The names the static check and the runtime guards agree on, in one place.

Why one file: the static check (before running) and the runtime guards (getattr, import) must refuse the same
things; if they had separate lists, a name fixed in one would stay open in the other.
"""

from ..errors import PUBLIC_ERRORS

# Why an allow-list of dunder attributes instead of a block-list: nearly every escape from a Python sandbox goes
# through a dunder (`__class__`, `__mro__`, `__subclasses__`, `__globals__`, `__builtins__`, `__import__`,
# `__code__`, `__closure__`, `__dict__`, `__getattribute__`, `__reduce__`, ...). Refusing all of them by default
# and naming the few that ordinary code needs means a dunder nobody thought of is refused, not allowed.
# `__class__` is deliberately NOT here: `().__class__` is the first step of the classic `__subclasses__` walk;
# `type(x)` and `type(x).__name__` do the same job.
ALLOWED_DUNDER_ATTRS = frozenset({
    "__init__", "__new__", "__post_init__",            # super().__init__(...) and singletons
    "__name__", "__qualname__", "__doc__",             # labels only (strings)
    "__eq__", "__ne__", "__lt__", "__le__", "__gt__", "__ge__", "__hash__",   # super().__eq__ in own classes
    "__repr__", "__str__", "__len__", "__iter__", "__next__", "__contains__",
    "__getitem__", "__setitem__", "__delitem__", "__call__", "__bool__",
})

# Why these bare names: `__name__` is read by the `if __name__ == "__main__"` idiom; `__slots__`, `__all__`,
# `__match_args__` are assigned in class and module bodies and cannot reach anything.
ALLOWED_DUNDER_NAMES = frozenset({"__name__", "__slots__", "__all__", "__match_args__", "__doc__"})

# Why a block-list of non-dunder attributes: these are plain names (no underscores) that hand out frames, code
# objects or traceback links, from which `f_globals` / `f_back` reach the runtime's own namespaces
# (`gen.gi_frame.f_back.f_globals`). A dunder rule alone would not stop them.
FRAME_ATTRS = frozenset({
    "gi_frame", "gi_code", "gi_yieldfrom", "gi_suspended",
    "cr_frame", "cr_code", "cr_await", "cr_origin",
    "ag_frame", "ag_code", "ag_await",
    "f_globals", "f_locals", "f_builtins", "f_back", "f_code", "f_trace", "f_trace_lines", "f_trace_opcodes",
    "tb_frame", "tb_next", "tb_lasti",
    "co_code", "co_consts", "co_names", "co_varnames", "co_filename",
    "func_globals", "func_code", "func_closure",
    # Why `mro`: `type.mro()` is another way to list base classes.
    "mro",
})

# Why these names are refused by the static check even though the restricted builtins also lack them: the reader
# gets a clear message with file and line at build time, instead of a NameError at run time.
BANNED_NAMES = {
    "eval": "runs text as code",
    "exec": "runs text as code",
    "compile": "builds code objects",
    "open": "reads and writes files",
    "__import__": "imports any module",
    "globals": "exposes the module's namespace",
    "locals": "exposes the local namespace",
    "vars": "exposes the namespace of any object",
    "breakpoint": "starts a debugger",
    "input": "reads from the terminal",
    "help": "starts an interactive session",
    "exit": "stops the process",
    "quit": "stops the process",
    "BaseException": "catching or raising it could swallow the sandbox's limit errors",
    "SystemExit": "stops the process",
    "KeyboardInterrupt": "is how the runner stops a request",
    "GeneratorExit": "catching it could swallow the sandbox's limit errors",
}

# Why defining these is refused: `__exit__` / `__aexit__` returning True swallows every exception inside a `with`,
# including the time and memory limit errors (a loop `while True: with Swallow(): while True: pass` would then
# never end). `__del__` runs at garbage-collection time, outside any request, so its loop would have no limit.
BANNED_DEF_NAMES = {
    "__exit__": "a context manager that can swallow errors could hide a time or memory limit",
    "__aexit__": "a context manager that can swallow errors could hide a time or memory limit",
    "__del__": "it would run at garbage-collection time, outside the request's limits",
}

# Why a message per blocked module: "not allowed" alone teaches nothing; the reader should learn what the real
# module would have let their code do, and what to use instead. (A module in neither table gets the generic
# "not on the allow list" message with the list of allowed modules.)
BLOCKED_MODULES = {
    "os": "reads files and the environment",
    "sys": "reaches the interpreter's internals",
    "subprocess": "starts other programs",
    "socket": "opens network connections; use the katta clients (http, sql, redis, ...) instead",
    "importlib": "imports modules by name, bypassing the allow list",
    "ctypes": "calls native code",
    "gc": "lists every object in the process, including the runtime's",
    "inspect": "reads frames and source of the runtime",
    "builtins": "exposes the unrestricted builtins",
    "js": "is the browser or Node host itself",
    "pyodide": "is the Pyodide host itself",
    "pyodide_js": "is the Pyodide host itself",
    "micropip": "installs packages",
    "threading": "starts threads, which the simulated world does not have",
    "multiprocessing": "starts processes",
    "io": "opens files and streams",
    "pathlib": "reads and writes files",
    "shutil": "reads and writes files",
    "tempfile": "reads and writes files",
    "pickle": "builds objects from bytes, which can run code",
    "marshal": "builds code objects from bytes",
    "traceback": "reads frames",
    "types": "builds functions and code objects",
    "weakref": "runs callbacks outside the request's limits",
    "asyncio": "runs an event loop, which the simulated world does not have",
    "urllib.request": "opens network connections; use the katta http client instead",
    "urllib.error": "belongs to urllib.request, which is not available",
    "urllib.robotparser": "opens network connections",
    "http": "opens network connections; use the katta http client instead",
    "requests": "opens network connections; use the katta http client instead",
    "katta": "keeps its internals private; only `from katta import <public name>` is allowed",
    "logging": "writes to handlers outside the sandbox; use print",
}

# Why these names (and only these): `import katta` is the reader's door to the platform (24-FORMATS.md: `from katta
# import APIRouter, HTTPException, http, sql, redis, ...`). The door holds only names the reader is meant to use. L4
# adds the clients `sql`, `redis`, `kv`, `docs`, `cql`, `blob` and `search` and the error classes of psycopg and redis-py (errors.py); L6 adds the front-door
# names (APIRouter, HTTPException, ...). The real runtime package is never handed out: the reader gets a facade
# holding just these names, so `katta.clock`, `katta.world` or `katta.sandbox` cannot be reached.
# L4c adds `queue`, `topic` and `stream` (24 sections 8.3, 9.3, 10.3).
PUBLIC_CLIENTS = frozenset({"sql", "redis", "kv", "docs", "cql", "blob", "search", "queue", "topic", "stream"})
# Why helpers beside the clients: the real libraries hand the reader a few values with the client (boto3's Key and Attr
# condition builders, bson's ObjectId, pymongo's ReturnDocument and sort directions); like the clients they are bound
# per world by `Sandbox.bind_public`, so the static check and the facade read one list.
# Why TopicPartition and OffsetAndMetadata: kafka-python's consumer takes them in seek, position and commit (24 10.3).
PUBLIC_HELPERS = frozenset({"Key", "Attr", "ObjectId", "ReturnDocument", "ASCENDING", "DESCENDING", "TopicPartition",
                            "OffsetAndMetadata"})
PUBLIC_NAMES = PUBLIC_CLIENTS | PUBLIC_HELPERS | frozenset(PUBLIC_ERRORS)

# Why appended (L4d): the outbound HTTP client `http` and the `httpx` namespace that holds its exception classes
# (24-FORMATS.md 14.4, 20.3). httpx's names clash with other libraries' (ReadTimeout, RequestError, ...), so they are
# reached as `httpx.ReadTimeout`, never as bare names at the katta door.
PUBLIC_CLIENTS = PUBLIC_CLIENTS | {"http"}
PUBLIC_HELPERS = PUBLIC_HELPERS | {"httpx"}
PUBLIC_NAMES = PUBLIC_NAMES | {"http", "httpx"}
BLOCKED_MODULES["httpx"] = "is the network library itself; use `from katta import http, httpx` instead"

# L16b: the clients of the managed services
PUBLIC_CLIENTS = PUBLIC_CLIENTS | {"realtime", "notify", "workflow"}
PUBLIC_NAMES = PUBLIC_NAMES | {"realtime", "notify", "workflow"}
PUBLIC_CLIENTS = PUBLIC_CLIENTS | {"vector"}
PUBLIC_NAMES = PUBLIC_NAMES | {"vector"}
PUBLIC_CLIENTS = PUBLIC_CLIENTS | {"timeseries"}
PUBLIC_HELPERS = PUBLIC_HELPERS | {"Point"}
# Why (S33 F1): pymongo's ReadPreference and cassandra-driver's ConsistencyLevel and SimpleStatement, how a design asks
# for a copy that may be behind or for more copies
PUBLIC_HELPERS = PUBLIC_HELPERS | {"ReadPreference", "ConsistencyLevel", "SimpleStatement", "BatchStatement", "BatchType"}
PUBLIC_NAMES = PUBLIC_NAMES | {"ReadPreference", "ConsistencyLevel", "SimpleStatement", "BatchStatement", "BatchType"}
PUBLIC_NAMES = PUBLIC_NAMES | {"timeseries", "Point"}
PUBLIC_CLIENTS = PUBLIC_CLIENTS | {"graph"}
PUBLIC_NAMES = PUBLIC_NAMES | {"graph"}
PUBLIC_CLIENTS = PUBLIC_CLIENTS | {"files"}
PUBLIC_NAMES = PUBLIC_NAMES | {"files"}
PUBLIC_CLIENTS = PUBLIC_CLIENTS | {"identity"}
PUBLIC_NAMES = PUBLIC_NAMES | {"identity"}
PUBLIC_CLIENTS = PUBLIC_CLIENTS | {"secrets_manager"}
PUBLIC_NAMES = PUBLIC_NAMES | {"secrets_manager"}
PUBLIC_CLIENTS = PUBLIC_CLIENTS | {"ml_model"}
PUBLIC_NAMES = PUBLIC_NAMES | {"ml_model"}
PUBLIC_CLIENTS = PUBLIC_CLIENTS | {"monitoring"}
PUBLIC_NAMES = PUBLIC_NAMES | {"monitoring"}
PUBLIC_CLIENTS = PUBLIC_CLIENTS | {"warehouse"}
PUBLIC_NAMES = PUBLIC_NAMES | {"warehouse"}
PUBLIC_CLIENTS = PUBLIC_CLIENTS | {"coordination"}
PUBLIC_NAMES = PUBLIC_NAMES | {"coordination"}

# Why appended (L6): the FastAPI subset a server file imports (24-FORMATS.md 14.1, 14.2): `from katta import APIRouter,
# BaseModel, Field, HTTPException, Request, Response, JSONResponse, RedirectResponse`. They are classes, bound per world
# like the clients (World._FRONT_NAMES), so this list and the facade cannot drift apart. main.py's own `app` and
# `enter` are deliberately NOT here: main.py is read-only and is not run as reader code (frontdoor/mainpy.py), and a
# reader who could call `enter` could skip the design.
FRONT_NAMES = frozenset({"APIRouter", "BaseModel", "Field", "HTTPException", "Request", "Response", "JSONResponse",
                         "RedirectResponse"})
# Why: pymongo's request classes of bulk_write
PUBLIC_HELPERS = PUBLIC_HELPERS | {"InsertOne", "UpdateOne", "UpdateMany", "ReplaceOne", "DeleteOne", "DeleteMany"}
PUBLIC_NAMES = PUBLIC_NAMES | {"InsertOne", "UpdateOne", "UpdateMany", "ReplaceOne", "DeleteOne", "DeleteMany"}

PUBLIC_HELPERS = PUBLIC_HELPERS | FRONT_NAMES
PUBLIC_NAMES = PUBLIC_NAMES | FRONT_NAMES

# Why appended (cloud libraries, 23 section 13): `from katta.azure import ...`, the only way in. The names are listed
# here so a wrong one is refused before anything runs; a test holds this list to what katta/cloud/azure builds. They
# are not in the allowed modules' list: a design that names no cloud library sees the same messages as before.
CLOUD_MODULES = {"katta.azure": frozenset((
    "AzureError HttpResponseError ResourceExistsError ResourceNotFoundError ResourceModifiedError "
    "ResourceNotModifiedError ClientAuthenticationError ServiceRequestError ServiceResponseError "
    "ServiceRequestTimeoutError ServiceResponseTimeoutError MatchConditions DefaultAzureCredential "
    "AzureNamedKeyCredential AzureSasCredential BlobServiceClient ContainerClient BlobClient BlobLeaseClient "
    "BlobType BlockState StandardBlobTier PremiumPageBlobTier ContentSettings BlobBlock BlobProperties "
    "ContainerProperties BlobPrefix PageRange FilteredBlob UserDelegationKey StorageStreamDownloader "
    "DelimitedTextDialect DelimitedJsonDialect BlobQueryReader BlobSasPermissions ContainerSasPermissions "
    "generate_blob_sas generate_container_sas PartialBatchErrorException TableServiceClient TableClient EdmType "
    "EntityProperty UpdateMode TransactionOperation TableEntity TableItem TableTransactionError "
    "QueueClient QueueServiceClient QueueMessage QueueProperties TextBase64EncodePolicy TextBase64DecodePolicy "
    "BinaryBase64EncodePolicy BinaryBase64DecodePolicy ServiceBusClient ServiceBusSender ServiceBusReceiver "
    "ServiceBusAdministrationClient ServiceBusMessage ServiceBusMessageBatch ServiceBusReceivedMessage "
    "ServiceBusReceiveMode ServiceBusSubQueue ServiceBusMessageState ServiceBusSessionFilter NEXT_AVAILABLE_SESSION "
    "ServiceBusSession AutoLockRenewer ServiceBusError ServiceBusConnectionError ServiceBusAuthenticationError "
    "ServiceBusAuthorizationError MessageSizeExceededError MessageLockLostError SessionLockLostError "
    "MessageNotFoundError MessagingEntityNotFoundError MessagingEntityDisabledError "
    "MessagingEntityAlreadyExistsError ServiceBusQuotaExceededError ServiceBusServerBusyError "
    "ServiceBusCommunicationError SessionCannotBeLockedError AutoLockRenewFailed AutoLockRenewTimeout "
    "MessageAlreadySettled OperationTimeoutError EventHubError ClientClosedError ConnectionLostError ConnectError "
    "AuthenticationError EventDataError EventDataSendError EventHubProducerClient EventHubConsumerClient EventData "
    "EventDataBatch PartitionContext CheckpointStore BlobCheckpointStore CloseReason CloudEvent EventGridEvent "
    "EventGridPublisherClient EventGridConsumerClient BrokerProperties ReceiveDetails FailedLockToken "
    "AcknowledgeResult ReleaseResult RejectResult RenewLocksResult ReleaseDelay AzureKeyCredential "
    "functions FunctionApp Blueprint AuthLevel HttpMethod Cardinality HttpRequest HttpResponse Out Context "
    "TimerRequest KafkaEvent InputStream "
    "CosmosClient DatabaseProxy ContainerProxy ScriptsProxy UserProxy PartitionKey NonePartitionKeyValue "
    "NullPartitionKeyValue CosmosDict CosmosList CosmosItemPaged exceptions CosmosHttpResponseError "
    "CosmosResourceNotFoundError CosmosResourceExistsError CosmosAccessConditionFailedError CosmosBatchOperationError "
    "CosmosClientTimeoutError "
    "SearchClient SearchIndexClient SearchIndexerClient QueryType SearchMode AutocompleteMode IndexActionType "
    "RequestEntityTooLargeError VectorizedQuery VectorizableTextQuery IndexingResult AutocompleteItem SuggestResult "
    "LookupDocument IndexAction IndexDocumentsBatch AnalyzeTextOptions AnalyzedTokenInfo AnalyzeResult "
    "SearchItemPaged "
    "SecretClient KeyClient CryptographyClient CertificateClient SecretProperties KeyVaultSecret KeyProperties "
    "KeyVaultKey EncryptionAlgorithm KeyWrapAlgorithm SignatureAlgorithm EncryptResult DecryptResult WrapResult "
    "UnwrapResult SignResult VerifyResult "
    "OpenAI AzureOpenAI ChatCompletionsClient EmbeddingsClient ImageEmbeddingsClient AIProjectClient "
    "SystemMessage UserMessage AssistantMessage DeveloperMessage OpenAIError APIError APIConnectionError "
    "APITimeoutError APIStatusError BadRequestError NotFoundError RateLimitError "
    "WebPubSubServiceClient WebPubSubGroupMember "
    "EmailClient SmsClient SmsSendResult ChatClient ChatThreadClient CommunicationIdentityClient "
    "LogsIngestionClient LogsQueryClient LogsQueryStatus LogsTableRow LogsTable LogsQueryResult LogsQueryError "
    "LogsBatchQuery "
    "KustoConnectionStringBuilder KustoClient KustoStreamingIngestClient QueuedIngestClient KustoServiceError "
    "KustoResultColumn KustoResultRow KustoResultTable KustoResponseDataSet "
    "pyodbc "
    "ShareServiceClient ShareClient ShareDirectoryClient ShareFileClient ShareLeaseClient ShareProperties "
    "FileProperties DirectoryProperties StorageStreamDownloader "
    "LogicManagementClient WorkflowRun WorkflowRunAction "
).split())}
# Why the module names: Google's docs import modules (`from google.cloud import storage`), not classes
CLOUD_MODULES["katta.gcp"] = frozenset((
    "storage pubsub_v1 tasks_v2 scheduler_v1 eventarc_publishing_v1 eventarc_v1 functions_v2 functions_framework "
    "flask CloudEvent futures exceptions retry timestamp_pb2 duration_pb2 TimeoutError auth service_account "
    "compute_engine firestore firestore_v1 base_query field_path vector base_vector_query "
    "bigtable data row_filters row_set column_family read_modify_write_rules "
    "spanner spanner_v1 param_types batch_v1 compute_v1 discoveryengine_v1 "
    "secretmanager secretmanager_v1 kms kms_v1 bigquery firebase_admin messaging executions_v1 workflows_v1 genai aiplatform_v1 logging monitoring_v3 trace_v1 trace_v2 "
).split())
# Why both: the Spanner docs write `from google.cloud import spanner` and `from google.cloud.spanner_v1 import ...`
_SPANNER_NAMES = ("Client KeySet KeyRange COMMIT_TIMESTAMP param_types JsonObject FixedSizePool BurstyPool "
                  "PingingPool TransactionPingingPool")
_PARAM_TYPES = ("STRING BYTES BOOL INT64 FLOAT64 FLOAT32 DATE TIMESTAMP NUMERIC JSON UUID PG_NUMERIC PG_JSONB PG_OID "
                "INTERVAL Array Struct StructField")
# Why modules of their own: the Firestore docs import these names from the SDK's modules of the same names
_SECRET_NAMES = "SecretManagerServiceClient SecretPayload Secret SecretVersion AccessSecretVersionResponse"
_KMS_NAMES = ("KeyManagementServiceClient EncryptResponse DecryptResponse RawEncryptResponse RawDecryptResponse "
              "MacSignResponse MacVerifyResponse AsymmetricSignResponse GenerateRandomBytesResponse Digest")
_BIGQUERY_NAMES = ("Client ScalarQueryParameter ArrayQueryParameter QueryJobConfig LoadJobConfig SchemaField "
                   "DatasetReference TableReference Table WriteDisposition Row QueryJob LoadJob")
for _module, _names in (("compute_v1", "UrlMapsClient CacheInvalidationRule"),
                        ("firebase_admin", "initialize_app get_app delete_app App credentials exceptions messaging auth"),
                        ("executions_v1", "ExecutionsClient Execution"), ("workflows_v1", "WorkflowsClient"),
                        ("genai", "Client types errors"), ("aiplatform_v1", "PredictionServiceClient IndexServiceClient MatchServiceClient "
                                          "IndexEndpointServiceClient IndexDatapoint FindNeighborsRequest "
                                          "ReadIndexDatapointsRequest UpsertDatapointsRequest RemoveDatapointsRequest"),
                        ("logging", "Client Logger DESCENDING ASCENDING"),
                        ("monitoring_v3", "MetricServiceClient QueryServiceClient AlertPolicyServiceClient "
                                          "NotificationChannelServiceClient SnoozeServiceClient UptimeCheckServiceClient "
                                          "TimeSeries Point TimeInterval TypedValue Aggregation ListTimeSeriesRequest"),
                        ("trace_v1", "TraceServiceClient Trace TraceSpan Traces"), ("trace_v2", "TraceServiceClient Span"),
                        ("bigquery", _BIGQUERY_NAMES), ("kms", _KMS_NAMES), ("kms_v1", _KMS_NAMES), ("secretmanager", _SECRET_NAMES), ("secretmanager_v1", _SECRET_NAMES),
                        ("spanner", _SPANNER_NAMES), ("spanner_v1", _SPANNER_NAMES), ("param_types", _PARAM_TYPES),
                        ("batch_v1", "BatchServiceClient Job TaskGroup TaskSpec ComputeResource Environment Volume NFS GCS "
                                     "ServiceAccount JobNotification Task LifecyclePolicy StatusEvent CreateJobRequest "
                                     "GetJobRequest DeleteJobRequest CancelJobRequest ListJobsRequest ListTasksRequest "
                                     "GetTaskRequest Runnable AllocationPolicy LogsPolicy JobStatus TaskStatus"),
                        ("discoveryengine_v1", "SearchServiceClient DocumentServiceClient CompletionServiceClient "
                                               "UserEventServiceClient ConversationalSearchServiceClient "
                                               "RecommendationServiceClient DataStoreServiceClient EngineServiceClient "
                                               "SearchRequest Document UserEvent SearchInfo DocumentInfo PageInfo "
                                               "CompletionInfo TransactionInfo UserInfo ImportDocumentsRequest "
                                               "ImportUserEventsRequest PurgeDocumentsRequest PurgeUserEventsRequest "
                                               "CompleteQueryRequest AdvancedCompleteQueryRequest GetDocumentRequest "
                                               "DeleteDocumentRequest ListDocumentsRequest CreateDocumentRequest "
                                               "UpdateDocumentRequest WriteUserEventRequest CollectUserEventRequest"),
                        ("base_query", "FieldFilter And Or BaseCompositeFilter"), ("field_path", "FieldPath"),
                        ("vector", "Vector"), ("base_vector_query", "DistanceMeasure"),
                        ("data", "BigtableDataClient SetCell DeleteRangeFromColumn DeleteAllFromFamily DeleteAllFromRow "
                                 "AddToCell RowMutationEntry ReadRowsQuery RowRange Row Cell IncrementRule "
                                 "AppendValueRule MutationsExceptionGroup FailedMutationEntryError row_filters "
                                 "read_modify_write_rules Table"),
                        ("row_filters", "PassAllFilter BlockAllFilter SinkFilter RowKeyRegexFilter RowSampleFilter "
                                        "FamilyNameRegexFilter ColumnQualifierRegexFilter ValueRegexFilter "
                                        "ExactValueFilter ValueRangeFilter CellsRowOffsetFilter CellsRowLimitFilter "
                                        "CellsColumnLimitFilter StripValueTransformerFilter ApplyLabelFilter "
                                        "RowFilterChain RowFilterUnion RowFilter TimestampRange TimestampRangeFilter "
                                        "ColumnRangeFilter ConditionalRowFilter"),
                        ("row_set", "RowSet RowRange"),
                        ("column_family", "ColumnFamily MaxVersionsGCRule MaxAgeGCRule GCRuleUnion "
                                          "GCRuleIntersection")):
    CLOUD_MODULES[f"katta.gcp.{_module}"] = frozenset(_names.split())
# Why a module of its own: `from google.api_core.exceptions import NotFound` is how much code takes one error
CLOUD_MODULES["katta.gcp.exceptions"] = frozenset((
    "GoogleAPIError GoogleAPICallError RetryError Redirection MovedPermanently NotModified TemporaryRedirect "
    "ResumeIncomplete ClientError BadRequest InvalidArgument FailedPrecondition OutOfRange Unauthorized "
    "Unauthenticated Forbidden PermissionDenied NotFound MethodNotAllowed Conflict AlreadyExists Aborted "
    "LengthRequired PreconditionFailed RequestRangeNotSatisfiable TooManyRequests ResourceExhausted Cancelled "
    "ServerError InternalServerError Unknown DataLoss MethodNotImplemented BadGateway ServiceUnavailable "
    "GatewayTimeout DeadlineExceeded "
).split())
# Why a message of its own: copied code starts with the real imports
BLOCKED_MODULES["google"] = ("is the real Google SDK; write `from katta.gcp import ...` instead (the same module "
                             "names, and no credentials)")
# Why: what a Cloud Run functions file imports beside the SDKs
for _module, _words in (("functions_framework", "functions_framework"), ("flask", "flask"),
                        ("firebase_admin", "firebase_admin")):
    BLOCKED_MODULES[_module] = f"is the real library; write `from katta.gcp import {_words}` instead"
BLOCKED_MODULES["cloudevents"] = "is the real library; write `from katta.gcp import CloudEvent` instead"
# Why apart: Azure Functions' code says `import azure.functions as func`, and the line to write instead differs
BLOCKED_MODULES["azure.functions"] = ("is the real Azure SDK; write `from katta.azure import functions as func` "
                                      "instead")
BLOCKED_MODULES["azure"] = ("is the real Azure SDK; write `from katta.azure import ...` instead (the same class names, "
                            "and no credentials)")

# Why apart: `from katta.aws import boto3` stands for `import boto3`; `botocore` holds the exceptions and Config, and
# the other names stand for the imports from boto3's and botocore's submodules
CLOUD_MODULES["katta.aws"] = frozenset((
    "boto3 botocore Config Key Attr Binary TypeSerializer TypeDeserializer TransferConfig BotoCoreError ClientError "
    "ParamValidationError ReadTimeoutError EndpointConnectionError NoCredentialsError NoRegionError "
    "ConnectTimeoutError WaiterError UnknownServiceError OperationNotPageableError UnknownClientMethodError "
    "PaginationError "
).split())
for _module in ("boto3", "botocore"):
    BLOCKED_MODULES[_module] = "is the real AWS SDK; write `from katta.aws import ...` instead (boto3, botocore, and no credentials)"
