// starter: what a file starts from, and what its note says, for a part drawn as a cloud service that has a library (`katta.<cloud>`), by component id.
// Why one table: notes.js and the page's starting code (the web's judge2/lld/templates.js) read it and have no cloud branch of their own, so another cloud
// is new rows here. A component with no row is written about, and started, as the generic part of its kind.
// Why pure and without requires: the frontend bundles this file as it is, with notes.js. test/judge2-lld-notes-cloud.test.js runs what is named here.

// ---- names inside a part --------------------------------------------------------------------------------------------

// Why: several services allow no `_`; a part's stem has only single ones between words, so hyphens keep two stems apart
const hyphen = (min, more) => (stem) => {
  const name = stem.replace(/_/g, '-')
  return name.length < min ? `${name}-${more}` : name
}
// Why camel case: a table name is letters and digits only, and "linkCounts" still reads as the part
const tableName = (stem) => {
  const name = stem.replace(/_+([a-z0-9])/g, (_, c) => c.toUpperCase())
  return name.length < 3 || name === 'tables' ? `${name}Table` : name
}

// What a part's starting file says before the note, when the row writes one of its own
const settings = (about, lines) => ({ about, lines })

// ---- Azure -----------------------------------------------------------------------------------------------------------

const AZURE = 'katta.azure'
// Why one shape for the library's services: `uses` are the imports of the starting line (as Microsoft's quickstart has them), `open` that line for the
// variable v, `rows` the calls of the note with what comes back, `block` lines that only run together, `down` and `slow` what a call raises then.
// `needs`: the [key, value] pairs the settings file must say, besides the name, for the library's calls to work on it (notes.js hasShape)
const azure = (row) => Object.freeze({ module: AZURE, ...row })

// Why these two once: the credential every quickstart passes, and the namespace client a sender and a receiver are both made from
const CREDENTIAL = 'DefaultAzureCredential()'
const BUS = `ServiceBusClient("namespace.servicebus.windows.net", ${CREDENTIAL})`

