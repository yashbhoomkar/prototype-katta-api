# API design: articles, the problem workspace, and progress that brings people back

Status: **approved by the owner on 2026-12-15** (answers in section 7). Step 1 of section 5 is being built; the rest
is not built yet beyond the routes marked "exists". The submissions of 3.7 are built (judge step 4, `JUDGE.md` 8.7).
Branch: `claude/local-workspace` (the new backend; work lands there through pull requests). No frontend calls this API
yet: the frontend will be rebuilt against this contract, and the current site's API calls are not a constraint.

## 1. What the product needs

From tech.katta.cc and the owner (2026-12-15):

- **Articles** on system design: concepts, components, designs, real systems (`14-SYLLABUS.md`).
- **HLD problems solved like LeetCode solves DSA**: a list of problems, and a workspace per problem with the
  description on one side and the reader's work on the other. LLD comes later.
- **Free, for as long as the owner wants.** No paid fields, no gating, no previews.
- **Retention:** people should want to come back tomorrow. Progress, a streak, a daily problem and "continue where
  you left off" carry that.
- **Not now:** list filters, hints, solutions. Submissions and the judge (Python in each component, Run and Submit)
  are specified in `JUDGE.md` (draft, 2026-12-16).

## 2. Rules for every route

1. **Every route starts with `/v1`** (owner, 2026-12-15), for example `GET /v1/problems`. No frontend uses this API
   yet, so adding the prefix now costs nothing, and a breaking change later can live beside it as `/v2`. The tables
   below leave `/v1` out for brevity.
2. **REST and JSON.** No GraphQL: LeetCode's web app runs on GraphQL, but its useful split (below) works as plain
   routes, and plain routes cache at the CDN.
