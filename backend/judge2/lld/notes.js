// notes: the comments at the top of every file the code screen makes: how to use the parts the file is connected to (code files), or what the file may say and
// who uses it (.yaml, .sql, .cql). Owner, 2026-12-22.
// Why here, beside the runtime: test/judge2-lld-notes.test.js runs every call, setting and error named below against the real simulators, so a change of the
// runtime that makes a note wrong fails CI. Why pure: the frontend bundles this file as it is, with cloud/starter.js (dev/judge-bundle.mjs).
// A part drawn as a cloud service with a library (cloud/starter.js) is written about in that library's calls; the same rows decide what its files start from.

const { CLOUDS, NO_CLIENT } = require('./cloud/starter')

// What each kind of part is called in a note. Why in words: the reader knows the box, not the catalog id
const KIND = Object.freeze({
  server: 'server', function: 'function', worker: 'worker', scheduler: 'scheduler', 'sql-database': 'SQL database', 'wide-column-database': 'wide-column database',
  'key-value-store': 'key-value table', 'document-database': 'document collection', 'object-storage': 'object storage bucket', 'search-engine': 'search index',
  cache: 'cache (Redis)', queue: 'queue', pubsub: 'pub/sub topic', 'event-stream': 'event stream', 'load-balancer': 'load balancer', 'api-gateway': 'API gateway',
  cdn: 'CDN', waf: 'firewall', dns: 'DNS names', 'external-service': 'outside service',
  'realtime-gateway': 'realtime gateway (WebSocket)', notification: 'notification service (push, email, SMS)', 'file-storage': 'shared file system', 'graph-database': 'graph database', 'time-series-database': 'time-series database', 'vector-database': 'vector database', workflow: 'workflow', 'coordination-service': 'coordination service (etcd)',
  'identity': 'user pool (sign in)',
  'secrets': 'secret store',
  'ml-model': 'model endpoint',
  'monitoring': 'monitoring (metrics, logs, alarms)',
  'data-warehouse': 'data warehouse',
  'data-pipeline': 'data pipeline (stream job)',
})