const CLOUDS = Object.freeze({
  'azure.blob-storage': azure({
    kind: 'Blob Storage container',
    name: hyphen(3, 'files'),
    uses: () => ['BlobServiceClient', 'DefaultAzureCredential'],
    open: (v, name) => `${v} = BlobServiceClient("https://account.blob.core.windows.net", credential=${CREDENTIAL}).get_container_client("${name}")`,
    rows: (v) => [
      [`${v}.upload_blob("a1.txt", b"hello", overwrite=True)`, 'without overwrite=True a second upload raises ResourceExistsError'],
      [`data = ${v}.download_blob("a1.txt").readall()`, 'bytes; a missing blob raises ResourceNotFoundError'],
      [`names = [b.name for b in ${v}.list_blobs(name_starts_with="a")]`, 'a list of str'],
      [`${v}.delete_blob("a1.txt")`, 'a missing blob raises ResourceNotFoundError'],
    ],
    down: ['HttpResponseError'], slow: ['ServiceResponseTimeoutError'],
  }),
  'azure.table-storage': azure({
    kind: 'Table Storage table',
    name: tableName,
    uses: () => ['TableClient', 'DefaultAzureCredential'],
    open: (v, name) => `${v} = TableClient("https://account.table.core.windows.net", "${name}", credential=${CREDENTIAL})`,
    rows: (v) => [
      [`${v}.create_entity({"PartitionKey": "a", "RowKey": "1", "n": 1})`, 'the same two keys again raise ResourceExistsError'],
      [`row = ${v}.get_entity("a", "1")`, 'a dict: row["n"]; a missing one raises ResourceNotFoundError'],
      [`${v}.upsert_entity({"PartitionKey": "a", "RowKey": "1", "n": 2})`, 'adds it, or merges into the one there'],
      [`rows = list(${v}.query_entities("PartitionKey eq 'a'"))`, 'a list of dicts'],
      [`${v}.delete_entity("a", "1")`, 'no error if it is not there'],
    ],
    down: ['HttpResponseError'], slow: ['ServiceResponseTimeoutError'],
    // Why: every entity call names these two keys, so a table with other keys is opened with katta's client instead
    needs: [['name', 'PartitionKey'], ['name', 'RowKey']],
    settings: (self) => settings('the table of this account. Every entity has a PartitionKey and a RowKey.', [
      'tables:', `  ${self.name}:`, '    partition_key: {name: PartitionKey, type: S}', '    sort_key: {name: RowKey, type: S}',
    ]),
    file: (self) => ({
      does: 'the tables and their keys.',
      lines: ['tables:', `  ${self.name}:`, '    partition_key: {name: PartitionKey, type: S}   # Table Storage always has these two keys', '    sort_key: {name: RowKey, type: S}'],
    }),
  }),
  'azure.queue-storage': azure({
    kind: 'Queue Storage queue',
    name: hyphen(3, 'queue'),
    // Why base64 only then: the Functions queue trigger expects it, and a worker would be handed the encoded text
    uses: ({ base64 }) => ['QueueClient', 'DefaultAzureCredential', ...(base64 ? ['TextBase64EncodePolicy'] : [])],
    open: (v, name, { base64 }) => `${v} = QueueClient("https://account.queue.core.windows.net", "${name}", credential=${CREDENTIAL}${base64 ? ', message_encode_policy=TextBase64EncodePolicy()' : ''})`,
    rows: (v) => [
      [`${v}.send_message("hello")`, 'a str; the consumer gets it'],
      [`for m in ${v}.receive_messages(max_messages=1): ${v}.delete_message(m)`, 'only to read it yourself; m.content is the str'],
    ],
    down: ['HttpResponseError'], slow: ['ServiceResponseTimeoutError'],
    // Why the dead_letter line: the Functions host moves a message that failed 5 times to <queue>-poison, and only a declared queue can take it
    settings: (self, { poison }) => settings('queue settings. The visibility timeout must be longer than your slowest handler.', [
      'queues:', `  ${self.name}:`, '    visibility_timeout_seconds: 30',
      ...(poison ? [`    dead_letter: {queue: ${self.name}-poison, max_receive_count: 5}`, `  ${self.name}-poison: {}`] : []),
    ]),
    file: (self) => ({
      does: 'the queues and their rules.',
      lines: ['queues:', `  ${self.name}:`, '    visibility_timeout_seconds: 30     # default 30', '    message_retention_seconds: 345600  # default 4 days',
        `    dead_letter: {queue: ${self.name}-poison, max_receive_count: 5}   # as the Functions host does; default none`, `  ${self.name}-poison: {}`],
    }),
    worker: {
      type: 'QueueMessage',
      lines: ['  msg.content   # the str that was sent', '  msg.dequeue_count   # how often it was handed out', '  Return: the message is deleted. Raise: it comes back after the visibility timeout.'],
    },
    trigger: {
      decorator: (name) => `@app.queue_trigger(arg_name="msg", queue_name="${name}", connection="AzureWebJobsStorage")`,
      param: 'msg: func.QueueMessage',
      lines: ['  msg.get_body().decode()   # the str that was sent', '  msg.dequeue_count   # how often it was handed out',
        '  Return: deleted. Raise: it comes back; after 5 tries it goes to the -poison queue.'],
    },
  }),
  'azure.service-bus': azure({
    kind: 'Service Bus queue',
    uses: () => ['ServiceBusClient', 'ServiceBusMessage', 'DefaultAzureCredential'],
    open: (v, name) => `${v} = ${BUS}.get_queue_sender("${name}")`,
    rows: (v) => [
      [`${v}.send_messages(ServiceBusMessage("hello"))`, 'one message or a list; the consumer gets it'],
    ],
    block: (v, name) => [
      `with ${BUS}.get_queue_receiver("${name}") as receiver:   # only to read it yourself`,
      '    for m in receiver.receive_messages(max_message_count=10, max_wait_time=5):',
      '        receiver.complete_message(m)   # done. Without it the message comes back',
    ],
    down: ['ServiceBusConnectionError'], slow: ['OperationTimeoutError'],
    settings: (self) => settings('the queue of this namespace. The visibility timeout is the lock a receiver holds.', [
      'queues:', `  ${self.name}:`, '    visibility_timeout_seconds: 30',
    ]),
    file: (self) => ({
      does: 'the queues and topics of this namespace.',
      lines: ['queues:', `  ${self.name}:`, '    visibility_timeout_seconds: 30   # the message lock; default 30', '    max_delivery_count: 10           # then it moves to the dead-letter sub-queue',
        '    sessions: false                  # true: every message names a session', 'topics:                              # optional', '  events:', '    subscriptions:', '      billing: {}'],
    }),
    worker: {
      type: 'ServiceBusReceivedMessage',
      lines: ['  str(msg)   # the str that was sent', '  msg.delivery_count, msg.message_id', '  Return: the message is completed. Raise: it comes back.'],
    },
    trigger: {
      decorator: (name) => `@app.service_bus_queue_trigger(arg_name="msg", queue_name="${name}", connection="ServiceBus")`,
      param: 'msg: func.ServiceBusMessage',
      lines: ['  msg.get_body().decode()   # the str that was sent', '  msg.delivery_count, msg.message_id', '  Return: completed. Raise: the message comes back.'],
    },
  }),
  'azure.event-hubs': azure({
    kind: 'event hub',
    uses: () => ['EventHubProducerClient', 'EventData', 'DefaultAzureCredential'],
    open: (v, name) => `${v} = EventHubProducerClient("namespace.servicebus.windows.net", "${name}", ${CREDENTIAL})`,
    rows: (v) => [
      [`${v}.send_event(EventData("hello"), partition_key="a1")`, 'one key stays in one partition, in order'],
    ],
    block: (v) => [
      `batch = ${v}.create_batch(partition_key="a1")   # many events in one call`,
      'batch.add(EventData("hello"))',
      `${v}.send_batch(batch)`,
    ],
    down: ['ConnectError'], slow: ['OperationTimeoutError'],
    worker: {
      type: 'EventData',
      lines: ['  msg.body_as_str()   # the str that was sent', '  msg.partition_key, msg.sequence_number   # the key as bytes',
        '  Return: done. Raise: the same event comes again, and the ones behind it wait.'],
    },
    trigger: {
      decorator: (name) => `@app.event_hub_message_trigger(arg_name="event", event_hub_name="${name}", connection="EventHubs")`,
      param: 'event: func.EventHubEvent',
      lines: ['  event.get_body().decode()   # the str that was sent', '  event.partition_key, event.sequence_number', '  Return: done. Without a retry policy a failed event is passed over.'],
    },
  }),
  'azure.event-grid': azure({
    kind: 'Event Grid topic',
    name: hyphen(3, 'topic'),
    uses: () => ['EventGridPublisherClient', 'EventGridEvent', 'DefaultAzureCredential'],
    open: (v, name) => `${v} = EventGridPublisherClient("https://${name}.westus-1.eventgrid.azure.net/api/events", ${CREDENTIAL})`,
    rows: (v) => [
      [`${v}.send(EventGridEvent(subject="items/a1", event_type="Item.Created", data={"id": "a1"}, data_version="1.0"))`, 'every subscriber gets a copy'],
    ],
    down: ['ServiceRequestError'], slow: ['ServiceResponseTimeoutError'],
    trigger: {
      decorator: () => '@app.event_grid_trigger(arg_name="event")',
      param: 'event: func.EventGridEvent',
      // Why one function for all: a subscription names the app, not a function, so the host allows one Event Grid trigger
      one: 'on_event',
      lines: ['  event.get_json()   # the data that was published', '  event.event_type, event.subject'],
    },
  }),
  'azure.cosmos-db': azure({
    kind: 'Cosmos DB container',
    uses: () => ['CosmosClient', 'DefaultAzureCredential'],
    open: (v, name) => `${v} = CosmosClient("https://account.documents.azure.com:443/", credential=${CREDENTIAL}).get_database_client("db").get_container_client("${name}")`,
    rows: (v) => [
      [`${v}.upsert_item({"id": "a1", "name": "Asha"})`, 'writes it, over an older one; create_item refuses a second'],
      [`item = ${v}.read_item("a1", partition_key="a1")`, 'a dict; a missing one raises CosmosResourceNotFoundError'],
      [`items = list(${v}.query_items("SELECT * FROM c WHERE c.name = @n", parameters=[{"name": "@n", "value": "Asha"}], enable_cross_partition_query=True))`, 'a list of dicts'],
      [`${v}.patch_item("a1", partition_key="a1", patch_operations=[{"op": "set", "path": "/name", "value": "B"}])`, 'changes fields in one step'],
      [`${v}.delete_item("a1", partition_key="a1")`, 'a missing one raises CosmosResourceNotFoundError'],
    ],
    down: ['CosmosHttpResponseError'], slow: ['CosmosHttpResponseError'],
    // Why: a container's items are spread by it; katta's document collections have none
    needs: [['partition_key']],
    settings: (self) => settings('containers and their partition keys.', ['collections:', `  ${self.name}:`, '    partition_key: /id']),
    file: (self) => ({
      does: 'the containers and their keys.',
      lines: ['collections:', `  ${self.name}:`, '    partition_key: /id         # required: the property that spreads the items', '    unique_keys: [[/email]]    # optional: unique within a partition', '    default_ttl: -1            # optional; -1: only items with their own ttl expire'],
    }),
  }),
  'azure.ai-search': azure({
    kind: 'AI Search index',
    name: hyphen(2, 'index'),
    uses: () => ['SearchClient', 'DefaultAzureCredential'],
    open: (v, name) => `${v} = SearchClient("https://account.search.windows.net", "${name}", ${CREDENTIAL})`,
    rows: (v) => [
      [`${v}.upload_documents([{"id": "a1", "name": "Asha"}])`, 'stores documents'],
      [`found = list(${v}.search("asha"))`, 'a list of dicts; new documents are found after about 1 s'],
      [`doc = ${v}.get_document(key="a1")`, 'a dict; a missing one raises ResourceNotFoundError'],
      [`${v}.delete_documents([{"id": "a1"}])`, 'removes by key'],
    ],
    down: ['HttpResponseError'], slow: ['ServiceResponseTimeoutError'],
    // Why: documents are read and deleted by the key field, which katta's indexes do not name
    needs: [['key']],
    settings: (self) => settings('search indexes. `key` names the field that identifies a document.', [
      'indexes:', `  ${self.name}:`, '    key: id', '    fields:', '      id: {type: keyword}', '      name: {type: text}',
    ]),
    file: (self) => ({
      does: 'the indexes and their fields.',
      lines: ['indexes:', `  ${self.name}:`, '    key: id                     # the field that identifies a document', '    suggesters: {sg: [name]}    # optional, for suggest and autocomplete', '    fields:', '      id: {type: keyword}', '      name: {type: text}        # or integer, float, date, boolean, geo_point'],
    }),
  }),
  // A function part: its starting file declares one function per route and feed (the Python v2 programming model)
  'azure.functions': azure({
    kind: 'Azure Functions app',
    app: {
      // Why: a file whose code makes this class is already an app (notes.js hasShape)
      class: 'FunctionApp',
      imports: 'from katta.azure import functions as func',
      setup: 'app = func.FunctionApp(http_auth_level=func.AuthLevel.ANONYMOUS)',
      route: (method, path) => ({ decorator: `@app.route(route="${path.replace(/^\//, '')}", methods=["${method}"])`, param: 'req: func.HttpRequest', returns: 'func.HttpResponse' }),
      // Why: a caller reaches the app but no endpoint is known, and an app with no HTTP trigger would not build
      any: { decorator: '@app.route(route="{*path}")', name: 'any_request', param: 'req: func.HttpRequest', returns: 'func.HttpResponse' },
      httpLines: ['  req.method, req.route_params, req.params', '  req.get_body()   # the request body as bytes; req.get_json() reads JSON',
        '  return func.HttpResponse("text", status_code=200)'],
      // Why an app setting as the time: the scheduler part on the canvas owns it, and a written time would have to match
      timer: { decorator: '@app.timer_trigger(arg_name="timer", schedule="%TIMER_SCHEDULE%")', name: 'on_schedule', param: 'timer: func.TimerRequest' },
      timerLines: ['  timer.past_due   # True when the run is late; the time is in the scheduler\'s file'],
      // Why the scheduler's file needs a real schedule: a timer trigger that no schedule fires does not build
      schedules: (targets) => ['schedules:', ...targets.flatMap((target, i) => [`  nightly${i ? `_${i + 1}` : ''}:`, '    cron: "0 3 * * *"', `    target: ${target}`, '    payload: {job: nightly}'])],
    },
  }),
})