3. **Public content is separate from personal state** (LeetCode's main lesson). `/site`, `/articles`, `/problems` and
   `/daily` never read the cookie, are the same for everyone, and are cached (`ETag`, `304`, `max-age=300`). The one
   exception is the `SIGNIN_REQUIRED=1` switch (off on the site), which gates `/articles` and makes those responses
   `private`.
   Everything about one person lives under `/me/...`, is `Cache-Control: no-store`, and needs sign-in.
4. **Sign-in stays optional.** A signed-out reader keeps the same data in `localStorage`, in the same shapes as the
   `/me` responses. On sign-in, `POST /me/sync` uploads it once. So the frontend has one data model, not two.
5. **Slugs in URLs; numbers only for display.** A problem keeps its slug forever; its `number` (Problem 01) can
   change with the order.
6. **Few, cheap calls per page.** The problem page is the problem (public, cached, with its previous/next and links)
   plus, when signed in, two small `/me` reads: its workspace and its status. Lists get ticks from one `/me/progress`
   call, not one call per row.
7. **Errors** are JSON: `{ "error": "<code or message>" }`, as the existing routes do. 400 bad input, 401 signed out,
   404 unknown slug, 409 conflict, 413 request body too large (a field over its own limit, such as `answer` or `canvas`, is `400` with a message), 429 too many requests.
8. **Writes** (`PUT`, `POST`, `DELETE` under `/me`) need the session cookie and an `Origin` equal to
   `FRONTEND_ORIGIN`, and are rate limited per user.

## 3. Routes

### 3.1 Public (no sign-in)

| Route | Returns | State |
|---|---|---|
| `GET /health` | `{ status, articles, release }` | exists |
| `GET /site` | Site config and counts | exists |
| `GET /articles` | `{ articles: [{ section, slug, group, no, tag, access, date, updated, title, dek, readingMinutes, fig? }], problemLinks }` | exists; tech.katta.cc's format (2026-12-18) |
| `GET /articles/:slug` | `{ article }`; a paid article is a `locked` preview for a signed-out reader when sign-in is required | exists |
| `GET /problems` | `{ problems: [{ slug, number, title, difficulty, topics, updated, submissions, acceptance }] }` | exists; `number` added; **built**: `submissions` (judged final verdicts, the judge's own failures left out) and `acceptance` (accepted over submissions, 0-100 with one decimal, `null` before the first submission). One batched read of the `problemStats` counters for the whole list, never a query per row |
| `GET /problems/:slug` | `{ problem, nav, links, submissions, acceptance }` (3.1.1) | exists; `nav` and `links` new (#49); `submissions` and `acceptance` as in the list, from one lookup by slug |
| `GET /problems/:slug/solution` | **Signed in only** (`401` otherwise, even for an unknown slug; `404` for an unknown slug or a problem with no solution file): `{ canvas, files, writeup }` (3.1.2). `no-store` | **built** |
| `GET /components` | The canvas sidebar's components and services (3.3.2) | new |
| `POST /simulate` | Runs a canvas: load, latency, flow and issues per part (3.3.3) | new |
| `GET /daily` | `{ date, problem: { slug, title, difficulty }, article: { slug, title } }` | new |

- **`number`:** a new required field in each problem file (1, 2, 3 ...), unique, shown as "Problem 01". The list
  is sorted by it. Filters stay out of the contract for now: the list is small, so the page can group by difficulty
  on its own. (The existing `?difficulty=` and `?topic=` keep working; nothing new is added.)
- **The problem page's left panel and top bar (LeetCode's layout, #49).** `GET /problems/:slug` carries everything
  the left panel and the top bar need, so they cost one cached call:
  - **`problem`:** the file as written (header and sections), unchanged.
  - **`nav: { prev, next }`:** the problems before and after this one in `number` order, each
    `{ slug, number, title, difficulty }` or `null` at either end. They drive the top bar's ‹ › arrows.
  - **`links: { articles, problems }`:** the problem's `related.articles` as `[{ slug, type, title }]` ("read first"),
    and its optional `related.problems` as `[{ slug, number, title, difficulty }]` (LeetCode's "Similar questions"),
    in the order the file lists them.
  - All three are worked out once at startup; a slug that doesn't exist stops the start, as other links already do.
  - The problem list drawer is `GET /problems` plus `GET /me/progress` for the ticks (and, once the judge exists, the Accepted marks; `JUDGE.md` §9.2).
- **`/daily`:** the same pick for everyone on a UTC date, chosen by a fixed rotation over the problems and the
  articles, so it needs no database and caches until midnight UTC. The rotation is a pure function of the date, so a
  test can check it.

#### 3.1.2 The solution (`GET /problems/:slug/solution`)

- **What it holds.** The reference design of the problem: `canvas` (the canvas document, 3.3.1, with the parts laid out), `files` (the files document of `JUDGE.md` 9.1, one Python file per part) and `writeup`, which is `null` until the owners write the explanations (the page shows "Write-up coming").
  Both documents are exactly what a workspace save would store, so "Copy to Canvas" can put them in the reader's workspace as they are.
- **Where it lives.** `content/solutions/<slug>.json`, one file for each problem (`slug`, `canvas`, `files`), read once at startup by `services/solutionStore.js` and kept as ready-made text. The file is checked by the same validators as a save, and
  must already be in canonical form; a bad file, a slug that is not a problem or a file name that is not its slug stops the start. `SOLUTIONS_DIR` overrides the folder (the deploy points it at the release's copy, like the other content).
- **Who may read it.** Sign-in is the only check on the server. When the page offers the solution is the page's rule, on purpose: unlocked after the reader has submitted this problem (read from `GET /me/problems/:slug/submissions`) or has had it open for
  20 minutes (a timer in the browser), or at once after "Show anyway" and a warning. Putting those rules on the server would make "Show anyway" impossible.
- **One source with the judge's calibration.** The same files are the reference designs of `backend/test/judgeCalibration.test.js`, so CI keeps proving that every solution that is served is Accepted with no hint (`JUDGE.md` 8.4). The wrong designs stay in
  `backend/test/calibration/` and are never served.
- **Honest marks (`solvedWithSolution`).** `POST /me/problems/:slug/submissions` takes an optional boolean `fromSolution` (`400` for any other value): the page sets it when the reader pressed "Copy to Canvas" and has not started over since. It is stored
  on the submission. When the submission ends Accepted with `fromSolution` true, the row gets `solvedWithSolution: true`, and then: the Solved tick is not made (a later clean Accepted ticks it); the counters leave it out of `submissions` and
  `accepted` (it is counted as `assisted` in `userActivity`), so it is not an active day and is in no streak, not in the reader's acceptance rate and not in the problem's; the profile does not count the problem as solved (it is "attempting") or list
  it in recent. It is still an Accepted, with its `acceptedAt` (the time of the earliest clean Accepted when the reader has one, else of the earliest Accepted). A failed submission with `fromSolution` is an ordinary attempt. The submission reads carry `solvedWithSolution` (boolean), `GET /me/progress/problems/:slug` has `solvedWithSolution`
  (true only when every Accepted of the reader is assisted: a clean one later makes it false) and `GET /me/progress` has `solvedWithSolution: [<slug>]` beside `accepted`. Trimming keeps the earliest Accepted and the earliest clean Accepted.

### 3.2 Sign-in (exists)

`GET /auth/config` · `POST /auth/google` · `GET /auth/me` · `POST /auth/signout` · `POST /auth/signout-all` ·
`DELETE /me`.

- The state-changing ones (`POST /auth/google`, `/auth/signout`, `/auth/signout-all`, `DELETE /me`) need an
  `Origin` equal to `FRONTEND_ORIGIN`, else `403 bad_origin`; with no `FRONTEND_ORIGIN` set they are refused. The
  session cookie is `SameSite=Lax`, which does not stop a request from a sibling subdomain.
- `POST /auth/google` has its own limiter by client IP (keyed like `/simulate`'s): 120 a minute, so a shared office or
  college address fits, then `429 too_many_requests` with `Retry-After`. The other sign-in routes are not limited.
- A `tk_session` cookie that does not parse to a string (a `j:` value) counts as no cookie.
- Renovate only: `AUTH_DISABLED=renovate` (set by `deploy-renovate.yml`, nowhere else; exactly that value) makes a signed-out request run as the fixed
  test user `katta-test` (`test: true`), so Submit for HLD can be tried without Google. Production and the prototype never set it.
- Responses that carry the user (`/auth/me`, `/auth/google`, the sign-outs) are `no-store`. `/auth/config` holds
  nothing personal and stays cacheable.
- Deleting an account records a pending deletion, then removes the user row (the point of no return), then sessions
  and data. If the user row survives a failure, nothing was deleted and the note is dropped. Once it is gone, a retry at
  startup and every hour sweeps that user's data for about a day, catching a late autosave too, so no personal data
  outlives the account.

### 3.3 The problem workspace (signed in)

LeetCode keeps the reader's editor contents on the server per problem (`syncedCode` / `updateSyncedCode`). Ours is
the same idea for a design instead of code. The right side of the problem page has two tabs: a **3D canvas** where the
reader drags components and services from a left sidebar (Miro style) and connects them, and **"Your answer"**, a
Markdown box. The two halves are saved separately (owner, 2026-12-16).

| Route | Body / returns | Notes |
|---|---|---|
| `GET /me/problems/:slug/workspace` | `{ workspace: { answer: { text, version, updatedAt }, canvas: { doc, version, updatedAt } } }`, or `{ workspace: null }` | One read for the whole page. `canvas.doc` is `null` before anything is drawn, `answer.text` is `""` before anything is typed |
| `PUT /me/problems/:slug/workspace/canvas` | Body `{ canvas, version }`. Returns `{ canvas: { doc, version, updatedAt } }` with `version + 1`; `doc` is the stored (canonical) copy | Canvas autosave |
| `PUT /me/problems/:slug/workspace/answer` | Body `{ answer, version }`. Returns `{ answer: { text, version, updatedAt } }` with `version + 1` | Answer autosave |
| `DELETE /me/problems/:slug/workspace` | `204` | "Start over": clears both halves (all three once the judge adds `files`, `JUDGE.md` §9.1) |

- **Why two saves:** dragging a part must not resend up to 50,000 characters of answer, and typing in the answer
  must not cause a version conflict with the canvas. Both halves still live in one row, so the page opens with one read.
- **`version`** (one per half) stops two tabs from overwriting each other. A `PUT` with an old version gets `409`
  `{ error: "version_conflict", workspace }` (the current copy of both halves), and the page asks which copy to keep.
  A half's first save sends `version: 0`. Each save is one atomic write: the row is upserted when it does not exist
  yet, and the update matches only if that half's version is still the one sent.
- **`answer`** is one free Markdown string (owner, 2026-12-15), at most 50,000 characters, or `""`.
- **Autosave** (browser): save to `localStorage` at once, to the server 2 s after edits stop and at most every 10 s.
  Unchanged content is not sent. Undo history stays in the browser.
- **Leaving the page:** the browser lets all requests sent while a page closes (`fetch` with `keepalive`) share one
  64 KB budget, so the page sends **one** of them: the canvas if it changed (at most 63 KB, so it always fits),
  otherwise the answer if it changed and fits. Whatever is not sent is already in `localStorage`, and the next visit
  saves it. That is why every edit goes to `localStorage` first.
- The **first** save that creates the row (either half) marks the problem `attempted` (3.4), never downgrading `solved`.
  Later saves leave the tick alone, so a reader who unticks a problem keeps it unticked. "Start over" removes the row,
  so the next save marks it `attempted` again. Every save counts as activity for today (3.5, step 2).

#### 3.3.1 The canvas document (format 1)

```json
{
  "v": 1,
  "nodes":  [{ "id": "n1", "component": "aws.elasticache", "pos": [4, 0, -2], "label": "Session cache", "parent": "g1" }],
  "groups": [{ "id": "g1", "kind": "region", "label": "Mumbai", "pos": [0, 0, 0], "size": [20, 12] }],
  "edges":  [{ "from": "n2", "to": "n1", "label": "reads" }],
  "view":   { "target": [0, 0, 0], "dist": 30, "yaw": 42, "pitch": 32 }
}
```

- **`v`** is the format version; a new format is a new number, and the server keeps accepting the old ones.
- **`nodes`** (at most 200): `id`, `component` (an id from the components file, 3.3.2), `pos`, and optional `label`
  (at most 60 characters) and `parent` (a group id).
  The judge adds two more, both optional (JUDGE.md 9.1): `file` (a file name such as `order_service.py`, matching
  `^[a-z][a-z0-9_]{0,40}\.py$`, only on parts that have code: servers, functions, workers, workflows, databases, caches,
  queues, streams, pub/sub and schedulers) and `app` (which of the problem's clients this is, `^[a-z][a-z0-9_]{0,31}$`,
  client parts only). They come after `props` in the stored order, and the format stays 1.
- **`pos`** is a true 3D position `[x, y, z]` in whole grid units, each between -10,000 and 10,000. The client never
  has to derive a height, and whole numbers keep the document small.
- **`groups`** (at most 50) are boxes such as a region, zone or network: `id`, `kind` (`region`, `zone`, `network`,
  `subnet` or `group`), optional `label`, `pos`, `size` `[width, depth]` (whole units, 1 to 10,000), optional `parent`
  (groups nest, at most 4 deep, never in a loop). They are in format 1 because cloud diagrams need them, and adding
  them later would mean converting saved canvases.
- **`edges`** (at most 400) join two different nodes: `from`, `to`, optional `label` (at most 40 characters). An
  arrow is identified by its `from`→`to` pair, so the pair is unique; two-way traffic is two arrows.
- **`view`** (optional) is the camera, so the canvas reopens at the same angle on any device: `target` `[x, y, z]`,
  `dist` (above 0, at most 1,000), `yaw` (-360 to 360), `pitch` (-90 to 90). Rounded to 2 decimals.
  3D or 2D is the reader's own choice, kept in the browser as on tech.katta.cc, and both views show the same `pos`;
  dragging in 2D changes x and z and keeps y.
- **Ids** match `^[A-Za-z0-9_-]{1,32}$` and are unique across nodes and groups together, so `parent` and arrows
  are never ambiguous.
- **The server checks, never grades.** Every write is validated in one pass: the known version, no unknown fields,
  unique ids, every component in the components file, every `parent` and arrow pointing at something that exists,
  whole numbers in range, text lengths, and at most 63 KB serialized (a full 200-node canvas is about 20 KB; `keepalive`
  caps the whole request at 64 KB, so the canonical canvas gets 63 KB and the last 1 KB is room for `{"canvas":...,"version":N}`
  and a client's unrounded or padded copy). A bad body is `400` naming the path, e.g. `canvas.nodes[3].pos must be 3 whole
  numbers`. A wrong design is still allowed; only a broken document is refused, so a bad autosave can never store a
  canvas the page cannot reopen.
- **Stored canonical:** the server writes the checked document as compact JSON text with a fixed key order and
  returns that same text in `GET` without parsing it again.

#### 3.3.2 The components (public)

| Route | Returns | Notes |
|---|---|---|
| `GET /components` | `{ categories: [{ id, title }], providers: [{ id, title }], components: [{ id, title, category, provider, block, aliases, summary, retired? }] }` | The canvas sidebar. Built once at startup, `ETag`/`304`, `Cache-Control: public, max-age=300` |

- **Two levels.** About 34 **generic building blocks** (`provider: null`, `block: null`), such as `load-balancer`,
  `cache`, `queue` and `sql-database`: the sidebar's default view, since system design interviews are drawn with these. Then
  **cloud services** from AWS, Google Cloud and Azure (`provider` set), each naming the block it fills (`block`), so
  a search for "cache" finds ElastiCache, Memorystore and Azure Cache for Redis together.
- **Not every cloud service.** Only services that fill a building block: compute, containers, serverless, storage,
  databases, analytics, messaging, networking, core security, observability and AI. Migration, DevOps tools, IoT,
  media and similar are left out. Each service name is checked on the provider's official pages before it ships.
- **Search runs in the browser** over this list (title, aliases, block, provider, category): the whole list is a few
  KB compressed, so results appear as the reader types, with no request per keystroke and no search route.
- **Ids:** a block is `^[a-z0-9-]+$` (`cache`); a service is `<provider>.<name>` (`aws.elasticache`).
- **Never removed, only retired.** A component that leaves the sidebar gets `retired: true` and stays valid, so a
  saved canvas that uses it still opens and still saves.
- The list is a file, `content/components.json`, validated at startup like the articles and problems (unique ids, a
  known category and provider, `block` naming a generic block): a bad file stops the deploy.

#### 3.3.3 How each component works: settings, traffic model, `POST /simulate` (#54)

The canvas is more than a drawing. A reader sets each part's settings, presses **Run**, and sees where the design
breaks. The server keeps one simulator, a pure function that the browser can also use later, so the numbers are the same
everywhere. It **teaches, it does not grade**: the numbers below are round teaching assumptions, labelled as such in the
UI, not any provider's limits or prices.

**Settings (`props`).** A canvas node may carry `props: { <key>: <value> }`. Each generic block declares its settings
in `content/components.json` (`props: [{ key, title, kind: "int" | "number" | "bool", min, max, default, unit }]`),
and a service uses its block's settings. On save, a value of the wrong kind
is `400` naming the path (`canvas.nodes[2].props.replicas must be a whole number from 0 to 15`). A key the block does not
declare is dropped and a number out of range is clamped to it (ints stay whole), because the components file changes over
time and a saved canvas must keep saving (the same spirit as retiring a component instead of removing it). Values equal
to the default are dropped from the stored copy, so the canonical text stays small.

**Roles.** Every block has one `role`, which decides how traffic moves through it:

| Role | Blocks | What it does with traffic |
|---|---|---|
| `source` | client, scheduler | Starts traffic: `rps` and `readRatio` (client), or `jobsPerMinute` (scheduler, all writes) |
| `proxy` | dns, waf, load-balancer, api-gateway | Passes requests on. With several targets it splits them evenly. The API gateway drops whatever is over `rateLimit` |
| `edge-cache` | cdn | Answers `hitRatio` of reads itself; misses and all writes go on, split evenly when there are several targets |
| `compute` | server, function, worker, workflow, realtime-gateway, ml-model | Handles each request and calls **every** target, one after another. **Cache-aside:** when it calls both a cache and a store, reads go to the cache first and only misses reach the store; writes go to the store. With several caches the reads are split evenly between them, and so are the writes when the server has no store arrow (each cache forwards its writes, so a store behind two would count them twice); the server sends a store the misses of those caches that don't point at it (a cache that points at the store forwards its own misses there, so if every cache does, it is read-through and the server sends only writes) |
| `cache` | cache | Answers `hitRatio` of reads; misses and writes (write-through) go on to its targets, split evenly like a proxy's |
| `store` | every database, object storage, file storage, data warehouse | End of the line. An arrow out of a store carries only its writes (change data capture), to a pipeline, stream, queue, search engine or warehouse |
| `queue` | queue | Takes every message; its consumers pull them, so they share in proportion to what each has to spare (capacity for this traffic x the share not already busy with other callers), evenly when none has any spare |
| `fanout` | event-stream, pubsub, data-pipeline | Every consumer gets every message. A stream's messages can be worked on by at most `partitions` instances of a consumer (a compute part counted in instances); whatever else the consumer receives can use them all |
| `sink` | external-service, notification, identity, secrets, monitoring | Receives calls, and may still have a capacity; forwards nothing |

**Capacity and latency.** Each block's `model` gives a read capacity and a write capacity in requests per second, per
instance, node, shard or partition, plus a read and a write latency in ms. A capacity of `null` means managed: never the
bottleneck. Examples:
- App server: 500 rps per instance, 20 ms.
- SQL database: 5,000 reads and 1,000 writes per node, 5 ms and 10 ms. Read replicas add read capacity; shards multiply both.
- Cache: 50,000 per node, 1 ms.

A server with `autoscale` grows from `instances` up to `maxInstances` to stay under 60 % busy.

**The run.** `POST /v1/simulate` takes `{ canvas }`, in the same format and with the same checks as a save (3.3.1).
- It is public with no sign-in, so a signed-out reader can run a design too.
- It has its **own limiter, keyed by client IP** (60 runs a minute; an IPv6 address counts as its /64, and an IPv4-mapped one as the IPv4), because the write limiter keys on the signed-in user
  and a signed-out reader has none. The IP must be the real client's (Express `trust proxy` set to the one proxy in
  front), or every reader would share one bucket.
- Its body limit is the canvas route's, so a run can never cost more than a save. It needs no `Origin` check: it sends no
  cookie, reads no account and changes nothing. It is sent `no-store`.
- It runs in one pass over the graph in topological order, so it costs microseconds even for 200 parts.

It returns:

```json
{
  "nodes": { "n1": { "read": 900, "write": 100, "capacity": 1000, "utilisation": 0.42, "instances": 2, "status": "ok", "latencyMs": 20 } },
  "edges": [{ "from": "n1", "to": "n2", "rps": 1000 }],
  "clients": { "c1": { "readMs": 27, "writeMs": 41 } },
  "issues": [{ "severity": "warning", "code": "SINGLE_POINT_OF_FAILURE", "node": "n3", "message": "..." }]
}
```

- **`capacity`** per part is the total requests per second it could take at the read/write mix it receives now
  (`null` for a managed part, which is never the bottleneck); **`instances`** is the units it runs with, configured or
  autoscaled (`null` when the block has no unit setting); **`streamInstances`** is present only when an event stream's
  partitions limit a consumer, and says how many of those instances can work on the stream's messages. Autoscale does
  not add instances for the stream's share beyond the partitions, because they could not help it.
- **Status** per part: `ok` under 70 % busy, `hot` from 70 %, `overloaded` at 100 % or more. Latency grows with load by
  a queueing factor, `1 / (1 - utilisation)`, capped at 10×. An overloaded part has no latency, because its requests time out.
- **Latency per client** follows the request:
  - it adds up down a chain of calls;
  - at a cache it is weighted by the hit ratio;
  - across a load balancer's targets it is averaged;
  - it stops at a queue or stream, which is why you add one.
- **Edges** carry the requests per second on each arrow, so the 3D canvas can animate the flow.
- **Issues** each come with a plain message that says what to change:
  - `NO_CLIENT`: nothing starts any traffic.
  - `CYCLE`: a loop of live calls is cut and named. A loop counts as live when it can be closed using live calls alone (an arrow out of a queue,
    stream, topic, pipeline or database is not live, and an arrow out of a sink carries nothing, so it is ignored for loops: server -> external service -> server is no loop), however the walk reached its parts. The arrow that closes it (found by a depth-first walk over the
    live arrows from the clients, in canvas order) is ignored in the run; a second walk then gives the topological order.
  - `ASYNC_LOOP` (info): a loop that passes through a queue, stream, topic, pipeline or a database's change arrow is a normal design (a worker
    calling back into the API). Its closing arrow is still cut for the order, but its traffic is not lost: it is added at the
    arrow's target in the final pass, once (the loop is not followed to a fixed point: what the added traffic itself sends round the
    loop again is not counted). The amount is measured with the final queue shares (a multi-consumer queue is re-weighted first, and queues chained one after another in turn, up to 4 rounds), and the
    arrow shows exactly the amount that was added at its target.
  - `UNREACHABLE`: nothing sends this part traffic. A part that is itself unreached sends nothing, so what it points at
    is unreached too.
  - `OVERLOADED` and `HOT`.
  - `SINGLE_POINT_OF_FAILURE`: a compute part that traffic reaches and the run left at one instance (an autoscaled server counts too when autoscale kept it at 1), a SQL, document or
    graph database without replicas, or a wide-column cluster of fewer than 3 nodes. Managed parts and the key-value store
    are skipped. (Proxies have no instance setting in this version, so they are not checked.)
  - `QUEUE_BACKLOG`: messages arrive faster than the consumers can finish with the capacity they have to spare (a consumer with other work counts only what is free); reports the growth per second.
  - `NO_CONSUMER`: a queue, stream, topic or data pipeline with no arrow out.
  - `DIRECT_DATABASE_ACCESS`: a client calling a database or cache directly.
  - `ARROW_INTO_CLIENT`.
  - `ANALYTICS_IN_REQUEST_PATH`: a data warehouse answering live requests.
  - `SECRETS_PER_REQUEST`: fetching secrets on every request.
  - `RATE_LIMITED`: requests the gateway drops.
  - `CONSUMERS_CAPPED` (info): a consumer is set to more instances than the event stream it reads has partitions, so only that many work on the stream's messages.
- An issue may carry `edge: { from, to }` when it is about one arrow (`CYCLE`, `ASYNC_LOOP`, `ARROW_INTO_CLIENT`,
  `DIRECT_DATABASE_ACCESS`); `node` is the part to highlight, and is `null` for `NO_CLIENT`. Issues are sorted errors, then
  warnings, then info, then by the order of the parts, and cut at 100.
- **Busy** (`utilisation`) is `reads / read capacity + writes / write capacity`, each term only when that capacity is finite
  (0 when both are unlimited). It is a sum, not the larger of the two, because reads and writes compete for the same
  instances: a part using 60 % of its read limit and 60 % of its write limit is overloaded, not 60 % busy. A server's
  `autoscale` picks the instances that keep that figure at 60 % or less.
- **Groups** do not change the numbers in this version.

### 3.4 Progress (signed in)

| Route | Body / returns | Notes |
|---|---|---|
| `GET /me/progress` | `{ articles: { <slug>: { status, at } }, problems: { <slug>: { status, at } } }`, and with the judge (built) also `accepted: { <slug>: <time> }`, `solvedWithSolution: [<slug>]` and `hldAccepted: { <slug>: <time> }` (earliest `Design Accepted` or `Accepted`) | One call gives every tick on every list. `problems` holds ticks only, as today; the Accepted marks are their own map, read from the submissions in one indexed query (`JUDGE.md` §9.2) |
| `GET /me/progress/problems/:slug` | `{ status, at }`, or `{ status: null }` if never ticked; once the judge exists, also `acceptedAt` (or `null`) from the submissions, `solvedWithSolution`, and `hldAcceptedAt` (or `null`: the earliest `Design Accepted` or `Accepted`) | The "Solved" tick by the problem's title (LeetCode's `userQuestionStatus`, #49); one indexed read. Unknown problem `404` |
| `PUT /me/progress/articles/:slug` | Body `{ status: "read" }` | Marks an article read |
| `PUT /me/progress/problems/:slug` | Body `{ status: "attempted" \| "solved" }` | "Mark as solved" |
| `DELETE /me/progress/:kind/:slug` | `204` | Undo a tick |
| `GET /me/marks` | `{ marks: [<slug>] }` | Bookmarked problems, oldest mark first; removed problems are left out |
| `PUT /me/marks/:slug` | `204` | Bookmarks a problem; a repeat keeps the first time. Unknown problem `404` |
| `DELETE /me/marks/:slug` | `204` | Removes a bookmark; any well-formed slug |
| `GET /me/notes` | `{ notes: { <slug>: { text, updatedAt } } }` | Removed problems are left out |
| `PUT /me/notes/:slug` | Body `{ text }`; returns `{ text, updatedAt }` | At most 16000 characters. Blank text deletes the note (`updatedAt: null`), even for a removed problem; otherwise unknown problem `404` |

- **"Solved" is the reader's own word** (owner, 2026-12-15): nobody else sees it, and nothing is ranked by it. Once the
  judge exists, an Accepted submission also ticks it, and the separate "Accepted" mark is read from the submissions
  (`acceptedAt` in the progress reads, `JUDGE.md` §9.2), so unticking never removes it. It never goes back to
  `attempted` by itself.
- The `PUT` routes answer `404` for unknown slugs, so a list can never fill with ticks for content that doesn't exist.
  `DELETE` is idempotent: it answers `204` for any slug, so a tick left on removed content can still be cleared.

### 3.5 Coming back: streak, stats, what next (signed in)

| Route | Returns |
|---|---|
| `GET /me/stats` | `{ streak: { current, longest, today }, problems: { solved: { easy, medium, hard }, attempted, total }, articles: { read, total }, daily: { done } }` |
| `GET /me/activity?year=YYYY&tz=Area/City` | **Built** (profile heat map). `{ from, to, days: [{ date: "YYYY-MM-DD", submissions, accepted }], totals: { submissions, activeDays, maxStreak, currentStreak } }`. `year` is a calendar year from 2020 to this year (this year runs to today); without it the window is the 365 days ending today. `tz` is an IANA name, UTC when absent, and decides where each day starts; a bad `year` or `tz` is `400`. `days` lists only days with a submission, in date order, and the page fills the empty cells from `from` to `to`. ONE aggregation (group by day in `tz`) over the reader's `userActivity` counters through the `(userId, slot)` index; it never reads submission rows. It counts every submission that reached a final verdict (queued and running ones appear when their verdict lands), including the ones whose rows were trimmed away (50 per problem), because the counters are bumped when the verdict is written. `currentStreak` is the run ending today or yesterday and `0` for a past year; streaks are counted inside the window only |
| `GET /me/profile-stats` | **Built** (profile page). `{ user: { name, picture, joinedAt }, solved: { all, easy, medium, hard }` (each `{ solved, total }`)`, attempting, acceptance: { accepted, submissions, rate }, recent: [{ id, at, problem: { slug, number, title, difficulty } }] }`. Solved is an Accepted submission or a solved tick, once per problem; `rate` is accepted over finished submissions without the judge's own failures, `null` before any; `recent` is the 10 newest Accepted. `acceptance` comes from the `userActivity` counters, so it covers every finished submission, trimmed rows included. Four reads in parallel (ticks, one grouped count of kept rows by verdict and problem for solved and attempting, the 10 newest rows, the counter totals), the user row coming from the sign-in guard |
| `GET /me/next` | `{ continue: { problem slug and updatedAt } \| null, nextArticle: slug \| null, nextProblem: slug \| null }` |
| `PATCH /me` | Body `{ timezone }` (IANA, like `Asia/Kolkata`) |

- **A day counts** when the reader reads an article, saves a workspace, or changes a problem's status. The streak is
  days in a row in the reader's own time zone; it starts at their first sign-in and is set on `PATCH /me`.
- **`today`** says whether today already counts, so the page can say "keep your 4-day streak".
- **`daily.done`** is whether they touched today's daily problem or article.
- **`next`** is "continue where you left off": the workspace changed last and not solved, then the first unread
  article and the first unsolved problem in syllabus order.

### 3.6 Signed out, then signed in

| Route | Body / returns |
|---|---|
| `POST /me/sync` | Body `{ progress: { <kind>: { <slug>: { status, at } } }, workspaces: { <slug>: { answer: { text, updatedAt }, canvas: { doc, updatedAt } } }, activity: [dates] }`; sent from `localStorage`; each half is merged on its own, the newer copy winning (files are uploaded after the sync with their own `PUT`, `JUDGE.md` §9.1). The frontend that sends this shape ships with the API that reads it; until every open page has reloaded, the API also accepts the old shape (`answer` as text, `canvas` as a document and one `updatedAt`), applying that one time to both halves. A workspace entry is the old shape exactly when it has a top-level `updatedAt` (the new shape keeps `updatedAt` inside each half); an old-shape entry may lack `answer` or `canvas`, and a test covers one with a canvas only. Returns `/me/progress` and `/me/stats` after the merge |

- Merge rules: a tick is kept if either side has it (the higher status wins); each half of a workspace (`answer`, `canvas`) keeps the copy with the newer `updatedAt`, independently,
  and a half the sync replaces is written as an autosave writes it (its `version` goes up by one, so another tab still
  holding the old version gets `409`); activity dates are joined.
- One request and one batched write per collection, whatever the size (at most 1 MB).

### 3.7 Submissions (signed in; built in judge step 4)

The routes of `JUDGE.md` 10, with the rules of its 6.1 and 13. All are under `/me`, so they are `no-store` and need the session cookie; `POST` also needs the
`Origin` check (3.2) and the per-user write limit.

| Route | Body / returns |
|---|---|
| `GET /me/problems/:slug/submissions` | The old judge's stored Submits, read only (L15 removed its `POST`): `{ submissions: [{ id, status, verdict, passed, total, hiddenPassed, score, solvedWithSolution, phase, createdAt }] }`, newest first, at most 50 |
| `GET /me/problems/:slug/submissions/:id` | `{ submission }`: `{ id, status, createdAt }` for one never finished; when `done` also the verdict, the stored result, `canvas` and `files` |

- **Order of checks** on `POST`: an unknown problem or one with no judge (`404`, before the body is read), the retry (a known `clientId`), the body (`400` names the path;
  `canvas` and `files` are checked by the same validators as the saves), one pending per reader (`429 submission_pending`), the waiting room
  (`503 judge_busy`, with `Retry-After`), then the rate limits (`429 too_many_requests`, with `Retry-After`). A refusal never uses up the reader's quota: the minute
  (10) and day (100) counters, kept in memory like the write limiter's, are increased only after the row is inserted.
- **`clientId`** is a UUID the page makes for each press of Submit. A request that repeats one returns the same submission (`202`, with its current `status`), so a lost
  response never judges twice; the same `clientId` for another problem is `409 client_id_reused`. It is unique per reader, not global.
- **The database is the queue.** A row is `queued`, then `running` (handed to an idle `judge-runner` instance, with a lease and an attempt id), then `done`; the API
  returns before it is judged and the page polls `GET .../:id` once a second. `JUDGE.md` 6.1 has the lease, the watchdog and Judge Error.
- **A hidden test is only its title** in what is stored and returned (`JUDGE.md` 7.2), the scale figures are in bands, and the run time is never returned.
- **Accepted marks the problem solved**, on its own: `accepted` in `GET /me/progress` and `acceptedAt` in the single-problem read come from the submissions, and the first Accepted
  also ticks `solved` as a convenience (3.4). At most 50 rows per reader per problem; the earliest Accepted is never trimmed.
- **Body limit** 640 KB, with its own parser (listed in `OWN_PARSER_PATH` in `app.js`).
- **Account deletion** removes the reader's submissions and cuts off a run of theirs in flight on a runner.

### 3.8 Contests (built only with `CONTESTS=1`; hidden until the owner's go)

Without the flag every route below is `404`. All answers are `Cache-Control: no-store` and carry `now`, the server's time (ISO), from which the page counts down.
`POST` needs the session cookie, the `Origin` check and the per-user write limit. An unknown contest is `404`.

| Route | Body / returns |
|---|---|
| `GET /contests` | Public, no database: `{ now, contests: [{ id, title, start, end, state ("before" \| "running" \| "ended"), count, difficulties }] }` |
| `GET /contests/mine` | Sign-in optional: `{ now, signedIn, runs: [{ id, kind ("live" \| "virtual"), points, seconds, solved, halves }] }`, the reader's own runs in contest list order (`solved` halves of `halves` in the draw). Signed out: `200`, `signedIn: false`, `runs: []`. Before a contest's start, or without a draw: `points` 0, `seconds` null, `solved` 0, `halves` null. Runs of a contest whose file is gone are left out. It never draws. No user id, entry id or name. No contest may have the id `mine` |
| `GET /contests/:id` | Sign-in optional: the list item's fields, `penaltySeconds`, `signedIn`, `entry` (own live run `{ name, points, seconds }` or `null`), `virtual` (own private run `{ name, startedAt, endsAt, state, points, seconds, place }` or `null`), and from the start on `problems: [{ slug, title, difficulty, hld, lld, own: { live, virtual } }]`. `own.live` and `own.virtual` are `{ hld, lld }` with `{ state ("open" \| "solved" \| "pending"), wrong, solvedAt (seconds from the run's start, or null) }`, `null` without that run. Before the start there is no `problems` key, and `points` and `seconds` are absent. `place` is what a virtual result would have had in the ranking (`null` with no points) |
| `POST /contests/:id/join` | `{ name }` → `201 { now, entry: { name } }`; joined already: `200` with the first name. `400 bad_name` (3 to 20 letters, digits, space, `-`, `_`), `409 name_taken` (case and spaces ignored), `409 contest_over` |
| `POST /contests/:id/virtual` | `{ name }` → `201 { now, virtual }`, a private run of the contest's length from now; it replaces the reader's old one and its Submits. `409 contest_not_over` before the end, `400 bad_name` |
| `GET /contests/:id/ranking?page=` | Sign-in optional: `{ now, provisional, total, page, pages, rows: [{ rank, name, points, seconds, halves }], own }`, 50 per page; `own` is the reader's row with its `page`, or `null`. `halves` follow the order of `problems`. No user or entry id. `400 bad_page` unless a whole number from 1; past the last page `rows` is empty. Before the start it is empty and `provisional`. Kept 10 s, and until restart once final |
| `POST /contests/:id/problems/:slug/hld`, `/lld` | Submit in the contest: the same body, limits and answer (plus `now`) as the judge's own Submit (HLD `200`, LLD `202`). The time that counts is when the server received the request. `403 not_joined`, `409 contest_not_started`, `409 contest_over` (received at the end or later), `404` for a problem outside the contest, `409 hld_first` (LLD before this problem's HLD is solved in this run). While running it counts for the live entry, after the end for the reader's virtual run |
| `GET /contests/:id/problems/:slug/lld/:submission` | The reader's own LLD Submit of this problem in this contest, as the judge's own read answers it. `404` otherwise, also for a job sent from the normal problem page and for one of a private run that has since been replaced |

**Held time.** A contest Submit refused as `503 judge_busy` keeps its received time for 2 minutes: a retry with the same content (`design`, or `drawing`, `names` and `files`) counts from
that time, also after the end; refused as busy again, the 2 minutes start over. Other content gets its own time. Held times are in memory, so a restart drops them. While one is held, or a
Submit is being handled, the ranking stays `provisional`.

## 4. Storage (MongoDB, database `techkatta_v2`)

The Dec 13 decision already names `progress`; these are the collections the routes need.

| Collection | One row per | Fields | Index |
|---|---|---|---|
| `users` (exists) | person | adds `timezone`, `streak { current, longest, lastDay }` | `googleSub` unique |
| `progress` | user, kind, slug | `userId, kind ("article" \| "problem"), slug, status, at` (the Accepted mark lives in `submissions`, `JUDGE.md` §9.2) | unique `(userId, kind, slug)` |
| `marks` | user, problem | `userId, slug, at` (when first marked) | unique `(userId, slug)` |
| `notes` | user, problem | `userId, slug, text, updatedAt` | unique `(userId, slug)` |
| `workspaces` | user, problem | `userId, problem, answer { text, version, updatedAt }, canvas { doc (JSON text), version, updatedAt }, files { doc, version, updatedAt } (with the judge), updatedAt` | unique `(userId, problem)` |
| `activity` | user, day | `userId, day ("YYYY-MM-DD" in their zone), count` | unique `(userId, day)` |
| `problemStats` | problem | `slug, submissions, accepted`: judged final verdicts only (Judge Error and Judge Timeout are not counted) | unique `slug` |
| `userActivity` | user, 15-minute UTC slot | `userId, slot, submissions, accepted, unjudged, assisted` (`unjudged` is the part of `submissions` the judge itself failed, kept out of the acceptance rate; `assisted` counts Accepted submissions solved with the solution, which are in neither `submissions` nor `accepted`, 3.1.2) | unique `(userId, slot)` |
| `submissions` | submission (also the judge queue) | see `JUDGE.md` 9.2; built in step 4 (`JUDGE.md` 8.7 lists where it differs) | see `JUDGE.md` 9.2 |
| `contest_draws` | contest | `_id` (the contest id), `problems [{ slug, difficulty, hld, lld }]`, `drawnAt` | `_id` (two servers cannot draw twice) |
| `contest_entries` | reader and run | `contest, userId, name, nameKey, kind ("live" \| "virtual"), startedAt, endsAt, joinedAt` | unique `(contest, userId, kind)`; unique `(contest, nameKey)` for `live`; `userId` |
| `contest_submits` | contest Submit | `entry, contest, userId, kind, problem, half ("hld" \| "lld"), receivedAt, state ("pending" \| "right" \| "wrong" \| "void"), submissionId` | `(contest, kind, state)`; `entry`; `userId`; unique `submissionId` |

- The three `contest_*` collections belong to contests (`backend/contest/`). The problems are drawn and stored at the first request after the start, so
  no file names them. Account deletion removes the reader's rows of the last two; a draw holds no user.
- The streak is kept on the user row and updated in the same request that records the activity, so
  `GET /me/stats` reads one user row and two small counts, not a year of days.
- **Counters (`problemStats`, `userActivity`).** Written by `services/finalStats.js` right after the attempt-guarded write that ends a submission (`services/judgeQueue.js`):
  one upsert `$inc` on each, started together, never on Run and never while a row is queued or running. The guard is what makes it exactly once: a client retry
  (same `clientId`) is the same row, and a stale or repeated runner answer matches nothing, so it counts nothing. A failed bump is logged by error name and the verdict still lands;
  the loss window is the instant between the two writes. **Time zones:** the slot is 15 minutes because every real zone's offset is a whole number of 15 minutes, so slots sum
  exactly into any zone's days (daylight saving included) with the same single grouped read; a reader is capped at 100 submissions a day, so a day is at most that many
  small rows. **Backfill:** `npm run backfill:stats` (in `backend/`) rebuilds both collections from the existing rows with `$max`, so it can run twice, while live, and never
  lowers a counter that already counts trimmed rows; run it once at rollout, after the deploy.
- The judge adds a `files` half to `workspaces` and a `submissions` collection (`JUDGE.md` §9).
- **Account deletion** gets one line each for `progress`, `marks`, `notes`, `workspaces`, `activity`, `userActivity` and `submissions` (`problemStats` holds no user, so it stays) in
  `services/accountDeletion.js`.

## 5. Order of work

1. **The workspace:** `number` on problems, the workspace routes, `GET/PUT/DELETE` progress, the `progress` and
   `workspaces` collections, and account deletion.
2. **Coming back:** activity, the streak, `/me/stats`, `/me/activity`, `/me/next`, `PATCH /me`, `/daily`.
3. **Signed out to signed in:** `POST /me/sync`.

Each step is one PR into `claude/local-workspace`, with tests (in-memory MongoDB) and a why-comment on every code
block.

## 6. Later, not in this contract

- **Hints and the solution:** `GET /problems/:slug/hints`, `GET /problems/:slug/solution`, separate from the problem
  so the problem response never carries them (`13-PROBLEM-FORMAT.md` §4).
- **Submissions and a judge:** now specified in `JUDGE.md` (files per component in Python, Run in the browser,
  Submit on the server, load, stress and failure tests). A judged "solved" makes a leaderboard possible.
- **Filters and search** on the list, bookmarks and lists, notes per problem, milestones (first problem solved,
  7-day streak), reminder emails (only with consent), LLD problems.

## 7. The owner's answers (2026-12-15)

1. **The canvas:** both. The workspace holds the canvas (`design`) and the written answer (`answer`).
2. **The written answer:** one free Markdown box.
3. **"Solved":** marked by the reader until there is a judge.
4. **`/v1`:** every route, existing ones included, moves under `/v1`.

## 8. The owner's answers (2026-12-16)

1. **The canvas is 3D,** with a Miro-style left sidebar of components and services and a search bar (3.3.1, 3.3.2).
2. **The canvas and the answer are saved separately**, each with its own version, in the same row (3.3).
3. **Groups** (region, zone, network) are in format 1; the **camera** is saved with the canvas.
4. **The sidebar offers generic building blocks plus the cloud services that fill them**, not every cloud service (owner: "Build the cloud services list").
5. **Each component works:** settings, a traffic model and a run that shows load, latency and issues (3.3.3).