// The calls of each part code can open by name: `rows(v)` are [code, what comes back] with the variable v; every row runs as written (items, id and name are
// example names). `down` and `slow` are the errors a call raises then. Why a closed table: a kind with no entry has no client in katta.
const CLIENTS = Object.freeze({
  'sql-database': {
    call: 'sql',
    rows: (v, name) => [
      [`${v}.execute("INSERT INTO items (id, name) VALUES (%s, %s) ON CONFLICT (id) DO NOTHING", ("a1", "Asha")).rowcount`, '1 if stored, 0 if the id is taken'],
      [`row = ${v}.execute("SELECT id, name FROM items WHERE id = %s", ("a1",)).fetchone()`, 'a tuple: row[0], row[1]; None if no row'],
      [`rows = ${v}.execute("SELECT id, name FROM items").fetchall()`, 'a list of tuples'],
      [`sql("${name}", target_session_attrs="prefer-standby").execute("SELECT id FROM items").fetchall()`, 'reads only; with replicas it may be old (test L-G17)'],
    ],
    tip: (name) => `sql("${name}", row_factory="dict") gives row["name"] instead. One value is still a tuple: ("a1",)`,
    // Why both lists: a reader must not learn at run time which time functions there are
    also: [
      'Time: now(), CURRENT_TIMESTAMP, CURRENT_DATE, t + or - interval \'5 minutes\' (seconds to weeks), make_interval(secs => %s), %s * interval \'1 second\'.',
      'Not available: months, years, extract, date_trunc, age, subtracting two times (compute it in Python), date(), ::casts.',
    ],
    // Why apart from `rows`: its lines only run together, where every row above is a call of its own
    block: (v) => [
      `with ${v}.transaction():   # all or nothing: commits at the end, rolls back if an exception leaves it`,
      `    ${v}.execute("SELECT name FROM items WHERE id = %s FOR UPDATE", ("a1",))   # others wait to change this row`,
      `    ${v}.execute("UPDATE items SET name = %s WHERE id = %s", ("B", "a1"))`,
    ],
    down: ['OperationalError'], slow: ['QueryCanceled'],
  },
  'wide-column-database': {
    call: 'cql',
    rows: (v) => [
      [`${v}.execute("INSERT INTO items (id, name) VALUES (%s, %s)", ("a1", "Asha"))`, 'writes the row, over an older one'],
      [`row = ${v}.execute("SELECT id, name FROM items WHERE id = %s", ("a1",)).one()`, 'row.name or row[1]; None if no row'],
      [`${v}.execute("INSERT INTO items (id, name) VALUES (%s, %s) IF NOT EXISTS", ("a1", "B")).was_applied`, 'False if the row is there'],
      [`${v}.execute(SimpleStatement("SELECT id, name FROM items WHERE id = %s", consistency_level=ConsistencyLevel.QUORUM), ("a1",)).one()`, 'newest if written at QUORUM or with no level; a read at ONE may be old (test L-G17)'],
    ],
    imports: ['ConsistencyLevel', 'SimpleStatement'],
    down: ['NoHostAvailable'], slow: ['ReadTimeout', 'WriteTimeout'],
  },
  cache: {
    call: 'redis',
    rows: (v) => [
      [`${v}.set("key", "value", ex=60)`, 'True; ex is the seconds it lives'],
      [`${v}.set("key", "other", nx=True)`, 'None: the key is already there'],
      [`${v}.get("key")`, 'the str, or None'],
      [`${v}.incr("visits")`, 'the new number'],
      [`${v}.delete("key")`, 'how many keys were deleted'],
    ],
    down: ['ConnectionError'], slow: ['TimeoutError'],
  },
  'key-value-store': {
    call: 'kv',
    rows: (v) => [
      [`${v}.put_item(Item={"id": "a1", "n": 1}, ConditionExpression="attribute_not_exists(id)")`, 'writes only a new item'],
      [`item = ${v}.get_item(Key={"id": "a1"}).get("Item")`, 'a dict, or None; numbers are Decimal'],
      [`${v}.update_item(Key={"id": "a1"}, UpdateExpression="ADD n :one", ExpressionAttributeValues={":one": 1})`, 'adds in one step'],
      [`${v}.update_item(Key={"id": "a1"}, UpdateExpression="ADD n :one", ExpressionAttributeValues={":one": 1}, ReturnValues="ALL_NEW")["Attributes"]["n"]`, 'the value after the change; without ReturnValues nothing comes back'],
      [`${v}.update_item(Key={"id": "a1"}, UpdateExpression="ADD tags :t", ExpressionAttributeValues={":t": {"red"}})`, 'a set: each value once; DELETE tags :t takes it out; a set cannot be empty'],
      [`${v}.get_item(Key={"id": "a1"}, ConsistentRead=True).get("Item")`, 'the newest write for sure; a plain read may be up to a second old (test L-G17)'],
      [`${v}.query(KeyConditionExpression="id = :id", ExpressionAttributeValues={":id": "a1"})["Items"]`, 'all items of one partition key, in sort key order'],
    ],
    tip: () => 'The .yaml names the key: every Key holds partition_key, and sort_key too if the table has one. A false condition raises ClientError ConditionalCheckFailedException. Also delete_item; keyword arguments only.',
    down: ['ClientError'], slow: ['ReadTimeoutError'],
  },
  'document-database': {
    call: 'docs',
    // Why the second name: docs("x") is the database when a part is called x; its collection x is what has the calls
    pick: (name) => `["${name}"]`,
    rows: (v, name) => [
      [`${v}.insert_one({"_id": "a1", "name": "Asha"})`, 'the same _id again raises DuplicateKeyError'],
      [`doc = ${v}.find_one({"_id": "a1"})`, 'a dict: doc["name"], or None'],
      [`${v}.update_one({"_id": "a1"}, {"$set": {"name": "B"}}).modified_count`, '1 if it changed'],
      [`list(${v}.find({"name": "B"}))`, 'a list of dicts'],
      [`docs("${name}", readPreference="secondaryPreferred")["${name}"].find_one({"_id": "a1"})`, 'with replicas it may be old (test L-G17); a plain read is the newest'],
    ],
    down: ['ServerSelectionTimeoutError'], slow: ['NetworkTimeout'],
  },
  'object-storage': {
    call: 'blob',
    rows: (v) => [
      [`${v}.put_object(Key="a1.txt", Body=b"hello")`, 'keyword arguments only'],
      [`data = ${v}.get_object(Key="a1.txt")["Body"].read()`, 'bytes; a missing key raises NoSuchKey'],
      [`${v}.delete_object(Key="a1.txt")`, 'no error if it is not there'],
    ],
    down: ['ClientError'], slow: ['ReadTimeoutError'],
  },
  'search-engine': {
    call: 'search',
    rows: (v, name) => [
      [`${v}.index(index="${name}", id="a1", body={"name": "Asha"})`, 'stores one document'],
      [`${v}.indices.refresh(index="${name}")`, 'new documents are found after a refresh (about 1 s)'],
      [`found = ${v}.search(index="${name}", body={"query": {"match": {"name": "asha"}}})`, 'found["hits"]["hits"][0]["_source"]'],
    ],
    down: ['OpenSearchConnectionError'], slow: ['OpenSearchConnectionTimeout'],
  },
  'realtime-gateway': {
    call: 'realtime',
    rows: (v) => [
      [`${v}.send_to_connection("c1", {"text": "hi"})`, 'a connection that is gone gets nothing, and no error'],
      [`${v}.send_to_group("room1", "hello")`, 'to every open connection of the group; also send_to_user and send_to_all'],
      [`${v}.connection_exists("c1")`, 'True or False'],
    ],
    tip: (name) => `A client gives you its connection id; realtime("${name}").add_connection_to_group("room1", id) puts it in a room (GoneException if it left).`,
    down: ['EndpointConnectionError', 'ClientError'], slow: ['ReadTimeoutError'],
  },
  notification: {
    call: 'notify',
    rows: (v) => [
      [`${v}.send_email("asha@example.com", "Hello", "Your order left")`, '{"MessageId": ...}'],
      [`${v}.send_sms("+919900000000", "Your code is 1234")`, 'the number starts with + and the country code'],
      [`${v}.send_push("device-token", "New message", title="Chat")`, 'also data={...}'],
      [`done = ${v}.send_batch([{"channel": "sms", "to": "+919900000000", "body": "hi"}])`, 'done["Successful"], done["Failed"]; up to 50'],
    ],
    tip: () => 'A bad or unreachable address raises ClientError; over the rate limit its code is Throttling.',
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  },
  workflow: {
    call: 'workflow',
    // Why the arn written out: each line must run on its own, also the ones after start_execution
    rows: (v, name) => {
      const arn = `"arn:aws:states:sim:000000000000:execution:${name}:order-1"`
      return [
        [`${v}.start_execution(name="order-1", input='{"id": 1}')["executionArn"]`, 'the same name and input again while it runs is the same run'],
        [`${v}.describe_execution(executionArn=${arn})["status"]`, '"RUNNING", "SUCCEEDED" or "FAILED"; "output" is a JSON str'],
        [`${v}.get_execution_history(executionArn=${arn})["events"]`, 'what happened, in order'],
      ]
    },
    tip: () => 'Its tasks run when time passes, not inside start_execution.',
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  },
  'vector-database': {
    call: 'vector',
    rows: (v) => [
      [`${v}.Index("articles").upsert(vectors=[{"id": "a1", "values": [0.1, 0.2, 0.3], "metadata": {"lang": "en"}}])`, `adds or replaces; up to 500; a collection ${v}.yaml lists`],
      [`found = ${v}.Index("articles").query(vector=[0.1, 0.2, 0.3], top_k=3, filter={"lang": {"$eq": "en"}}, include_metadata=True)`, 'found["matches"]: id, score, metadata'],
      [`${v}.Index("articles").fetch(ids=["a1"])`, '{"vectors": {"a1": ...}}'],
      [`${v}.Index("articles").delete(ids=["a1"])`, 'also delete_all=True or filter={...}'],
    ],
    tip: () => 'Search is exact: every vector of the namespace is compared, so a bigger collection answers more slowly.',
    down: ['ServiceException'], slow: ['ServiceException'],
  },
  'time-series-database': {
    call: 'timeseries',
    rows: (v) => [
      [`${v}.write("metrics", {"measurement": "cpu", "tags": {"host": "a"}, "fields": {"usage": 0.5}})`, `a bucket ${v}.yaml lists; a list of points writes a batch; time is now`],
      [`rows = ${v}.query("metrics", "cpu", start="-1h", tags={"host": "a"})`, 'rows[0]["_value"], rows[0]["_time"]'],
      [`means = ${v}.query("metrics", "cpu", start="-1h", every="5m", fn="mean")`, 'also sum, min, max, count, last; a row per window'],
    ],
    tip: () => 'Tags are what you filter by; fields are the values. Every distinct set of tags is a series.',
    down: ['ApiException'], slow: ['ApiException'],
  },
  'graph-database': {
    call: 'graph',
    rows: (v) => [
      [`${v}.execute_query("MERGE (a:User {id: $a}) MERGE (b:User {id: $b}) MERGE (a)-[:FOLLOWS]->(b)", a=1, b=2)`, 'one statement is one transaction'],
      [`records, summary, keys = ${v}.execute_query("MATCH (:User {id: $id})-[:FOLLOWS*1..2]->(f) RETURN f.id AS id ORDER BY id LIMIT 10", id=1)`, 'records[0]["id"]'],
      [`n = ${v}.session().run("MATCH (u:User) RETURN count(u) AS n").single()["n"]`, 'the other way, as in the Neo4j driver; also SET, DELETE, DETACH DELETE'],
    ],
    tip: () => 'Give a path pattern a bound (*1..3; 15 hops at most here). A unique property (see the file) makes finding a node by it direct.',
    down: ['ServiceUnavailable'], slow: ['ServiceUnavailable'],
  },
  'file-storage': {
    call: 'files',
    rows: (v) => [
      [`${v}.open("hello.txt", "w").write("hi")`, `under ${v}.mount of ${v}.yaml; also with ${v}.open(...) as f:`],
      [`text = ${v}.open("hello.txt").read()`, 'modes "r", "w", "a", "x" (only if new); add "b" for bytes'],
      [`names = ${v}.listdir(".")`, 'also exists, stat(path).st_size, makedirs, remove'],
      [`${v}.rename("hello.txt", "done.txt")`, 'atomic; replaces the target'],
      [`${v}.flock(${v}.open("job.lock", "w"), ${v}.LOCK_EX | ${v}.LOCK_NB)`, 'BlockingIOError when another holds it; LOCK_UN or close lets go'],
    ],
    tip: () => 'Write a temporary file and rename it, so a reader never sees half a file.',
    down: ['OSError'], slow: ['TimeoutError'], builtinErrors: true,
  },
  'coordination-service': {
    call: 'coordination',
    rows: (v) => [
      [`${v}.put("config/limit", "10")`, 'a new revision; values are stored as bytes'],
      [`value, meta = ${v}.get("config/limit")`, 'value b"10" (None if absent); meta.version, meta.mod_revision'],
      [`${v}.replace("config/limit", "10", "20")`, 'compare-and-set: False if it is no longer "10"'],
      [`${v}.put("workers/w1", "up", lease=${v}.lease(10))`, 'gone after 10 s unless the lease is refreshed'],
      [`got = ${v}.lock("report", ttl=30).acquire(timeout=0)`, 'True for one caller; release() when done, or it expires'],
      [`leader = ${v}.election("sender", ttl=10).campaign("w1")`, 'True for the one leader; refresh() keeps it'],
    ],
    tip: () => 'Keep small facts here (locks, the leader, settings), not the data of the service. It needs a majority of its members.',
    down: ['ConnectionFailedError'], slow: ['ConnectionTimeoutError'],
  },
  queue: {
    call: 'queue',
    rows: (v) => [
      [`${v}.send_message(MessageBody="hello")`, 'the body is a str; a worker gets it'],
      [`got = ${v}.receive_message(MaxNumberOfMessages=1).get("Messages", [])`, 'only to read it yourself'],
    ],
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  },
  pubsub: {
    call: 'topic',
    rows: (v) => [[`${v}.publish(Message="hello")`, 'every subscriber gets a copy']],
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  },
  'event-stream': {
    call: 'stream',
    rows: (v) => [[`${v}.send(key="a1", value="hello").get()`, 'one key stays in one partition, in order; get() waits until stored']],
    down: ['KafkaTimeoutError'], slow: ['KafkaTimeoutError'],
  },
  identity: {
    call: 'identity',
    rows: (v) => [
      [`${v}.sign_up(Username="asha", Password="sample-password")["UserConfirmed"]`, 'True; UsernameExistsException if the name is taken'],
      [`${v}.initiate_auth(AuthFlow="USER_PASSWORD_AUTH", AuthParameters={"USERNAME": "asha", "PASSWORD": "sample-password"})["AuthenticationResult"]`, 'AccessToken, RefreshToken, ExpiresIn'],
    ],
    // Why apart from `rows`: each line needs the tokens of the first
    block: (v) => [
      `t = ${v}.initiate_auth(AuthFlow="USER_PASSWORD_AUTH", AuthParameters={"USERNAME": "asha", "PASSWORD": "sample-password"})["AuthenticationResult"]`,
      `${v}.verify_token(AccessToken=t["AccessToken"])["Username"]   # checks the signed token itself: no request to the pool`,
      `${v}.get_user(AccessToken=t["AccessToken"])["Username"]   # asks the pool: NotAuthorizedException if expired or revoked`,
      `${v}.initiate_auth(AuthFlow="REFRESH_TOKEN_AUTH", AuthParameters={"REFRESH_TOKEN": t["RefreshToken"]})   # a new access token`,
      `${v}.revoke_token(Token=t["RefreshToken"])   # also global_sign_out(AccessToken=...)`,
    ],
    tip: () => 'Check the token of each request with verify_token. Every get_user is a request to the pool, which has a quota.',
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  },
  secrets: {
    call: 'secrets_manager',
    rows: (v) => [
      [`${v}.get_secret_value(SecretId="db_password")["SecretString"]`, 'a name the .yaml lists; VersionStage="AWSPREVIOUS" reads the one before'],
      [`${v}.rotate_secret(SecretId="db_password")["VersionId"]`, 'a new version; also put_secret_value(SecretId=..., SecretString=...)'],
    ],
    tip: () => 'Keep the value in a variable of your server for a while: every read is a request, with a quota.',
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  },
  'ml-model': {
    call: 'ml_model',
    rows: (v) => [
      [`${v}.generate("How long do refunds take?", max_tokens=100)["text"]`, 'the answer the .yaml gives for a word in the prompt; ["usage"] counts the tokens'],
      [`${v}.predict([{"age": 30}])["predictions"]`, 'one score for each instance'],
    ],
    tip: () => 'A call takes seconds and the quota is in tokens: keep answers you already have.',
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  },
  monitoring: {
    call: 'monitoring',
    rows: (v) => [
      [`${v}.increment("orders")`, 'adds 1; also increment(name, n)'],
      [`${v}.gauge("queue_depth", 12)`, 'a value now; timing(name, ms) for durations'],
      [`${v}.log("order placed", level="INFO")`, 'one log line'],
    ],
    tip: () => 'Each call is a request. Guard it with try/except if a request must not fail because of monitoring.',
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  },
  'data-warehouse': {
    call: 'warehouse',
    rows: (v) => [
      [`${v}.load_rows("events", [{"name": "view", "user_id": "u1"}])`, 'a batch, all or nothing; one call for many rows'],
      [`rows = ${v}.query("SELECT name, count(*) AS n FROM events GROUP BY name")`, 'dicts: rows[0]["n"]; rows.total_bytes_processed is what it read'],
    ],
    tip: () => 'For reports, not for request paths: a query takes seconds and the quota is small.',
    down: ['EndpointConnectionError'], slow: ['ReadTimeoutError'],
  },
})