// ---- the calls the page completes -----------------------------------------------------------------------------------

// What each factory method returns, so the page knows a variable's class (scripts/cloud-ops/complete.js writes it into cloud/complete.js)
const MAKES = Object.freeze({
  [AZURE]: Object.freeze({
    'BlobServiceClient.get_container_client': 'ContainerClient', 'BlobServiceClient.get_blob_client': 'BlobClient', 'ContainerClient.get_blob_client': 'BlobClient',
    'BlobClient.acquire_lease': 'BlobLeaseClient', 'ContainerClient.acquire_lease': 'BlobLeaseClient', 'TableServiceClient.get_table_client': 'TableClient',
    'QueueServiceClient.get_queue_client': 'QueueClient', 'ServiceBusClient.get_queue_sender': 'ServiceBusSender', 'ServiceBusClient.get_topic_sender': 'ServiceBusSender',
    'ServiceBusClient.get_queue_receiver': 'ServiceBusReceiver', 'ServiceBusClient.get_subscription_receiver': 'ServiceBusReceiver',
    'CosmosClient.get_database_client': 'DatabaseProxy', 'DatabaseProxy.get_container_client': 'ContainerProxy', 'DatabaseProxy.get_user_client': 'UserProxy',
  }),
})
// Which provider's operation list (cloud/ops/<name>.json) holds the classes of each module
const OPS = Object.freeze({ [AZURE]: 'azure' })

module.exports = { CLOUDS, MAKES, OPS }
