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

// ---- AWS -------------------------------------------------------------------------------------------------------------

// Why the client and not the generic one: a reader coming from boto3's docs writes `boto3.client("s3")` and names the bucket on each call; the generic
// `blob("name")` of the same part stays in the note's "Also works" line
const AWS = 'katta.aws'
const aws = (row) => Object.freeze({ module: AWS, ...row })

const AWS_ROWS = Object.freeze({
  'aws.s3': aws({
    kind: 'S3 bucket',
    name: hyphen(3, 'files'),
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("s3")`,
    rows: (v, name) => [
      [`${v}.put_object(Bucket="${name}", Key="a1.txt", Body=b"hello")`, 'writes it, over an older one'],
      [`data = ${v}.get_object(Bucket="${name}", Key="a1.txt")["Body"].read()`, 'bytes; a missing key raises ClientError (NoSuchKey)'],
      [`names = [o["Key"] for o in ${v}.list_objects_v2(Bucket="${name}", Prefix="a").get("Contents", [])]`, 'a list of str'],
      [`${v}.delete_object(Bucket="${name}", Key="a1.txt")`, 'a missing key is not an error'],
    ],
    down: ['ClientError'], slow: ['ReadTimeoutError'],
  }),
  // Why the resource: boto3's DynamoDB examples open a Table from it and pass plain values; `kv("name")` stays in the "Also works" line
  'aws.dynamodb': aws({
    kind: 'DynamoDB table',
    // Why: a table name is at least 3 characters
    name: (stem) => (stem.length < 3 ? `${stem}_table` : stem),
    uses: () => ['boto3'],
    open: (v, name) => `${v} = boto3.resource("dynamodb").Table("${name}")`,
    rows: (v) => [
      [`${v}.put_item(Item={"id": "a1", "n": 1}, ConditionExpression="attribute_not_exists(id)")`, 'writes only a new item, else ClientError (ConditionalCheckFailedException)'],
      [`item = ${v}.get_item(Key={"id": "a1"}).get("Item")`, 'a dict, or None; numbers are Decimal'],
      [`${v}.update_item(Key={"id": "a1"}, UpdateExpression="ADD n :one", ExpressionAttributeValues={":one": 1})`, 'adds in one step'],
      [`${v}.delete_item(Key={"id": "a1"})`, 'a missing item is not an error'],
    ],
    down: ['ClientError'], slow: ['ReadTimeoutError'],
  }),
  // Why the resource here too: a Queue object with send_message and receive_messages is what boto3's SQS guide shows
  'aws.sqs': aws({
    kind: 'SQS queue',
    name: hyphen(3, 'queue'),
    uses: () => ['boto3'],
    // Why by URL: it sends no request, so a queue that is down fails at the call, not while the file is loading
    open: (v, name) => `${v} = boto3.resource("sqs").Queue("https://sqs.us-east-1.amazonaws.com/000000000000/${name}")`,
    rows: (v) => [
      [`${v}.send_message(MessageBody="hello")`, 'a dict with "MessageId"'],
      [`messages = ${v}.receive_messages(MaxNumberOfMessages=10, WaitTimeSeconds=5)`, 'a list, empty when nothing is waiting'],
    ],
    block: (v) => [`for message in ${v}.receive_messages(WaitTimeSeconds=5):`, '    message.body', '    message.delete()'],
    // Why another class for down: a queue that is down refuses the connection, as queue() does
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
  // Why the Topic object: it takes the ARN once and sends no request until a publish
  'aws.sns': aws({
    kind: 'SNS topic',
    // Why as it is: SNS takes a topic name of one letter
    name: (stem) => stem,
    uses: () => ['boto3'],
    open: (v, name) => `${v} = boto3.resource("sns").Topic("arn:aws:sns:us-east-1:000000000000:${name}")`,
    rows: (v) => [
      [`${v}.publish(Message="hello")`, 'a dict with "MessageId"; every subscription gets a copy (a queue gets the message body itself, raw delivery, no SNS envelope)'],
      [`${v}.publish_batch(PublishBatchRequestEntries=[{"Id": "1", "Message": "hello"}])`, 'at most 10, with "Successful" and "Failed" lists'],
    ],
    // Why another class for down: a topic that is down refuses the connection, as topic() does
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
  // Why the client: EventBridge has no boto3 resource, and the bus is named on each entry
  'aws.eventbridge': aws({
    kind: 'EventBridge event bus',
    name: (stem) => stem,
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("events")`,
    rows: (v, name) => [
      [`${v}.put_events(Entries=[{"Source": "app", "DetailType": "ItemCreated", "Detail": '{"id": "a1"}', "EventBusName": "${name}"}])`,
        'a dict with "FailedEntryCount" and "Entries"; a failed entry does not raise'],
    ],
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
  // Why only reads and State: the file says when a schedule fires and whom it calls
  'aws.eventbridge-scheduler': aws({
    kind: 'EventBridge Scheduler',
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("scheduler")`,
    rows: (v) => [
      [`s = ${v}.get_schedule(Name="nightly")`, 'a dict with "State", "ScheduleExpression" and "Target"'],
      [`names = [s["Name"] for s in ${v}.list_schedules()["Schedules"]]`, 'the schedules of the file'],
      [`${v}.delete_schedule(Name="nightly")`, 'it runs no more; new ones are declared in the file, not in code'],
    ],
    // Why no `down` and `slow`: the judge's faults do not reach a scheduler's calls, so no error is promised
    // Why: the schedule the calls name must be declared in the file
    needs: [['nightly']],
  }),
  'aws.kinesis-data-streams': aws({
    kind: 'Kinesis data stream',
    name: (stem) => stem,
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("kinesis")`,
    rows: (v, name) => [
      [`${v}.put_record(StreamName="${name}", Data=b"hello", PartitionKey="a1")`, 'a dict with "ShardId" and "SequenceNumber"; one key keeps its order'],
      [`${v}.put_records(StreamName="${name}", Records=[{"Data": b"hello", "PartitionKey": "a1"}])`, 'at most 500; a failed record does not raise, see "FailedRecordCount"'],
    ],
    down: ['ClientError'], slow: ['ClientError'],
  }),
  // ---- the managed services. Why `declares`: their files name what they hold, not the part, so the part's name is not looked for
  'aws.secrets-manager': aws({
    kind: 'Secrets Manager secret store',
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("secretsmanager")`,
    rows: (v) => [
      [`value = ${v}.get_secret_value(SecretId="db_password")["SecretString"]`, 'a name the .yaml lists; VersionStage="AWSPREVIOUS" reads the one before'],
      [`${v}.put_secret_value(SecretId="db_password", SecretString="new-sample")`, 'a new version; also rotate_secret(SecretId=...)'],
    ],
    declares: (text) => /^secrets:/m.test(text),
    needs: [['db_password']],
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
  'aws.kms': aws({
    kind: 'KMS key store',
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("kms")`,
    rows: (v) => [
      [`${v}.encrypt(KeyId="alias/db_password", Plaintext=b"hello")["CiphertextBlob"]`, 'a name the .yaml lists is a key; a stand-in, not real cryptography'],
      [`${v}.generate_data_key(KeyId="alias/db_password", KeySpec="AES_256")`, '"Plaintext" and "CiphertextBlob"; also decrypt, sign and verify'],
    ],
    declares: (text) => /^secrets:/m.test(text),
    needs: [['db_password']],
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
  'aws.step-functions': aws({
    kind: 'Step Functions state machine',
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("stepfunctions")`,
    rows: (v, name) => [
      [`${v}.start_execution(stateMachineArn="arn:aws:states:us-east-1:000000000000:stateMachine:${name}", input="{}")`, 'a dict with "executionArn"; describe_execution reads its "status"'],
      [`${v}.list_executions(stateMachineArn="arn:aws:states:us-east-1:000000000000:stateMachine:${name}")["executions"]`, 'the runs, newest first'],
    ],
    declares: (text) => /^StartAt:/m.test(text),
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
  'aws.cognito': aws({
    kind: 'Cognito user pool',
    name: (stem) => stem,
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("cognito-idp")`,
    rows: (v, name) => [
      [`${v}.sign_up(ClientId="${name}", Username="asha", Password="sample-password")["UserConfirmed"]`, 'True; UsernameExistsException if the name is taken'],
      [`${v}.list_users(UserPoolId="${name}")["Users"]`, 'also initiate_auth (USER_PASSWORD_AUTH), get_user and global_sign_out'],
    ],
    declares: () => true,
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
  'aws.bedrock': aws({
    kind: 'Bedrock model',
    name: (stem) => stem,
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("bedrock-runtime")`,
    rows: (v, name) => [
      [`${v}.converse(modelId="${name}", messages=[{"role": "user", "content": [{"text": "How long do refunds take?"}]}])["output"]["message"]`, 'the answer the .yaml gives for a word in the last message'],
    ],
    declares: () => true,
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
  'aws.sagemaker-ai': aws({
    kind: 'SageMaker endpoint',
    name: (stem) => stem,
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("sagemaker-runtime")`,
    rows: (v, name) => [
      [`${v}.invoke_endpoint(EndpointName="${name}", ContentType="application/json", Body='{"instances": [{"age": 30}]}')["Body"].read()`, 'JSON: {"predictions": [...]}'],
    ],
    declares: () => true,
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
  'aws.cloudwatch': aws({
    kind: 'CloudWatch',
    name: (stem) => stem,
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("cloudwatch")`,
    rows: (v) => [
      [`${v}.put_metric_data(Namespace="app", MetricData=[{"MetricName": "errors", "Value": 1}])`, 'counts one; log lines go through boto3.client("logs")'],
      [`${v}.describe_alarms()["MetricAlarms"]`, 'the alarms of the .yaml with "StateValue"'],
    ],
    declares: () => true,
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
  'aws.x-ray': aws({
    kind: 'X-Ray',
    name: (stem) => stem,
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("xray")`,
    rows: (v) => [
      [`${v}.put_trace_segments(TraceSegmentDocuments=['{"id": "1", "name": "app", "trace_id": "1-a", "start_time": 1}'])`, 'segments are taken and counted; none can be read back'],
    ],
    declares: () => true,
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
  'aws.ses': aws({
    kind: 'SES email sender',
    name: (stem) => stem,
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("sesv2")`,
    rows: (v) => [
      [`${v}.send_email(FromEmailAddress="shop@example.com", Destination={"ToAddresses": ["a@example.com"]}, Content={"Simple": {"Subject": {"Data": "Hi"}, "Body": {"Text": {"Data": "Paid"}}}})`, 'a dict with "MessageId"; delivery is not waited for'],
    ],
    declares: () => true,
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
  'aws.end-user-messaging': aws({
    kind: 'SMS sender (End User Messaging)',
    name: (stem) => stem,
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("pinpoint-sms-voice-v2")`,
    rows: (v) => [
      [`${v}.send_text_message(DestinationPhoneNumber="+14155550100", MessageBody="Your code is 1234")`, 'a dict with "MessageId"'],
    ],
    declares: () => true,
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
  'aws.s3-vectors': aws({
    kind: 'S3 Vectors store',
    name: (stem) => stem,
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("s3vectors")`,
    rows: (v) => [
      [`${v}.put_vectors(indexName="articles", vectors=[{"key": "a1", "data": {"float32": [0.1, 0.2, 0.3]}, "metadata": {"lang": "en"}}])`, 'adds or replaces; a collection the .yaml lists'],
      [`${v}.query_vectors(indexName="articles", queryVector={"float32": [0.1, 0.2, 0.3]}, topK=3, returnDistance=True)["vectors"]`, 'key and distance, nearest first'],
    ],
    declares: (text) => /^collections:/m.test(text),
    needs: [['articles']],
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
  'aws.timestream': aws({
    kind: 'Timestream database',
    name: (stem) => stem,
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("timestream-write")`,
    rows: (v) => [
      [`${v}.write_records(DatabaseName="app", TableName="metrics", Records=[{"MeasureName": "cpu", "MeasureValue": "0.5", "Dimensions": [{"Name": "host", "Value": "a"}]}])`, 'a bucket the .yaml lists is the table; read with timeseries("name").query of katta'],
    ],
    declares: (text) => /^buckets:/m.test(text),
    needs: [['metrics']],
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
  'aws.athena': aws({
    kind: 'Athena workgroup',
    name: (stem) => stem,
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("athena")`,
    rows: (v) => [
      [`${v}.start_query_execution(QueryString="SELECT count(*) AS n FROM events")["QueryExecutionId"]`, 'then get_query_execution until SUCCEEDED, and get_query_results; rows go in with warehouse("name").load_rows of katta'],
    ],
    declares: () => true,
    needs: [['events']],
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
  'aws.redshift': aws({
    kind: 'Redshift warehouse',
    // Why: a workgroup name is at least 3 characters
    name: (stem) => (stem.length < 3 ? `${stem}_dw` : stem),
    uses: () => ['boto3'],
    open: (v) => `${v} = boto3.client("redshift-data")`,
    rows: (v, name) => [
      [`${v}.execute_statement(WorkgroupName="${name}", Database="dev", Sql="SELECT count(*) AS n FROM events")["Id"]`, 'then describe_statement until FINISHED, and get_statement_result'],
    ],
    declares: () => true,
    needs: [['events']],
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  }),
})

// ---- Azure -----------------------------------------------------------------------------------------------------------

const AZURE = 'katta.azure'
// Why one shape for the library's services: `uses` are the imports of the starting line (as Microsoft's quickstart has them), `open` that line for the
// variable v, `rows` the calls of the note with what comes back, `block` lines that only run together, `down` and `slow` what a call raises then.
// `needs`: the [key, value] pairs the settings file must say, besides the name, for the library's calls to work on it (notes.js hasShape)
const azure = (row) => Object.freeze({ module: AZURE, ...row })

// Why these two once: the credential every quickstart passes, and the namespace client a sender and a receiver are both made from
const CREDENTIAL = 'DefaultAzureCredential()'
const BUS = `ServiceBusClient("namespace.servicebus.windows.net", ${CREDENTIAL})`

const AZURE_ROWS = Object.freeze({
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
  // The vault is the part; its secrets and keys are the entries of the part's file
  'azure.key-vault': azure({
    kind: 'Key Vault',
    uses: () => ['SecretClient', 'DefaultAzureCredential'],
    open: (v, name) => `${v} = SecretClient("https://${id(name)}.vault.azure.net", ${CREDENTIAL})`,
    rows: (v) => [
      [`value = ${v}.get_secret("db-password").value`, 'a str; a name that is not there raises ResourceNotFoundError'],
      [`${v}.set_secret("db-password", "new-sample")`, 'a new version; the file declares which secrets there are'],
    ],
    down: ['ServiceRequestError'], slow: ['ServiceResponseTimeoutError'],
    settings: (self) => settings('the secrets (sample values only). Keys for KeyClient are entries here too.', ['secrets:', '  db-password: sample-password']),
    file: (self) => ({
      does: 'the secrets and keys, as sample values.',
      lines: ['secrets:', '  db-password: sample-password     # never a real secret', '  app-key: sample-key-material     # a key for CryptographyClient (not real cryptography)', '# rate_limit_per_s: 100            # optional: only lower than the provider allows'],
    }),
  }),
  // Why the openai client: Microsoft's Foundry quickstart calls responses.create through it
  'azure.foundry': azure({
    kind: 'Foundry model deployment',
    uses: () => ['OpenAI'],
    open: (v, name) => `${v} = OpenAI(api_key="sample-key", base_url="https://${id(name)}.openai.azure.com/openai/v1/")`,
    rows: (v) => [
      [`text = ${v}.responses.create(model="chat", input="hello").output_text`, 'the answer the file gives'],
      [`reply = ${v}.chat.completions.create(model="chat", messages=[{"role": "user", "content": "hello"}])`, 'reply.choices[0].message.content'],
    ],
    down: ['APIConnectionError'], slow: ['APITimeoutError'],
  }),
  'azure.web-pubsub': azure({
    kind: 'Web PubSub hub',
    uses: () => ['WebPubSubServiceClient', 'DefaultAzureCredential'],
    open: (v, name) => `${v} = WebPubSubServiceClient("https://${id(name)}.webpubsub.azure.com", hub="app", credential=${CREDENTIAL})`,
    rows: (v) => [
      [`${v}.send_to_group("room-1", "hello")`, 'every open connection of the group gets it; none is not an error'],
      [`${v}.send_to_user("asha", {"text": "hello"})`, 'a dict is sent as JSON'],
      [`seen = ${v}.connection_exists("c1")`, 'whether that client is still connected'],
    ],
    down: ['ServiceRequestError'], slow: ['ServiceResponseTimeoutError'],
  }),
  // Why email first: the docs' quickstart sends one; SmsClient of the same part sends texts
  'azure.communication-services': azure({
    kind: 'Communication Services resource',
    uses: () => ['EmailClient', 'SmsClient', 'DefaultAzureCredential'],
    open: (v, name) => `${v} = EmailClient("https://${id(name)}.unitedstates.communication.azure.com", ${CREDENTIAL})`,
    rows: (v) => [
      [`status = ${v}.begin_send({"senderAddress": "no-reply@example.com", "recipients": {"to": [{"address": "asha@example.com"}]}, "content": {"subject": "Hi", "plainText": "hello"}}).result()["status"]`, '"Succeeded" once accepted; a bad address raises HttpResponseError'],
    ],
    down: ['ServiceRequestError'], slow: ['ServiceResponseTimeoutError'],
  }),
  'azure.monitor': azure({
    kind: 'Azure Monitor workspace',
    uses: () => ['LogsIngestionClient', 'LogsQueryClient', 'DefaultAzureCredential'],
    open: (v, name) => `${v} = LogsIngestionClient("https://${id(name)}.eastus-1.ingest.monitor.azure.com", ${CREDENTIAL})`,
    rows: (v, name) => [
      [`${v}.upload(rule_id="dcr-1", stream_name="Custom-Events_CL", logs=[{"Level": "Error", "Message": "boom"}])`, 'rows of the table Events_CL'],
      [`found = LogsQueryClient(DefaultAzureCredential()).query_workspace("${name}", "Events_CL | where Level == 'Error' | count", timespan=None).tables[0].rows`,
        'found[0][0] is the number; a small part of KQL is available'],
    ],
    down: ['ServiceRequestError'], slow: ['ServiceResponseTimeoutError'],
  }),
  // The cluster is the part; a database is one of its buckets and a table a measurement
  'azure.data-explorer': azure({
    kind: 'Data Explorer database',
    uses: () => ['KustoClient', 'KustoConnectionStringBuilder'],
    open: (v, name) => `${v} = KustoClient(KustoConnectionStringBuilder.with_aad_managed_service_identity_authentication("https://${id(name)}.eastus.kusto.windows.net"))`,
    rows: (v) => [
      [`rows = ${v}.execute("metrics", "cpu | where Timestamp > ago(1h) | summarize avg(value) by host").primary_results[0]`,
        'row["avg_value"], row["host"]; a small part of KQL is available'],
      [`n = ${v}.execute("metrics", "cpu | count").primary_results[0][0]["Count"]`, 'write points with timeseries("name").write of katta'],
    ],
    down: ['ServiceRequestError'], slow: ['ServiceResponseTimeoutError'],
    settings: () => settings('the databases, as buckets. A table is the measurement the points are written to.', ['buckets:', '  metrics: {retention: 30d}']),
  }),
  // Why pyodbc: Synapse's SQL pools are queried with the SQL Server driver
  'azure.synapse-analytics': azure({
    kind: 'Synapse SQL pool',
    uses: () => ['pyodbc'],
    open: (v, name) => `${v} = pyodbc.connect("Driver={ODBC Driver 18 for SQL Server};Server=tcp:${id(name)}.sql.azuresynapse.net,1433;Database=pool;Encrypt=yes", autocommit=True)`,
    rows: (v) => [
      [`${v}.cursor().execute("INSERT INTO events (name) VALUES (?)", "click")`, 'loads a row; load many at once with executemany'],
      [`rows = ${v}.cursor().execute("SELECT TOP 10 name, COUNT(*) AS n FROM events GROUP BY name").fetchall()`, 'rows: row.name, row.n'],
    ],
    down: ['pyodbc.OperationalError'], slow: ['pyodbc.OperationalError'],
    settings: () => settings('the tables, as for a SQL database; a warehouse enforces no keys.', ['CREATE TABLE events (name text);']),
  }),
  // The share is the part; its folders and files are made by the code
  'azure.files': azure({
    kind: 'Azure Files share',
    uses: () => ['ShareClient', 'DefaultAzureCredential'],
    open: (v, name) => `${v} = ShareClient("https://account.file.core.windows.net", "${id(name)}", credential=${CREDENTIAL}, token_intent="backup")`,
    rows: (v) => [
      [`${v}.get_file_client("a1.txt").upload_file(b"hello")`, 'writes it, over an older one; its folder must exist'],
      [`data = ${v}.get_file_client("a1.txt").download_file().readall()`, 'bytes; a missing file raises ResourceNotFoundError'],
      [`names = [f["name"] for f in ${v}.list_directories_and_files()]`, 'files and folders of the root'],
      [`${v}.get_file_client("a1.txt").delete_file()`, 'a missing file raises ResourceNotFoundError'],
    ],
    down: ['ServiceRequestError'], slow: ['ServiceResponseTimeoutError'],
  }),
  // The workflow part's name is the logic app's; a run takes no input through the SDK
  'azure.logic-apps': azure({
    kind: 'logic app',
    uses: () => ['LogicManagementClient', 'DefaultAzureCredential'],
    open: (v) => `${v} = LogicManagementClient(${CREDENTIAL}, "subscription-id")`,
    rows: (v, name) => [
      [`${v}.workflow_triggers.run("group", "${id(name)}", "manual")`, 'starts a run; for an input use workflow("name").start_execution of katta'],
      [`states = [run.status for run in ${v}.workflow_runs.list("group", "${id(name)}")]`, '"Running", "Succeeded", "Failed", "Cancelled"'],
    ],
    down: ['ServiceRequestError'], slow: ['ServiceResponseTimeoutError'],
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

// ---- Google Cloud ----------------------------------------------------------------------------------------------------

// Why one module for the starting line: the docs' `from google.cloud import storage` is `from katta.gcp import storage` here
const GCP = 'katta.gcp'
const gcp = (row) => Object.freeze({ module: GCP, ...row })
// Why `exceptions.` names: api_core's errors are one module, imported beside the service's own
const DOWN = Object.freeze({ down: ['exceptions.ServiceUnavailable'], slow: ['exceptions.DeadlineExceeded'] })
// Why hyphens in a database or instance id: Google's ids have no `_`, and the library finds the part by either spelling
const id = (stem) => stem.replace(/_/g, '-')
// Why: the Pub/Sub and Eventarc resource names carry a project and a location; no project is real here
const TOPIC = (name) => `"projects/p/topics/${name}"`
// Why written out: a document is named by its whole resource name
const DOCUMENT = (store) => `"projects/p/locations/global/dataStores/${store}/branches/0/documents/a1"`
// Why one event text: an Eventarc channel takes CloudEvents as JSON
const EVENT = `'{"specversion": "1.0", "id": "a1", "source": "//app", "type": "item.created", "data": {"id": "a1"}}'`
// Why lines twice: a message reaches a CloudEvent function as an event, and a function that also answers HTTP as a POST (the push form)
const pushed = (what) => ({
  decorator: () => '@functions_framework.cloud_event',
  param: 'cloud_event',
  lines: [`  base64.b64decode(cloud_event.data["message"]["data"]).decode()   # the str that was ${what} (import base64)`,
    '  cloud_event["type"], cloud_event["id"]', '  Return: done. Raise: the same event is sent again.'],
  push: [`  base64.b64decode(request.get_json()["message"]["data"]).decode()   # the str that was ${what} (import base64)`],
})

const GOOGLE = Object.freeze({
  'gcp.cloud-storage': gcp({
    kind: 'Cloud Storage bucket',
    name: hyphen(3, 'files'),
    uses: () => ['storage', 'exceptions'],
    open: (v, name) => `${v} = storage.Client().bucket("${name}")`,
    rows: (v) => [
      [`${v}.blob("a1.txt").upload_from_string("hello")`, 'writes it, over an older one'],
      [`data = ${v}.blob("a1.txt").download_as_bytes()`, 'bytes; a missing blob raises exceptions.NotFound'],
      [`names = [b.name for b in ${v}.list_blobs(prefix="a")]`, 'a list of str'],
      [`${v}.blob("a1.txt").delete()`, 'a missing blob raises exceptions.NotFound'],
    ],
    ...DOWN,
    settings: (self) => settings('the buckets.', ['buckets:', `  ${self.name}: {}`]),
  }),
  'gcp.pubsub': gcp({
    kind: 'Pub/Sub topic',
    uses: () => ['pubsub_v1', 'exceptions'],
    open: (v) => `${v} = pubsub_v1.PublisherClient()`,
    rows: (v, name) => [
      [`${v}.publish(${TOPIC(name)}, b"hello").result()`, 'the message id; every subscription gets a copy'],
      [`${v}.publish(${TOPIC(name)}, b"hello", kind="new").result()`, 'with an attribute a subscription can filter on'],
    ],
    ...DOWN,
    trigger: pushed('published'),
  }),
  'gcp.eventarc': gcp({
    kind: 'Eventarc channel',
    name: hyphen(1, 'events'),
    uses: () => ['eventarc_publishing_v1', 'exceptions'],
    open: (v) => `${v} = eventarc_publishing_v1.PublisherClient()`,
    rows: (v, name) => [
      [`${v}.publish_events(request={"channel": ${v}.channel_path("p", "us-central1", "${name}"), "text_events": [${EVENT}]})`, 'a CloudEvent as JSON; every trigger gets a copy'],
    ],
    ...DOWN,
    trigger: {
      decorator: () => '@functions_framework.cloud_event',
      param: 'cloud_event',
      lines: ['  cloud_event["type"], cloud_event["source"], cloud_event.data', '  Return: done. Raise: the same event is sent again.'],
      push: ['  request.headers["ce-type"], request.get_data()'],
    },
  }),
  'gcp.cloud-tasks': gcp({
    kind: 'Cloud Tasks queue',
    name: hyphen(1, 'queue'),
    // Why: a task is an HTTP request to a part, so the queue needs an arrow to the part it calls
    target: true,
    uses: () => ['tasks_v2', 'exceptions'],
    open: (v) => `${v} = tasks_v2.CloudTasksClient()`,
    rows: (v, name, { target = 'your_server' } = {}) => [
      [`${v}.create_task(parent=${v}.queue_path("p", "us-central1", "${name}"), task={"http_request": {"url": "https://${target}/tasks", "body": b"hello"}})`,
        `the queue POSTs the body to ${target}; draw the arrow from the queue to it`],
    ],
    ...DOWN,
    settings: (self) => settings('the queues. max_dispatches_per_second and max_attempts set the pace and the retries.', ['queues:', `  ${self.name}: {}`]),
    file: (self) => ({
      does: 'the queues and how they send.',
      lines: ['queues:', `  ${self.name}:`, '    max_dispatches_per_second: 500   # default 500', '    max_attempts: 100                # default 100', '    min_backoff_seconds: 0.1'],
    }),
    trigger: {
      http: true,
      decorator: () => '@functions_framework.http',
      param: 'request',
      lines: ['  request.get_data()   # the body of the task', '  request.headers["X-CloudTasks-TaskName"]', '  Return "ok": done. Raise or a 5xx: tried again with backoff.'],
    },
  }),
  'gcp.cloud-scheduler': gcp({
    kind: 'Cloud Scheduler job',
    uses: () => ['scheduler_v1', 'exceptions'],
    open: (v) => `${v} = scheduler_v1.CloudSchedulerClient()`,
    // Why these: jobs are declared in the part's file; code only reads and steers them
    rows: (v) => [
      [`${v}.run_job(name=${v}.job_path("p", "us-central1", "nightly"))`, 'fires the job now'],
      [`${v}.pause_job(name=${v}.job_path("p", "us-central1", "nightly"))`, 'no more runs until resume_job'],
      [`job = ${v}.resume_job(name=${v}.job_path("p", "us-central1", "nightly"))`, 'job.schedule is its cron text'],
    ],
    // Why no `down` and `slow`: the judge's faults do not reach a scheduler's job calls, so no error is promised
    // Why: the job the calls name must be declared in the file, with a target of its own
    needs: [['nightly']],
  }),
  // A function part runs one entry point (functions_framework); `one` makes notes.js write one function for all that reaches it
  'gcp.cloud-run-functions': gcp({
    kind: 'Cloud Run function',
    app: {
      one: true,
      mark: /\bfunctions_framework\.(http|cloud_event|typed)\b/,
      imports: 'from katta.gcp import functions_framework',
      setup: '',
      route: (method, path) => ({ decorator: '@functions_framework.http', param: 'request', method, path }),
      any: { decorator: '@functions_framework.http', name: 'any_request', param: 'request' },
      httpLines: ['  request.method, request.path, request.args', '  request.get_data()   # the body as bytes; request.get_json() reads JSON',
        '  return "text", 200'],
      timer: { decorator: '@functions_framework.http', name: 'on_schedule', param: 'request' },
      timerLines: ['  request.headers["X-CloudScheduler-JobName"]   # the job that called'],
      schedules: (targets) => ['schedules:', ...targets.flatMap((target, i) => [`  nightly${i ? `_${i + 1}` : ''}:`, '    cron: "0 3 * * *"', `    target: ${target}`, '    payload: {job: nightly}'])],
    },
  }),
  'gcp.firestore': gcp({
    kind: 'Firestore collection',
    uses: () => ['firestore', 'exceptions'],
    open: (v, name) => `${v} = firestore.Client(database="${id(v)}").collection("${name}")`,
    rows: (v) => [
      [`${v}.document("a1").set({"name": "Asha"})`, 'writes it, over an older one; create() refuses a second'],
      [`doc = ${v}.document("a1").get().to_dict()`, 'a dict: doc["name"], or None'],
      [`${v}.document("a1").update({"name": "B", "visits": firestore.Increment(1)})`, 'a missing one raises exceptions.NotFound'],
      [`names = [d.id for d in ${v}.where(filter=firestore.FieldFilter("name", "==", "B")).stream()]`, 'a list of ids; two fields may need an index in the file'],
      [`${v}.document("a1").delete()`, 'no error if it is not there'],
    ],
    block: (v) => [
      '@firestore.transactional   # what it reads stays locked until it ends; it runs again if it collides',
      'def rename(transaction, ref):',
      '    if ref.get(transaction=transaction).exists:',
      '        transaction.update(ref, {"name": "C"})',
      `rename(firestore.Client(database="${id(v)}").transaction(), ${v}.document("a1"))`,
    ],
    ...DOWN,
    settings: (self) => settings('collections. Every field has its index; declare one for a query on two fields.', ['collections:', `  ${self.name}: {}`]),
    file: (self) => ({
      does: 'the collections and their composite indexes.',
      lines: ['collections:', `  ${self.name}:`, '    indexes:                 # optional: for queries on more than one field', '      - keys: {state: 1, population: -1}',
        '      - keys: {type: 1}', '        scope: collection_group   # for collection_group() queries', '    ttl: {field: expires_at, expire_after_seconds: 0}   # optional'],
    }),
  }),
  'gcp.bigtable': gcp({
    kind: 'Bigtable table',
    uses: () => ['data', 'exceptions'],
    open: (v, name) => `${v} = data.BigtableDataClient().get_table("${id(v)}", "${name}")`,
    rows: (v) => [
      [`${v}.mutate_row("a1", data.SetCell("cf", "name", "Asha"))`, 'writes a cell of the family cf'],
      [`row = ${v}.read_row("a1")`, 'None if no row; row.get_cells("cf", "name")[0].value is bytes'],
      [`${v}.read_modify_write_row("a1", data.IncrementRule("cf", "visits"))`, 'adds 1 in one step'],
      [`rows = ${v}.read_rows(data.ReadRowsQuery(row_ranges=data.RowRange("a", "b")))`, 'the rows from "a" up to "b", in key order'],
      [`${v}.mutate_row("a1", data.DeleteAllFromRow())`, 'removes the row'],
    ],
    ...DOWN,
    // Why: every call of the note names the family cf, so a table without it is opened with katta's client instead
    declares: (text, name) => new RegExp(`CREATE\\s+TABLE\\s+(IF\\s+NOT\\s+EXISTS\\s+)?"?${name}"?\\s*\\(`, 'i').test(text.replace(/--.*$/gm, '')),
    needs: [['cf']],
    // Why a whole table: with only an example in a comment the family cf was missing, and the code fell back to katta's client
    settings: (self) => settings('the tables: one key column is the row key, the other columns are column families.',
      [`CREATE TABLE ${self.name} (row_key text PRIMARY KEY, cf text) WITH families = 'cf:maxversions=1';`]),
    file: (self) => ({
      does: 'the tables: one key column is the row key, the other columns are column families.',
      lines: [`CREATE TABLE ${self.name} (`, '    row_key text PRIMARY KEY,', '    cf text', `) WITH families = 'cf:maxversions=1';   -- or maxage=7d, joined by || or &&`],
    }),
  }),
  // The database is the part; its tables are the part's .sql file, the items table of every SQL note
  'gcp.spanner': gcp({
    kind: 'Spanner database',
    uses: () => ['spanner', 'exceptions'],
    open: (v, name) => `${v} = spanner.Client().instance("main").database("${name}")`,
    rows: (v) => [
      [`with ${v}.batch() as batch: batch.insert_or_update("items", ("id", "name"), [("a1", "Asha")])`, 'mutations, committed together; insert() raises exceptions.AlreadyExists for a taken id'],
      [`with ${v}.snapshot() as snapshot: row = snapshot.execute_sql("SELECT name FROM items WHERE id = @id", params={"id": "a1"}).one_or_none()`, 'a list: row[0]; None if no row'],
      [`with ${v}.snapshot() as snapshot: rows = list(snapshot.read("items", ["id", "name"], spanner.KeySet(keys=[["a1"]])))`, 'rows by primary key, each a list'],
      [`n = ${v}.run_in_transaction(lambda transaction: transaction.execute_update("UPDATE items SET name = 'B' WHERE id = 'a1'"))`, 'DML; the rows changed'],
    ],
    block: (v) => [
      'def rename(transaction):   # serializable: it runs again if another transaction changed what it read',
      '    if transaction.execute_sql("SELECT name FROM items WHERE id = \'a1\'").one_or_none():',
      '        transaction.update("items", ["id", "name"], [["a1", "C"]])   # written at the commit',
      `${v}.run_in_transaction(rename)`,
    ],
    ...DOWN,
    // Why always: the database is the part itself, so any .sql file of it is the database's tables
    declares: () => true,
  }),
  // The database is the graph part; only GQL reads go through this client, the graph is written with graph("name")
  'gcp.spanner-graph': gcp({
    kind: 'Spanner Graph (GQL reads only; write the graph with graph("name") of katta)',
    uses: () => ['spanner', 'exceptions'],
    open: (v, name) => `${v} = spanner.Client().instance("main").database("${name}")`,
    rows: (v) => [
      [`with ${v}.snapshot() as snapshot: rows = list(snapshot.execute_sql("GRAPH G MATCH (p:Person {id: @id})-[:KNOWS]->(f) RETURN f.id", params={"id": "a1"}))`, 'each row a list; MATCH, WHERE, RETURN, ORDER BY and LIMIT'],
    ],
    ...DOWN,
    declares: () => true,
  }),
  // A data store is an index of the part's file; documents are written with one client and searched with another
  'gcp.agent-search': gcp({
    kind: 'Agent Search data store',
    uses: () => ['discoveryengine_v1', 'exceptions'],
    open: (v) => `${v} = discoveryengine_v1.SearchServiceClient()`,
    rows: (v, name) => [
      [`discoveryengine_v1.DocumentServiceClient().update_document(request={"document": {"name": ${DOCUMENT(name)}, "struct_data": {"title": "Asha"}}, "allow_missing": True})`,
        'writes it, over an older one; search finds it after the next refresh'],
      [`found = [r.id for r in ${v}.search(request={"serving_config": ${v}.serving_config_path("p", "global", "${name}", "default_config"), "query": "asha"})]`, 'ids, best first'],
      [`doc = discoveryengine_v1.DocumentServiceClient().get_document(name=${DOCUMENT(name)}).struct_data`, 'a dict: doc["title"]; a missing one raises exceptions.NotFound'],
      [`discoveryengine_v1.DocumentServiceClient().delete_document(name=${DOCUMENT(name)})`, 'a missing one raises exceptions.NotFound'],
    ],
    ...DOWN,
    // Why title: the calls write and search it, so a file without it is searched with katta's client instead
    needs: [['title']],
    settings: (self) => settings('the data stores. Text fields are searched; declare keyword, float or date fields to filter and sort.',
      ['indexes:', `  ${self.name}:`, '    fields:', '      title: {type: text}']),
    file: (self) => ({
      does: 'the data stores and their fields.',
      lines: ['indexes:', `  ${self.name}:`, '    fields:', '      title: {type: text}        # searched', '      category: {type: keyword}  # filtered, faceted, sorted', '      price: {type: float}',
        '    refresh_interval: 1s         # when a write becomes searchable'],
    }),
  }),
  'gcp.secret-manager': gcp({
    kind: 'Secret Manager secret store',
    uses: () => ['secretmanager', 'exceptions'],
    open: (v) => `${v} = secretmanager.SecretManagerServiceClient()`,
    rows: (v) => [
      [`value = ${v}.access_secret_version(request={"name": "projects/p/secrets/db_password/versions/latest"}).payload.data.decode()`, 'a name the .yaml lists; versions/1 reads the first value'],
      [`${v}.add_secret_version(request={"parent": "projects/p/secrets/db_password", "payload": {"data": b"new-sample"}})`, 'a new version'],
    ],
    declares: (text) => /^secrets:/m.test(text),
    needs: [['db_password']],
    ...DOWN,
  }),
  'gcp.cloud-kms': gcp({
    kind: 'Cloud KMS key store (a stand-in, not real cryptography)',
    uses: () => ['kms', 'exceptions'],
    open: (v) => `${v} = kms.KeyManagementServiceClient()`,
    rows: (v) => [
      [`sealed = ${v}.encrypt(request={"name": ${v}.crypto_key_path("p", "global", "ring", "app_key"), "plaintext": b"card 4242"}).ciphertext`, 'bytes; app_key is a name the .yaml lists under secrets:'],
      [`mac = ${v}.mac_sign(request={"name": ${v}.crypto_key_version_path("p", "global", "ring", "app_key", "1"), "data": b"order-1"}).mac`, 'also decrypt(...) what encrypt sealed: only the same key opens it'],
    ],
    declares: (text) => /^secrets:/m.test(text),
    needs: [['app_key']],
    ...DOWN,
    settings: () => settings('the keys, by name, with sample key material. Never write a real one.', ['secrets:', '  app_key: sample-key-material', '  db_password: sample-password']),
  }),
  'gcp.bigquery': gcp({
    kind: 'BigQuery warehouse',
    uses: () => ['bigquery', 'exceptions'],
    open: (v) => `${v} = bigquery.Client()`,
    rows: (v, name) => [
      [`failed = ${v}.insert_rows_json("p.${name}.events", [{"name": "click"}])`, 'a list, empty when every row went in'],
      [`rows = list(${v}.query_and_wait("SELECT name, COUNT(*) AS n FROM \`p.${name}.events\` GROUP BY name"))`, 'rows: row.name, row["n"]'],
    ],
    declares: (text) => /create table/i.test(text),
    needs: [['events']],
    ...DOWN,
    settings: () => settings('the tables, as for a SQL database; a warehouse enforces no keys.', ['CREATE TABLE events (name text);']),
  }),
  'gcp.firebase-cloud-messaging': gcp({
    kind: 'Firebase Cloud Messaging sender',
    uses: () => ['firebase_admin', 'messaging'],
    open: (v) => `${v} = firebase_admin.initialize_app()`,
    rows: () => [
      [`sent = messaging.send(messaging.Message(token="device-token-1", notification=messaging.Notification(title="Order", body="Shipped")))`, 'the message id, a str'],
      [`report = messaging.send_each_for_multicast(messaging.MulticastMessage(tokens=["device-token-1", "device-token-2"], data={"order": "1"}))`, 'report.success_count; each failure in report.responses'],
    ],
    down: ['firebase_admin.exceptions.UnavailableError'], slow: ['firebase_admin.exceptions.DeadlineExceededError'],
  }),
  ...Object.fromEntries([['gcp.firebase-authentication', 'Firebase Authentication users'], ['gcp.identity-platform', 'Identity Platform users']].map(([id_, kind]) => [id_, gcp({
    kind,
    module: 'katta.gcp.firebase_admin',
    uses: () => ['auth', 'exceptions', 'initialize_app'],
    open: (v) => `${v} = initialize_app()`,
    rows: () => [
      [`user = auth.create_user(email="asha@example.com", password="sample-password")`, 'a UserRecord: user.uid; an email in use raises auth.EmailAlreadyExistsError'],
      [`same = auth.get_user_by_email("asha@example.com")`, 'auth.verify_id_token(token)["uid"] takes the AccessToken the pool gave at sign in; it makes no request unless check_revoked'],
    ],
    down: ['exceptions.UnavailableError'], slow: ['exceptions.DeadlineExceededError'],
  })])),
  'gcp.workflows': gcp({
    kind: 'Workflows workflow',
    uses: () => ['executions_v1', 'exceptions'],
    open: (v) => `${v} = executions_v1.ExecutionsClient()`,
    rows: (v, name) => [
      [`started = ${v}.create_execution(parent=${v}.workflow_path("p", "us-central1", "${name}"), execution=executions_v1.Execution(argument='{"id": 1}'))`, 'its tasks run when time passes, not inside this call'],
      [`states = [e.state.name for e in ${v}.list_executions(parent=${v}.workflow_path("p", "us-central1", "${name}"))]`, '"ACTIVE", "SUCCEEDED" or "FAILED"; get_execution(name=started.name).result is a JSON str'],
    ],
    ...DOWN,
  }),
  'gcp.gemini-enterprise-agent-platform': gcp({
    kind: 'Gemini model on Vertex AI',
    uses: () => ['genai'],
    open: (v) => `${v} = genai.Client(vertexai=True, project="p", location="us-central1")`,
    rows: (v, name) => [
      [`reply = ${v}.models.generate_content(model="${name}", contents="I want a refund")`, 'reply.text; the answer is the one the model\'s file gives'],
      [`text = ${v}.chats.create(model="${name}").send_message("hello").text`, 'a chat keeps its history'],
    ],
    down: ['genai.errors.ServerError'], slow: ['genai.errors.ServerError'],
  }),
  'gcp.cloud-logging': gcp({
    kind: 'Cloud Logging',
    // Why its own file note: the generic one lists alarms on a metric, and a log store holds no metrics
    settings: () => settings('nothing to set: an alarm goes on a Cloud Monitoring part.', ['# no settings']),
    uses: () => ['logging', 'exceptions'],
    open: (v) => `${v} = logging.Client()`,
    rows: (v) => [
      [`${v}.logger("app").log_text("order placed", severity="INFO")`, 'one line'],
      [`${v}.logger("app").log_struct({"order": 1}, severity="ERROR")`, 'a line of JSON'],
    ],
    ...DOWN,
  }),
  'gcp.cloud-monitoring': gcp({
    kind: 'Cloud Monitoring',
    uses: () => ['monitoring_v3', 'exceptions'],
    open: (v) => `${v} = monitoring_v3.MetricServiceClient()`,
    rows: (v) => [
      [`${v}.create_time_series(name="projects/p", time_series=[{"metric": {"type": "custom.googleapis.com/orders"}, "points": [{"value": {"int64_value": 1}}]}])`, 'the metric "orders"; an alarm in the .yaml can read it'],
    ],
    ...DOWN,
  }),
  'gcp.cloud-trace': gcp({
    kind: 'Cloud Trace',
    // Why both: a trace store holds spans only, so no alarm and no call of katta's monitoring() works on it
    settings: () => settings('nothing to set: an alarm goes on a Cloud Monitoring part.', ['# no settings']),
    generic: false,
    uses: () => ['trace_v1', 'exceptions'],
    open: (v) => `${v} = trace_v1.TraceServiceClient()`,
    rows: (v) => [
      [`${v}.patch_traces(project_id="p", traces={"traces": [{"trace_id": "a1", "spans": [{"span_id": 1, "name": "order"}]}]})`, 'spans are counted, not read back'],
    ],
    ...DOWN,
  }),
  'gcp.vector-search': gcp({
    kind: 'Vector Search index',
    uses: () => ['aiplatform_v1', 'exceptions'],
    open: (v) => `${v} = aiplatform_v1.MatchServiceClient()`,
    rows: (v) => [
      [`${v}.find_neighbors(request={"deployed_index_id": "articles", "queries": [{"datapoint": {"feature_vector": [0.1, 0.2, 0.3]}, "neighbor_count": 3}]})`, 'nearest_neighbors[0].neighbors, nearest first; write with IndexServiceClient.upsert_datapoints'],
    ],
    declares: (text) => /^collections:/m.test(text),
    needs: [['articles']],
    ...DOWN,
  }),
})

// What each factory method returns, so the page knows a variable's class (scripts/cloud-ops/complete.js writes it into cloud/complete.js)
const CLOUDS = Object.freeze({ ...AWS_ROWS, ...AZURE_ROWS, ...GOOGLE })

// Which module of `katta.gcp` holds the classes of each service's operation list, and the classes that live elsewhere.
// Why: Google's libraries are modules (`storage.Client`), so the page knows a class as module.Class
const MODULES = Object.freeze({
  services: Object.freeze({
    'gcp.cloud-storage': 'storage', 'gcp.pubsub': 'pubsub_v1', 'gcp.cloud-tasks': 'tasks_v2', 'gcp.cloud-scheduler': 'scheduler_v1', 'gcp.eventarc': 'eventarc_publishing_v1',
    'gcp.cloud-run-functions': 'functions_v2', 'gcp.firestore': 'firestore', 'gcp.bigtable': 'bigtable', 'gcp.spanner': 'spanner', 'gcp.batch': 'batch_v1', 'gcp.agent-search': 'discoveryengine_v1',
    'gcp.secret-manager': 'secretmanager', 'gcp.cloud-kms': 'kms', 'gcp.bigquery': 'bigquery', 'gcp.workflows': 'executions_v1', 'gcp.gemini-enterprise-agent-platform': 'genai',
    'gcp.cloud-logging': 'logging', 'gcp.vector-search': 'aiplatform_v1', 'gcp.spanner-graph': 'spanner', 'gcp.cloud-monitoring': 'monitoring_v3', 'gcp.cloud-trace': 'trace_v1',
    'gcp.firebase-cloud-messaging': 'messaging', 'gcp.firebase-authentication': 'firebase_admin', 'gcp.identity-platform': 'firebase_admin',
  }),
  classes: Object.freeze({ EventarcClient: 'eventarc_v1', BigtableDataClient: 'data', 'Table[data]': 'data' }),
  // the methods the list names on Table that only the data client's table has
  data: Object.freeze(['bulk_mutate_rows', 'check_and_mutate_row', 'mutate_row', 'read_modify_write_row', 'read_rows_sharded', 'read_rows_stream', 'row_exists']),
})
const MAKES = Object.freeze({
  [AZURE]: Object.freeze({
    'BlobServiceClient.get_container_client': 'ContainerClient', 'BlobServiceClient.get_blob_client': 'BlobClient', 'ContainerClient.get_blob_client': 'BlobClient',
    'BlobClient.acquire_lease': 'BlobLeaseClient', 'ContainerClient.acquire_lease': 'BlobLeaseClient', 'TableServiceClient.get_table_client': 'TableClient',
    'QueueServiceClient.get_queue_client': 'QueueClient', 'ServiceBusClient.get_queue_sender': 'ServiceBusSender', 'ServiceBusClient.get_topic_sender': 'ServiceBusSender',
    'ServiceBusClient.get_queue_receiver': 'ServiceBusReceiver', 'ServiceBusClient.get_subscription_receiver': 'ServiceBusReceiver',
    'CosmosClient.get_database_client': 'DatabaseProxy', 'DatabaseProxy.get_container_client': 'ContainerProxy', 'DatabaseProxy.get_user_client': 'UserProxy',
  }),
  [GCP]: Object.freeze({
    'storage.Client.bucket': 'storage.Bucket', 'storage.Client.get_bucket': 'storage.Bucket', 'storage.Bucket.blob': 'storage.Blob', 'storage.Bucket.get_blob': 'storage.Blob',
    'firestore.Client.collection': 'firestore.CollectionReference', 'firestore.Client.collection_group': 'firestore.CollectionGroup', 'firestore.Client.document': 'firestore.DocumentReference',
    'firestore.CollectionReference.document': 'firestore.DocumentReference', 'firestore.DocumentReference.collection': 'firestore.CollectionReference',
    'firestore.Client.transaction': 'firestore.Transaction', 'firestore.Client.batch': 'firestore.WriteBatch',
    'data.BigtableDataClient.get_table': 'data.Table', 'bigtable.Client.instance': 'bigtable.Instance', 'bigtable.Instance.table': 'bigtable.Table',
    'spanner.Client.instance': 'spanner.Instance', 'spanner.Instance.database': 'spanner.Database',
  }),
})
// Which provider's operation list (cloud/ops/<name>.json) holds the classes of each module
const OPS = Object.freeze({ [AWS]: 'aws', [AZURE]: 'azure', [GCP]: 'gcp' })

// Services of these kinds that a handler's code has no client for: the part is used with katta's own client, and its file's note says why in one line
const NO_CLIENT = Object.freeze({
  // Azure ML's scoring is an HTTPS call with the endpoint's key; azure-ai-ml sets endpoints up and reads requests from files
  'azure.machine-learning': 'No Azure ML client here: a handler posts to the scoring URL, so code uses ml_model("name") of katta.',
  'azure.signalr-service': 'No SignalR client here: Azure has no Python one for sending (handlers use its REST API), so code uses realtime("name") of katta.',
  'azure.notification-hubs': 'No Notification Hubs client here: Azure has no Python one for sending (handlers use its REST API), so code uses notify("name") of katta.',
  'azure.application-insights': 'No Application Insights client here: it is fed through OpenTelemetry, so code uses monitoring("name") of katta.',
  'azure.managed-grafana': 'No Azure calls here: Grafana reads metrics for dashboards; code uses monitoring("name") of katta.',
  'azure.data-factory': 'No Data Factory client here: its SDK can start a pipeline run from code, and this judge does not simulate that yet.',
  'azure.databricks': 'No Databricks client here: its SDK can start a job run from code, and this judge does not simulate that yet.',
  'azure.stream-analytics': 'No Azure calls here: a Stream Analytics job is settings and a query, not code that calls it.',
  'azure.entra-id': 'No Entra ID client here: a handler only checks the token it is given, so code uses identity("name").verify_token of katta.',
  'azure.entra-external-id': 'No Entra External ID client here: a handler only checks the token it is given, so code uses identity("name").verify_token of katta.',
  'azure.netapp-files': 'No Azure calls here: a NetApp volume is mounted as a folder, so code uses files("name") of katta.',
  'gcp.filestore': 'No Google Cloud calls here: Filestore is mounted as a folder, so code uses files("name") of katta.',
  'gcp.dataflow': 'No Dataflow client here: its SDK can launch a template job from code, and this judge does not simulate that yet.',
  'gcp.dataproc': 'No Dataproc client here: its SDK can submit a job from code, and this judge does not simulate that yet.',
  'gcp.cloud-composer': 'No Composer client here: DAG runs are started through Airflow itself, and this judge does not simulate that yet.',
  'gcp.datastream': 'No Datastream client here: a stream is settings that copy changes, and starting one from code is not simulated.',
  'gcp.data-fusion': 'No Data Fusion client here: pipelines are built in its own UI and its library only manages instances.',
  'aws.neptune': 'No boto3 calls here: Neptune is queried with the Neo4j driver or Gremlin, so code uses graph("name") of katta.',
  'aws.efs': 'No boto3 calls here: EFS is mounted as a folder, so code uses files("name") of katta.',
  'aws.fsx': 'No boto3 calls here: FSx is mounted as a folder, so code uses files("name") of katta.',
  'aws.glue': 'No boto3 calls here: a Glue job is set up outside a handler; this part runs transform and write.',
  'aws.emr': 'No boto3 calls here: an EMR cluster and its jobs are set up outside a handler; this part runs transform and write.',
  'aws.managed-flink': 'No boto3 calls here: a Flink job is deployed, not called; this part runs transform and write.',
  'aws.mwaa': 'No boto3 calls here: Airflow runs its own DAG files; this part runs transform and write.',
  'aws.data-firehose': 'No direct put here: put records on a stream or in a bucket and draw the pipeline after it.',
  'aws.appsync': 'No boto3 calls here: AppSync is reached over GraphQL, so code uses realtime("name") of katta.',
  'aws.iam': 'No boto3 calls here: IAM roles and policies are set up outside a handler and are not checked here.',
  'aws.cloudtrail': 'No boto3 calls here: AWS writes the trail itself; code uses monitoring("name") of katta.',
  'aws.managed-grafana': 'No boto3 calls here: Grafana reads metrics for dashboards; code uses monitoring("name") of katta.',
  'aws.managed-prometheus': 'No boto3 calls here: metrics go in with the Prometheus protocol; code uses monitoring("name") of katta.',
})

module.exports = { NO_CLIENT, CLOUDS, MAKES, OPS, MODULES }