// What code calls over HTTP (templates.js CALLABLE), the parts that pass a request on, and those of them that answer 502 when everything behind is down
// (a firewall does not: the refused connection reaches the caller)
const HTTP = new Set(['server', 'load-balancer', 'api-gateway', 'cdn', 'waf', 'external-service'])
const FRONT = new Set(['load-balancer', 'api-gateway', 'cdn', 'waf'])
const BAD_GATEWAY = new Set(['load-balancer', 'api-gateway', 'cdn'])
// Why a cap: a server with many endpoints must not push the reader's own code off the screen
const MAX_EXAMPLES = 3
// The column types the schema files take (parts/sql_schema.py, parts/widecol_cql.py); the test builds a table with each
const SQL_TYPES = Object.freeze(['TEXT', 'VARCHAR(80)', 'INTEGER', 'BIGINT', 'SERIAL', 'BOOLEAN', 'DOUBLE PRECISION', 'TIMESTAMPTZ', 'DATE', 'UUID', 'JSONB', 'BYTEA'])
const CQL_TYPES = Object.freeze(['text', 'int', 'bigint', 'boolean', 'double', 'timestamp', 'uuid', 'timeuuid', 'blob'])
// Why listed: the policy is the one setting of a cache file whose values a reader cannot guess
const POLICIES = Object.freeze(['noeviction', 'allkeys-lru', 'volatile-lru', 'allkeys-lfu', 'volatile-ttl', 'allkeys-random'])

// A sample value of a body field, and the example call of one endpoint with every {name} of its path filled in
const sample = (shape) => ({ integer: '1', number: '1.5', boolean: 'True', list: '[]', object: '{}' })[shape?.type] || '"text"'
const httpRow = (v, e) => {
  const path = e.path.replace(/\{[^}]+\}/g, 'abc')
  const method = e.method.toLowerCase()
  const fields = Object.entries(e.request?.body?.fields || {}).filter(([, s]) => !s.optional)
  const body = e.request?.body && !['get', 'delete'].includes(method) ? `, json={${fields.map(([k, s]) => `"${k}": ${sample(s)}`).join(', ')}}` : ''
  return [`r = ${v}.${method}("${path}"${body})`, 'r.status_code, r.json()']
}

// The endpoints a call to `stem` can reach: what a server serves, or what the servers behind a front part serve. Why `seen`: arrows may form a loop
const answers = (stem, byStem, out, seen = new Set()) => {
  if (seen.has(stem)) return []
  seen.add(stem)
  const part = byStem.get(stem)
  if (!part) return []
  if (part.block === 'server' || part.block === 'function') return part.serves || []
  return [...new Set((out.get(stem) || []).flatMap((to) => answers(to, byStem, out, seen)))]
}

const codeLine = ([line, note]) => `  ${line}   # ${note}`
// What the caller gets through a front part when everything behind it is down. A balancer, here or further on (the front parts pass its answer through),
// says 502 only until its health checks notice, then 503; a gateway or CDN with none behind it keeps saying 502, and a WAF lets the refused connection through
const balancerBehind = (stem, byStem, out, seen = new Set()) => {
  if (seen.has(stem)) return false
  seen.add(stem)
  const { block } = byStem.get(stem)
  return block === 'load-balancer' || (FRONT.has(block) && (out.get(stem) || []).some((next) => balancerBehind(next, byStem, out, seen)))
}
const allDown = (to, byStem, out) => {
  if (!FRONT.has(to.block)) return []
  const balanced = balancerBehind(to.stem, byStem, out)
  if (!balanced && !BAD_GATEWAY.has(to.block)) return []
  return [
    `  If everything behind it is down, r.status_code is 502${balanced ? ', then 503 once the balancer\'s health checks notice' : ''}.`,
    // Why said: the one case where a call still works with nothing behind it
    ...(to.block === 'cdn' ? ['  An answer the CDN still holds is given as before.'] : []),
  ]
}
const raises = (down, slow) => `  Down: raises ${down.join(', ')}. Too slow: raises ${slow.join(' or ')}.`

// Why said: a reader who sets shards or replicas on the canvas asks whether uniqueness and fresh reads still hold. The simulator keeps one copy of the data
// whatever the sizes are (they only change what the load can be), so both do. `sizes`: what the canvas says about the part
const SCALED = Object.freeze({
  'sql-database': ['row', 'PRIMARY KEY and UNIQUE'],
  'document-database': ['document', '_id and unique indexes'],
})
const scaled = (part) => {
  const { block, sizes } = part
  // Why not for a part with its cloud's own library: Cosmos DB, for one, keeps ids unique only within a partition the reader picks, and its own note says so
  if (!Object.hasOwn(SCALED, block) || rowOf(part)?.open) return []
  const [item, unique] = SCALED[block]
  return [
    ...(sizes?.shards > 1 ? [`Shards: each ${item} lives on one shard, picked for you (no shard key). ${unique} still hold across all shards.`] : []),
    // Why apart for documents: pymongo's readPreference can ask a replica, which may be behind
    ...(sizes?.replicas > 0 ? [block === 'document-database'
      ? 'Replicas: they serve a read that has a secondary readPreference, which may be old (test L-G17); without one a read after a write still sees it here.'
      : 'Replicas: they serve a connection made with target_session_attrs="prefer-standby", which may be old (test L-G17); without one a read after a write still sees it here.'] : []),
  ]
}

// The note of one part a code file has an arrow to, or null when there is nothing to call
const partBlock = (to, { byStem, out, endpoints }) => {
  const head = `${to.stem}: ${KIND[to.block]}`
  const client = CLIENTS[to.block]
  if (client) {
    const errors = [...new Set([...client.down, ...client.slow])]
    return [
      head,
      // Why: some clients raise Python's own errors, which are not imported
      `  from katta import ${[client.call, ...(client.imports || []), ...(client.builtinErrors ? [] : errors)].join(', ')}`,
      `  ${to.stem} = ${client.call}("${to.name}")${client.pick ? client.pick(to.name) : ''}`,
      ...client.rows(to.stem, to.name).map(codeLine),
      ...(client.block ? client.block(to.stem).map((line) => `  ${line}`) : []),
      ...(client.tip ? [`  ${client.tip(to.name)}`] : []),
      ...(client.also || []).map((line) => `  ${line}`),
      raises(client.down, client.slow),
    ]
  }
  // Why only AWS: katta.aws has Lambda's invoke, which calls a function by name
  if (to.component === 'aws.lambda') {
    return [head, '  from katta.aws import boto3, ClientError', `  boto3.client("lambda").invoke(FunctionName="${to.name}", Payload=b"{}")   # InvocationType="Event" to not wait`]
  }
  if (to.block === 'function') return [head, '  Code cannot call a function by name: put an API gateway or a queue between them.']
  if (!HTTP.has(to.block)) return null
  const outside = to.block === 'external-service'
  const keys = outside ? [] : answers(to.stem, byStem, out)
  const list = (endpoints || []).filter((e) => keys.includes(`${e.method} ${e.path}`))
  const names = list.map((e) => `${e.method} ${e.path}`)
  const rows = outside
    ? [[`r = ${to.stem}.get("/status")`, `it answers the calls ${to.stem}.yaml lists`]]
    : list.length ? list.slice(0, MAX_EXAMPLES).map((e) => httpRow(to.stem, e)) : [[`r = ${to.stem}.get("/")`, 'it serves no endpoint yet']]
  return [
    `${head}${names.length ? `. It answers ${names.join(', ')}` : ''}`,
    '  from katta import http, httpx',
    `  ${to.stem} = http("${to.name}")`,
    ...rows.map(codeLine),
    ...allDown(to, byStem, out),
    raises(['httpx.ConnectError'], ['httpx.ReadTimeout']),
  ]
}

// ---- parts drawn as a cloud service ----------------------------------------------------------------------------------

// Why own keys only: a component id is the reader's text, and "constructor" must not find a row
const rowOf = (p) => (p && Object.hasOwn(CLOUDS, p.component) ? CLOUDS[p.component] : null)
// A file without its comments. Why: the note at the top names keys and classes too
const bare = (text) => text.replace(/#.*$/gm, '')
// Whether a settings file says `key:`, with that value when one is given
const declares = (text, key, value) => new RegExp(`(?:^[ \\t]*(?:-[ \\t]+)?|[{,][ \\t]*)["']?${key}["']?[ \\t]*:${value ? `[ \\t]*["']?${value}(?![\\w-])` : ''}`, 'm').test(bare(text))
// Whether a part's own file is in its cloud's shape: code that makes the app, or settings with the name and keys the library's calls need. Why `row.declares`
// and the plain word for its needs: a .cql file is not `key:` text
const hasShape = (row, p, name) => (row.app
  ? (row.app.mark || new RegExp(`\\b${row.app.class}[ \\t]*\\(`)).test(bare(p.text))
  : row.declares
    ? row.declares(p.text, name) && (row.needs || []).every(([word]) => new RegExp(`\\b${word}\\b`).test(p.text))
    : declares(p.text, name) && (row.needs || []).every(([key, value]) => declares(p.text, key, value)))

// The one answer to which shape a part has, read from what is there and never guessed. A part drawn as a cloud service is that service, unless it has a
// file and the reader edited it or one of `around` (the parts with an arrow to or from it): then it stays what its own file is now, so code and settings
// the reader wrote keep working. `kept` marks a file that is already the cloud's; a generic part has no component, so everything treats it as its kind
const shaped = (p, around) => {
  const row = rowOf(p)
  if (!row) return p
  const name = row.name?.(p.stem) ?? p.name
  if (p.text === undefined || !(p.edited || around.some((other) => other.edited))) return { ...p, name }
  if (hasShape(row, p, name)) return { ...p, name, kept: true }
  // Why the cloud's name when the file declares only that one (its keys differ): katta's client must still find it
  return { ...p, component: undefined, name: !declares(p.text, p.name) && declares(p.text, name) ? name : p.name }
}

// What reaches a function over HTTP: a client, or any part that sends a request on
const sendsHttp = (p) => p.block === 'client' || p.block === 'server' || p.block === 'function' || p.block === 'worker' || p.block === 'dns' || HTTP.has(p.block)

// The settings key that names whom a schedule or a subscription calls
const TARGET_KEY = Object.freeze({ scheduler: 'target', pubsub: 'to' })
// Why: an edited file is never rewritten, and a trigger for a function it does not name is refused
const isNamed = (self, feed) => !feed.edited || !TARGET_KEY[feed.block] || declares(feed.text, TARGET_KEY[feed.block], self.stem)

// Whether a function part is its cloud's app of declared functions. A file that already is one stays one. Why every arrow into a new one must have a
// trigger: the app does not build with one that has none, so a part fed by a service with no trigger (a generic queue) starts from the plain handler
const isApp = (self, from) => self.block === 'function' && Boolean(rowOf(self)?.app) &&
  (self.kept || from.every((p) => sendsHttp(p) || (isNamed(self, p) && (p.block === 'scheduler' || Boolean(triggerOf(self, p))))))

// Why the same library: an app's trigger is written in its own cloud's decorators
const triggerOf = (self, feed) => (rowOf(feed)?.module === rowOf(self).module ? rowOf(feed).trigger : undefined)

// The functions of an app: its HTTP routes, one per feed and one timer. Why every endpoint when it serves none: the callers that reach it must find a route
const appOf = (self, from, endpoints) => {
  const { app } = rowOf(self)
  const reached = from.some(sendsHttp)
  const served = endpoints.filter((e) => (self.serves || []).includes(`${e.method} ${e.path}`))
  const routes = (served.length || !reached ? served : endpoints).map((e) => ({ endpoint: e, ...app.route(e.method, e.path) }))
  if (reached && !routes.length) routes.push(app.any)
  const feeds = new Map()
  for (const p of from) {
    const trigger = triggerOf(self, p)
    const name = trigger && (trigger.one ?? `on_${p.stem}`)
    if (trigger && !feeds.has(name)) feeds.set(name, { decorator: trigger.decorator(p.name), name, param: trigger.param, from: p })
  }
  const timers = from.filter((p) => p.block === 'scheduler')
  return { routes, feeds: [...feeds.values()], timer: timers.length ? { ...app.timer, from: timers } : null }
}

// The functions written in the starting file. Why one where the cloud runs one entry point per part (`app.one`): an event function when one feed is all
// that reaches it, else one HTTP function, which every request, push, task and schedule arrives at. It is named like the part, so it is the entry point
const fileApp = (self, from, endpoints) => {
  const made = appOf(self, from, endpoints)
  const { app } = rowOf(self)
  if (!app.one || !(made.routes.length || made.feeds.length || made.timer)) return made
  const [feed] = made.feeds
  if (!made.routes.length && !made.timer && made.feeds.length === 1 && !triggerOf(self, feed.from).http) return { routes: [], feeds: [{ ...feed, name: self.stem }], timer: null }
  return { routes: [{ ...app.any, name: self.stem }], feeds: [], timer: null }
}

// What the functions of an app are handed, one paragraph per way in
const appBlock = (self, from, endpoints) => {
  const { app } = rowOf(self)
  const made = appOf(self, from, endpoints)
  const sections = []
  const written = app.one ? fileApp(self, from, endpoints) : made
  const event = app.one && written.feeds.length === 1
  const name = (given) => (app.one ? self.stem : given)
  if (made.routes.length) sections.push([app.one ? `${self.stem} is run with each HTTP request.` : 'A route is run with each HTTP request that matches it.', ...app.httpLines])
  for (const f of made.feeds) {
    const trigger = triggerOf(self, f.from)
    // Why the push form: a function that also answers HTTP is handed a message as a request
    const lines = app.one && !event && !trigger.http ? trigger.push : trigger.lines
    sections.push([`${name(f.name)} runs for the messages of ${f.from.stem}.`, ...lines])
  }
  if (made.timer) sections.push([`${name(made.timer.name)} runs when ${made.timer.from.map((p) => `${p.stem}.yaml`).join(' or ')} says.`, ...app.timerLines])
  if (!sections.length) return ['Nothing calls this function yet: draw an arrow to it from an API gateway, a queue, a topic or a scheduler.']
  return sections.flatMap((lines, i) => (i ? ['', ...lines] : lines))
}

// The one feed a worker reads: the first queue or stream, as the judge picks it. Why one search for both: not the queue whenever there is one
const feedOf = (from) => from.find((p) => p.block === 'queue' || p.block === 'event-stream')

// What the drawing changes in the line that opens a part and in its settings file. Why base64 and a poison queue only here: a queue read by a cloud
// function (and by no worker) is read as that host reads it
const optionsOf = (part, byStem, out, into) => {
  // the parts a queue has arrows to: the ones that read it
  const readers = (out.get(part.stem) || []).map((stem) => byStem.get(stem))
  const hosted = !readers.some((p) => p.block === 'worker') && readers.some((p) => isApp(p, (into.get(p.stem) || []).map((stem) => byStem.get(stem))))
  // Why `target`: a Cloud Tasks queue's example call is a request to the part it sends to
  return { base64: hosted, poison: hosted, target: readers.find((p) => p.block === 'server' || p.block === 'function')?.stem }
}

// The note of one cloud part a code file has an arrow to: its library's calls, then the generic client that also works
const cloudBlock = (to, row, options) => {
  const generic = CLIENTS[to.block]
  return [
    `${to.stem}: ${row.kind}`,
    // Why cut at the dot: an error may be named inside an imported module (exceptions.NotFound)
    `  from ${row.module} import ${[...new Set([...row.uses(options), ...(row.down || []), ...(row.slow || [])].map((n) => n.split('.')[0]))].join(', ')}`,
    `  ${row.open(to.stem, to.name, options)}`,
    ...row.rows(to.stem, to.name, options).map(codeLine),
    ...(row.block ? row.block(to.stem, to.name).map((line) => `  ${line}`) : []),
    ...(row.down ? [raises(row.down, row.slow)] : []),
    // Why not always: katta has no client of its own for a scheduler
    ...(generic ? [`  Also works: from katta import ${generic.call}; ${to.stem} = ${generic.call}("${to.name}")${generic.pick ? generic.pick(to.name) : ''}${options.base64 ? ', sending base64 text' : ''}`] : []),
  ]
}

// ---------------------------------------------------------------------------------------------------------------------

// What calls a function or a worker, and what it is handed. `from`: the parts with an arrow to it, in the order the judge picks them (submit/drawing.js
// settingsOf takes the first feed by the drawing's part ids)
const callerBlock = (self, from, endpoints) => {
  if (self.block === 'data-pipeline') {
    const feed = from.find((p) => p.block === 'event-stream') || from.find((p) => p.block === 'object-storage')
    if (!feed) return ['Nothing feeds this pipeline yet: draw an arrow to it from an event stream or a bucket.']
    return [`transform(record) runs once for each ${feed.block === 'event-stream' ? 'record' : 'new object'} of ${feed.stem}. Return a row, a list of rows, or None.`,
      feed.block === 'event-stream' ? '  record.key, record.value   # both str' : '  record["Key"], record["Body"]   # the name and the bytes',
      'write(window_start, rows) runs once per window of WINDOW_SECONDS (default 60): store the rows there.',
      '  At least once: after a failure the window is read and written again, so writing twice must be safe.']
  }
  const queue = from.find((p) => p.block === 'queue')
  if (self.block === 'worker') {
    const feed = feedOf(from)
    const worker = rowOf(feed)?.worker
    if (worker) return [`on_message runs once for each message of ${feed.stem}. msg is a ${worker.type}.`, ...worker.lines]
    const stream = feed?.block === 'event-stream' ? feed : null
    if (feed?.block === 'queue') {
      return [`on_message runs once for each message of ${feed.stem}.`,
        '  msg["Body"]   # the str that was sent',
        '  msg["Attributes"]["ApproximateReceiveCount"]   # how often it was handed out, a str',
        '  Return: the message is deleted. Raise: it comes back after the visibility timeout.']
    }
    if (stream) {
      return [`on_message runs once for each record of ${stream.stem}.`,
        '  msg.key, msg.value   # both str',
        '  msg.topic, msg.partition, msg.offset',
        '  Return: done. Raise: the same record comes again, and the ones behind it wait.']
    }
    return ['Nothing sends to this worker yet: draw an arrow to it from a queue or an event stream.']
  }
  if (isApp(self, from)) return appBlock(self, from, endpoints)
  // Why the queue first only here: for a function the judge does the same
  const by = queue || from.find((p) => p.block === 'pubsub' || p.block === 'scheduler')
  // Why first: these two hand a Lambda function their own event shapes, which the judge does once a file imports katta.aws
  if (by?.component === 'aws.eventbridge') return [`lambda_handler runs for each event a rule of ${by.stem} matches (import from katta.aws).`, '  event["detail"], event["source"], event["detail-type"]']
  const shards = !by && from.find((p) => p.component === 'aws.kinesis-data-streams')
  if (shards) return [`lambda_handler runs for the records of ${shards.stem} (import from katta.aws).`, '  base64.b64decode(event["Records"][0]["kinesis"]["data"])   # the bytes that were put', '  Return: done. Raise: the batch comes again.']
  if (by?.block === 'queue') return [`handler runs for the messages of ${by.stem}.`, '  event["Records"][0]["body"]   # the str that was sent', '  Return: deleted. Raise: the message comes back.']
  if (by?.block === 'pubsub') return [`handler runs for each message published to ${by.stem}.`, '  event["Records"][0]["Sns"]["Message"]   # the str that was published']
  if (by?.block === 'scheduler') return [`${by.stem}.yaml calls handler on its schedule.`, '  event   # the payload written for that schedule']
  const front = from.find((p) => FRONT.has(p.block))
  if (front) {
    return [`${front.stem} calls handler with each HTTP request.`,
      '  event["requestContext"]["http"]["method"], event["rawPath"]',
      '  event.get("body")   # the request body as a str, or None',
      '  return {"statusCode": 200, "body": "text"}']
  }
  return ['Nothing calls this function yet: draw an arrow to it from an API gateway, a queue, a topic or a scheduler.']
}

// The parts a settings file may send on to: compute first, else whatever can answer (as templates.js `behind`)
const behind = (targets) => {
  const compute = targets.filter((p) => p.block === 'server' || p.block === 'function')
  return compute.length ? compute : targets.filter((p) => HTTP.has(p.block))
}

// How a settings file names a part it sends to. Why the queue's own name: a queue is looked up by it, and a part with a second queue has no other
const targetName = (p) => (p.block === 'queue' ? p.name : p.stem)

// What each settings or schema file may say: { does, lines } where `lines` is a whole file that builds, naming the settings and their defaults
const FILES = Object.freeze({
  'sql-database': () => ({
    does: 'the tables of this database. CREATE TABLE and CREATE INDEX only; tables start empty.',
    lines: ['CREATE TABLE example (', '    id       TEXT PRIMARY KEY,', '    name     VARCHAR(80) NOT NULL UNIQUE,', '    total    INTEGER NOT NULL DEFAULT 0 CHECK (total >= 0),',
      '    made_at  TIMESTAMPTZ NOT NULL DEFAULT now()', ');', 'CREATE INDEX example_made_at ON example (made_at);'],
    also: `Column types: ${SQL_TYPES.join(', ')}.`,
  }),
  'wide-column-database': () => ({
    does: 'the tables of this database. CREATE TABLE only.',
    lines: ['CREATE TABLE example (', '    room text,', '    at   timestamp,', '    body text,', '    PRIMARY KEY (room, at)', ') WITH CLUSTERING ORDER BY (at DESC)', '  AND default_time_to_live = 0;'],
    also: `Column types: ${CQL_TYPES.join(', ')}.`,
  }),
  cache: () => ({
    does: 'how the cache uses its memory.',
    lines: ['maxmemory: 1gb', 'maxmemory-policy: allkeys-lru   # default volatile-lru'],
    also: `Policies: ${POLICIES.join(', ')}.`,
  }),
  queue: (self) => ({
    does: 'the queues and their rules.',
    lines: ['queues:', `  ${self.name}:`, '    type: standard                     # or fifo', '    visibility_timeout_seconds: 30     # default 30', '    delay_seconds: 0                   # default 0',
      '    message_retention_seconds: 345600  # default 4 days', `    dead_letter: {queue: ${self.name}_dlq, max_receive_count: 3}   # default none`, `  ${self.name}_dlq: {}`],
  }),
  pubsub: (self, targets) => {
    const to = targets.find((p) => p.block === 'queue' || p.block === 'function')
    return {
      does: 'the topics and who gets each message.',
      lines: ['topics:', `  ${self.name}:`, '    type: standard   # or fifo', ...(to ? ['    subscriptions:', `      - to: ${targetName(to)}   # filter: {kind: [paid]} sends only those`] : ['    subscriptions: []   # - to: a queue or a function'])],
    }
  },
  'event-stream': (self) => ({
    does: 'the topics of this stream.',
    lines: ['topics:', `  ${self.name}:`, '    retention_hours: 24          # default 24', '    consumer_groups: [readers]   # optional'],
  }),
  'key-value-store': (self) => ({
    does: 'the tables and their keys.',
    lines: ['tables:', `  ${self.name}:`, '    partition_key: {name: id, type: S}   # required; S text, N number, B bytes', '    sort_key: {name: at, type: N}        # optional', '    ttl_attribute: expires_at            # optional, in Unix seconds', '    stream: NEW_AND_OLD_IMAGES           # optional; also KEYS_ONLY, NEW_IMAGE, OLD_IMAGE'],
    also: 'Changes to a worker: `stream:` and arrows store -> event stream -> worker. msg.value is JSON {"eventName": "INSERT" | "MODIFY" | "REMOVE", "table", "Keys", "NewImage", "OldImage"} (the images the stream: value asks for), msg.key the partition key.',
  }),
  'document-database': (self) => ({
    does: 'the collections and their indexes.',
    lines: ['collections:', `  ${self.name}:`, '    indexes:                # optional', '      - keys: {user: 1, at: -1}', '      - keys: {code: 1}', '        unique: true        # default false',
      '    ttl: {field: expires_at, expire_after_seconds: 0}   # optional'],
  }),
  'object-storage': (self) => ({
    does: 'the buckets.',
    lines: ['buckets:', `  ${self.name}:`, '    versioning: false   # default false', '    lifecycle:          # optional: delete old objects', '      - {prefix: tmp/, expire_after_days: 7}'],
  }),
  'realtime-gateway': () => ({
    does: 'the gateway. Clients connect to it themselves; your code only sends.',
    lines: ['auto_join: []   # groups every new connection is put in'],
  }),
  notification: () => ({
    does: 'the sending limits. A limit may only be lower than the provider allows.',
    lines: ['rate_limit_per_s: {sms: 5}   # push, email, sms'],
  }),
  workflow: (self, targets) => {
    const to = targets.find((p) => ['function', 'queue', 'pubsub'].includes(p.block))
    return {
      does: 'the steps of the workflow, in Amazon States Language (Task, Wait, Pass, Succeed, Fail).',
      lines: to
        ? ['StartAt: Work', 'States:', '  Work:', '    Type: Task', `    Resource: ${targetName(to)}   # a server is written "name POST /path"`,
          '    Retry: [{ErrorEquals: [States.ALL], IntervalSeconds: 1, MaxAttempts: 3, BackoffRate: 2}]', '    ResultPath: $.work', '    Next: Pause', '  Pause: {Type: Wait, Seconds: 60, Next: Done}', '  Done: {Type: Succeed}']
        : ['StartAt: Pause   # draw an arrow to a function, a queue or a topic to add a Task', 'States:', '  Pause: {Type: Wait, Seconds: 60, Next: Done}', '  Done: {Type: Succeed}'],
    }
  },
  'vector-database': () => ({
    does: 'the collections.',
    lines: ['collections:', '  articles: {dimension: 3, metric: cosine}   # cosine, dot or euclidean'],
  }),
  'time-series-database': () => ({
    does: 'the buckets and how long they keep points.',
    lines: ['buckets:', '  metrics: {retention: 30d}   # s, m, h or d; left out: for ever'],
  }),
  'graph-database': () => ({
    does: 'the uniqueness constraints.',
    lines: ['constraints:', '  - {label: User, property: id}'],
  }),
  'file-storage': (self) => ({
    does: 'where the file system is mounted.',
    lines: [`mount: /mnt/${self.stem}   # the default`],
  }),
  'coordination-service': () => ({ does: 'nothing to set: the members are set on the canvas.', lines: ['{}'] }),
  'search-engine': (self) => ({
    does: 'the indexes and their fields.',
    lines: ['indexes:', `  ${self.name}:`, '    fields:', '      name: {type: text}      # or keyword, integer, float, date, boolean, geo_point', '    refresh_interval: 1s      # default 1s'],
  }),
  scheduler: (self, targets) => {
    const to = targets.find((p) => ['function', 'queue', 'pubsub'].includes(p.block))
    return {
      does: 'what to call, and when (UTC).',
      lines: to
        ? ['schedules:', '  nightly:', '    cron: "0 3 * * *"       # or every: 5 minutes', `    target: ${targetName(to)}`, '    payload: {job: nightly}  # what the target is handed', '    duplicate_fire: false    # default false']
        : ['schedules: {}   # draw an arrow to a function, a queue or a topic first'],
    }
  },
  'external-service': (self) => ({
    does: 'an outside service the judge plays. List every call your code makes to it.',
    lines: ['outside_service:', `  name: ${self.stem}`, '  endpoints:', '    - route: "GET /status"', '      success: { status: 200, body: { status: string } }', '      idempotency_key: supported   # or required: send headers={"Idempotency-Key": "a1"}; a repeat does nothing new'],
    // Why said: the judge writes the problem's figure over any rate_limit of this file (build.js setOutsideRates)
    also: 'How many calls a second it takes is fixed by the problem (100 if it names none): a rate_limit written here changes nothing.',
  }),
  'load-balancer': (self, targets) => {
    const to = behind(targets)[0]?.stem
    return {
      does: 'where each request is sent. The first rule that matches wins.',
      lines: ['load_balancer:', '  rules:', ...(to ? ['    - match: { method: GET, path: "/items/*" }', `      forward_to: ${to}`, `    - forward_to: ${to}`, '  target_groups:', `    ${to}: {}`] : ['    - fixed_response: { status: 503, body: "no server" }', '  target_groups: {}'])],
    }
  },
  'api-gateway': (self, targets) => {
    const to = behind(targets)[0]?.stem
    return { does: 'which part each route goes to.', lines: ['api_gateway:', ...(to ? ['  routes:', '    - route: "GET /items/{id}"', `      target: ${to}`] : ['  routes: []'])] }
  },
  cdn: (self, targets) => ({
    does: 'what the CDN keeps, and for how long. It keeps nothing until a behavior says so.',
    lines: ['cdn:', `  origin: ${behind(targets)[0]?.stem || targets[0]?.stem || 'none'}`, '  behaviors:', '    - path: "*"', '      cache: false   # true keeps answers', '      ttl: {default_seconds: 60}', '      error_ttl_seconds: 10   # default 10: a 404, 500 or other error answer is kept this long; 0 keeps none'],
  }),
  waf: () => ({ does: 'firewall rules, top to bottom.', lines: ['waf:', '  mode: prevention        # or detection', '  default_action: allow   # or block', '  rules: []'] }),
  dns: (self, targets) => ({
    does: 'names that point to parts.',
    lines: ['dns:', '  zone: example.test', ...(targets[0] ? ['  records:', '    - name: api', '      type: ALIAS', `      target: ${targets[0].stem}`, '      ttl_seconds: 60'] : ['  records: []'])],
  }),
  identity: () => ({
    does: 'how long tokens last.',
    lines: ['access_token_seconds: 3600   # default', 'refresh_token_days: 30       # default'],
  }),
  secrets: () => ({
    does: 'the secrets, with sample values. Never write a real one.',
    // Why no number set: each cloud service has its own limit (services.yaml), and one above it is refused
    lines: ['secrets:', '  db_password: sample-password', '# rate_limit_per_s: 100   # optional: reads a second, only lower than the provider allows'],
  }),
  'ml-model': () => ({
    does: 'the answers the model gives.',
    lines: ['answers:', '  - {contains: refund, text: Refunds take five days.}', 'default_answer: I do not know.', 'predictions:', '  - {input: {age: 30}, output: 0.2}', 'default_prediction: 0.5'],
  }),
  monitoring: () => ({
    does: 'the alarms.',
    lines: ['alarms:', '  too_many_errors: {metric: errors, stat: sum, above: 5, period_seconds: 60}   # or below; average, max, min, count'],
  }),
  'data-warehouse': () => ({
    does: 'the tables. CREATE TABLE only; a warehouse enforces no keys.',
    lines: ['CREATE TABLE events (', '    name    text,', '    user_id text,', '    at      timestamptz DEFAULT now()', ');'],
  }),
})

// The file type of each kind; every other kind has a .yaml file
const EXT = Object.freeze({ server: 'py', function: 'py', worker: 'py', 'data-pipeline': 'py', 'sql-database': 'sql', 'data-warehouse': 'sql', 'wide-column-database': 'cql' })

// A starting file that is the same as the note's example. Why shared: one text, so the two cannot disagree
const fromFiles = (block) => (self) => {
  const { does, lines } = FILES[block](self)
  return { about: does, lines }
}

// The kinds whose starting file, client line and words the page takes from here and not from its own tables (owner, 2026-12-23: a further kind needs no web
// change). A row: `start(self, targets)` -> { about, lines } of its starting .yaml file; `words` the trace's operation names as a reader reads them;
// `socket` when an arrow from a caller is an open connection and not the way requests come in (build/canvas.js entryArrows)
const MANAGED = Object.freeze({
  'realtime-gateway': {
    socket: true,
    start: () => ({ about: 'the realtime gateway. Its nodes are set on the canvas.', lines: ['auto_join: []   # groups every new connection is put in, e.g. [everyone]'] }),
    words: {
      send_to_connection: 'send to one connection', send_to_group: 'send to a group', send_to_user: 'send to a user', send_to_all: 'send to everyone',
      add_connection_to_group: 'put a connection in a group', remove_connection_from_group: 'take a connection out of a group',
      connection_exists: 'ask if a connection is open', close_connection: 'close a connection',
    },
  },
  notification: {
    start: () => ({ about: 'the sending limits. Empty means the limits of the service.', lines: ['rate_limit_per_s: {}   # e.g. {sms: 5}; push, email or sms'] }),
    words: { send_push: 'send a push message', send_email: 'send an email', send_sms: 'send a text message', send_batch: 'send a batch of messages' },
  },
  workflow: {
    // Why a Pass state and the Task only as a comment: the file must build and do nothing until the reader writes their steps
    start: (self, targets) => {
      const to = targets.find((p) => ['function', 'queue', 'pubsub'].includes(p.block))
      return {
        about: 'the steps of the workflow (Task, Wait, Pass, Succeed, Fail).',
        lines: ['StartAt: Start', 'States:', '  Start: {Type: Pass, End: true}', ...(to ? [`  # Work: {Type: Task, Resource: ${targetName(to)}, End: true}   # to run it, set StartAt: Work`] : [])],
      }
    },
    words: { start_execution: 'start a run', describe_execution: 'read a run', get_execution_history: 'read the history of a run', stop_execution: 'stop a run' },
  },
  identity: { start: fromFiles('identity'), words: { sign_up: 'sign a user up', initiate_auth: 'sign in', verify_token: 'check a signed token', get_user: 'read the signed-in user', revoke_token: 'revoke a token', global_sign_out: 'sign out everywhere' } },
  secrets: { start: fromFiles('secrets'), words: { get_secret_value: 'read a secret', put_secret_value: 'store a new secret version', rotate_secret: 'rotate a secret' } },
  'ml-model': { start: fromFiles('ml-model'), words: { generate: 'ask the model for text', predict: 'ask the model for a prediction', converse: 'chat with the model', count_tokens: 'count tokens' } },
  monitoring: { start: fromFiles('monitoring'), words: { put_metric: 'send a metric', log: 'write a log line', alarm_state: 'ask about an alarm' } },
  // Why no word for `query`: the words are by operation name alone, and the vector and time-series kinds already use that one
  'data-warehouse': { start: fromFiles('data-warehouse'), words: { load_rows: 'load rows' } },
  // Why these rows: the page has no table of its own for the data kinds either, so their file, client line and words come from here
  'vector-database': {
    start: fromFiles('vector-database'),
    words: { upsert: 'store vectors', query: 'search the nearest vectors', fetch: 'read vectors', delete: 'delete vectors', describe_index_stats: 'count vectors' },
  },
  'time-series-database': { start: fromFiles('time-series-database'), words: { write: 'write points', query: 'query a time range' } },
  'graph-database': {
    start: fromFiles('graph-database'),
    words: { MATCH: 'read the graph', RETURN: 'compute a value', CREATE: 'add to the graph', MERGE: 'find or add', SET: 'change properties', DELETE: 'delete from the graph', REMOVE: 'remove a property or label', UNWIND: 'read the graph, one row per list item', WITH: 'compute a value' },
  },
  'file-storage': {
    start: fromFiles('file-storage'),
    words: {
      open: 'open a file', create: 'create a file', read: 'read from a file', write: 'write to a file', close: 'close a file', flock: 'lock a file',
      listdir: 'list a folder', stat: 'look at a file', mkdir: 'make a folder', rmdir: 'remove a folder', remove: 'remove a file', rename: 'rename a file',
    },
  },
  'coordination-service': {
    start: fromFiles('coordination-service'),
    words: {
      get: 'read a key', get_prefix: 'read the keys under a prefix', put: 'write a key', delete: 'delete a key', txn: 'compare and write',
      lease_grant: 'take a lease', lease_refresh: 'keep a lease alive', lease_revoke: 'give a lease up', lease_info: 'ask about a lease', watch_once: 'wait for a change',
    },
  },
})

// What the page needs to know of every kind the judge simulates, so it keeps no list of its own for a new one: the file type of each block, the client
// names (a part's file must not take one), the blocks a caller only holds a socket to, and the operation words of the trace
const pageKinds = () => ({
  blocks: Object.fromEntries(Object.keys(KIND).map((block) => [block, EXT[block] || 'yaml'])),
  calls: [...new Set(Object.values(CLIENTS).map((c) => c.call))],
  sockets: Object.keys(MANAGED).filter((block) => MANAGED[block].socket),
  words: Object.assign({}, ...Object.values(MANAGED).map((m) => m.words)),
})

// Who uses a part and under which name. `from`: the parts with an arrow to it
const usedBy = (self, from) => from.map((p) => {
  if (p.block === 'client') return 'your callers (main.py)'
  const call = CLIENTS[self.block]?.call || (HTTP.has(self.block) ? 'http' : null)
  if (self.block === 'queue' && p.block === 'pubsub') return `${p.stem}.yaml (sends it a copy of each message)`
  // Why no call named: the file opens it with its library's client, or with the generic one
  if (EXT[p.block] === 'py' && rowOf(self)?.open) return `${p.stem}.py`
  if (EXT[p.block] === 'py' && call) return `${p.stem}.py, as ${call}("${self.name}")${CLIENTS[self.block]?.pick?.(self.name) ?? ''}`
  return `${p.stem}.${EXT[p.block] || 'yaml'}`
})

// The judge's order of a part's feeds: by drawing part id, compared by code unit (submit/drawing.js byText)
const byDrawingId = (a, b) => ((a.id ?? a.stem) < (b.id ?? b.stem) ? -1 : 1)

// parts: [{ stem, block, name (what a call names), serves, id (the drawing part's; the stem when left out), component (the drawing part's, optional),
// text (its file, when it has one), edited (the reader changed that file), sizes (the canvas's numbers, optional) }], a client as { stem: any unique id, block: 'client' }; arrows: [{ from: stem, to: stem }];
// endpoints: problem.yaml's. Why one pass for the whole drawing: each file's note needs its neighbours, and the lookups are built once.
// Returns { shape (text that changes when a cloud part's shape does); of(stem) -> { lines, parts: { <stem of a part it has an arrow to>: lines } },
//   the lines without comment marks; nameOf(stem) -> what a call names inside the part; start(stem) -> what a cloud part changes in the file it starts from (see below) }
function drawingNotes({ parts, arrows, endpoints }) {
  const drawn = new Map(parts.map((p) => [p.stem, p]))
  const out = new Map()
  const into = new Map()
  for (const a of arrows) {
    if (!drawn.has(a.from) || !drawn.has(a.to)) continue
    if (!out.has(a.from)) out.set(a.from, [])
    if (!into.has(a.to)) into.set(a.to, [])
    out.get(a.from).push(a.to)
    into.get(a.to).push(a.from)
  }
  // Why once here: every note, starting file and settings file must agree on each part's shape and use the name its service allows
  const byStem = new Map(parts.map((p) => [p.stem, shaped(p, [...(out.get(p.stem) || []), ...(into.get(p.stem) || [])].map((s) => drawn.get(s)))]))
  const ctx = { byStem, out, endpoints }
  // Why sorted by name: the same drawing must give the same text, or an untouched file would be rewritten for nothing
  const near = (map, stem) => [...new Set(map.get(stem) || [])].sort().map((s) => byStem.get(s))
  const options = (p) => optionsOf(p, byStem, out, into)
  const noteOf = (p) => {
    const lines = rowOf(p)?.open ? cloudBlock(p, rowOf(p), options(p)) : partBlock(p, ctx)
    return lines && [...lines, ...scaled(p).map((line) => `  ${line}`)]
  }
  return {
    // Why: the page rewrites its untouched files when the shape of a part drawn as a cloud service changes (or a generic one's name), and only then
    shape: parts.filter(rowOf).map(({ stem }) => {
      const p = byStem.get(stem)
      return `${p.component ? stem : `=${p.name}`}${isApp(p, near(into, stem)) ? '()' : ''}`
    }).join(),
    nameOf: (stem) => byStem.get(stem).name,
    // For a code file: { clients: { <stem>: { module, names, line } } for the parts opened with a library, worker: { module, type } or null (the message it
    // is handed), app: { imports, setup, routes, feeds, timer } or null }. For any other file: { settings: { about, lines } or null }
    start(stem) {
      const self = byStem.get(stem)
      const from = near(into, stem).sort(byDrawingId)
      const to = near(out, stem)
      if (EXT[self.block] === 'py') {
        const clients = Object.fromEntries(to.filter((p) => rowOf(p)?.open).map((p) => [p.stem, { module: rowOf(p).module, names: rowOf(p).uses(options(p)), line: rowOf(p).open(p.stem, p.name, options(p)) }]))
        // Why also here: the page has no client table for these kinds
        for (const p of to.filter((t) => MANAGED[t.block] && CLIENTS[t.block] && !clients[t.stem])) {
          const { call } = CLIENTS[p.block]
          clients[p.stem] = { module: 'katta', names: [call], line: `${p.stem} = ${call}("${p.name}")` }
        }
        const row = self.block === 'worker' ? rowOf(feedOf(from)) : null
        const app = isApp(self, from) ? { imports: rowOf(self).app.imports, setup: rowOf(self).app.setup, ...fileApp(self, from, endpoints || []) } : null
        return { clients, worker: row?.worker ? { module: row.module, type: row.worker.type } : null, app }
      }
      // Why a real schedule here: an app's timer trigger does not build until a schedule fires it
      const apps = self.block === 'scheduler' ? to.filter((p) => isApp(p, near(into, p.stem))) : []
      if (apps.length) return { settings: { about: 'when to call what (cron, UTC).', lines: rowOf(apps[0]).app.schedules(apps.map((p) => p.stem)) } }
      return { settings: rowOf(self)?.settings?.(self, options(self)) ?? MANAGED[self.block]?.start(self, near(out, stem)) ?? null }
    },
    of(stem) {
      const self = byStem.get(stem)
      const from = near(into, stem)
      const to = near(out, stem)
      if (EXT[self.block] === 'py') {
        const blocks = Object.fromEntries(to.map((p) => [p.stem, noteOf(p)]).filter(([, lines]) => lines))
        const sections = [self.block === 'server' ? null : callerBlock(self, [...from].sort(byDrawingId), endpoints || []), ...Object.values(blocks)].filter(Boolean)
        if (Object.hasOwn(NO_CLIENT, self.component ?? '')) sections.push([NO_CLIENT[self.component]])
        if (!sections.length) sections.push(['Draw an arrow from this part to a database, a cache or a queue, and how to use it appears here.'])
        return { lines: sections.flatMap((s, i) => (i ? ['', ...s] : s)), parts: blocks }
      }
      const file = (rowOf(self)?.file ?? FILES[self.block])?.(self, to)
      if (!file) return { lines: [], parts: {} }
      // Why once each: two callers on one front are one line, not the same words twice
      const users = [...new Set(usedBy(self, from))]
      return {
        lines: [
          `${stem}.${EXT[self.block] || 'yaml'}: ${file.does}`,
          users.length ? `Used by: ${users.join('; ')}` : 'No part uses it yet: draw an arrow to it.',
          'What it can say (example names):',
          ...file.lines.map((l) => `  ${l}`),
          ...(file.also ? [file.also] : []),
          ...(Object.hasOwn(NO_CLIENT, self.component ?? '') ? [NO_CLIENT[self.component]] : []),
          ...scaled(self),
        ],
        parts: {},
      }
    },
  }
}

module.exports = { drawingNotes, pageKinds, CLIENTS, KIND, SQL_TYPES, CQL_TYPES, POLICIES }
