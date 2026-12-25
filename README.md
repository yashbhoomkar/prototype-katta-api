# prototype-katta-api

An Express backend (Net Ninja "MERN Stack Tutorial" layout) that serves system design articles and handles Google sign-in.

The site is free for now: with sign-in off every article is whole; with `SIGNIN_REQUIRED` a `paid` article is a preview for a signed-out reader (tech.katta.cc's rule). Articles are JSON files in git, loaded into memory at startup (no article database). MongoDB stores users, sessions, each reader's problem workspaces (a canvas, the code files and a written answer), their progress ticks, bookmarks and notes, their Submits and pending-deletion notes (a user id and a time, kept about a day after an account is deleted so a retry can finish the cleanup).

## Layout

| Folder | Purpose |
| --- | --- |
| `backend/` | The Express app (`app.js` builds it, `server.js` starts it) |
| `backend/routes/` | Which URL maps to which controller |
| `backend/controllers/` | What to do when a route is hit |
| `backend/middleware/` | Code that runs before the routes (logger, `requireAuth`, `writeGuards.js`: no-store, Origin check and write rate limit for `/v1/me`; `rateLimit.js`: the fixed-window counter both limiters share, and the per-IP limiter for `/v1/simulate`) |
| `backend/models/` | `Article.js`, `Problem.js`, `Component.js` and `Canvas.js` (plain validators; `Canvas.js` checks a saved canvas), `blocks.js` (shared block registry), `rules.js` (shared slug/date checks), `User.js`, `Session.js`, `Workspace.js`, `Progress.js`, `Mark.js`, `Note.js` and `PendingDeletion.js` (Mongoose), `Files.js` (the files-half validator) and `Submission.js` (Mongoose: one stored Submit of the old judge, read only) |
| `backend/services/` | `contentStore.js` is the generic file loader; `articleStore.js` and `problemStore.js` use it; `componentStore.js` and `siteStore.js` load their single files (`componentStore.js` also builds the components lookup, id to block spec); `simulator.js` is the pure traffic simulator behind `POST /v1/simulate` (no Express or Mongoose, so the browser can reuse it; its capacity, busy, status and single-point-of-failure rules live in `judge/core/simModel.js`, `runnerClient.js` is the Unix-socket client of the judge-runner, `accepted.js` the old judge's Accepted marks; `crossRefs.js` checks links between the two |
| `backend/judge/` | What the judges share on the server: `runner/` is the judge-runner (runs the LLD judge's jobs, `ops/judge-runner@.service`), `core/` the memory limit, the file kind of a part and the simulator's capacity model |
| `backend/judge2/` | The HLD and LLD judges |
| `backend/test/` | `node:test` tests (in-memory MongoDB, no real database) |
| `content/articles/<section>/<slug>.json` | The articles: tech.katta.cc's 69 articles in its own format (`concepts`, `components`, `interview-questions`, `real-systems`). Beside the folders: `index.json` (the reading order), `groups.json` (the group names per section), `example.json` (the made-up FoodApp system the articles explain ideas with) and `problem-links.json` (the problems and challenges the articles name, mapped to this site's problems) |
| `content/problems/<slug>.json` | The problems |
| `content/solutions/<slug>.json` | The reference solution of a problem (`canvas` and `files`, in canonical form, validated at startup, `docs/API-DESIGN.md` 3.1.2); served to signed-in readers |
| `content/site.json` | Site name, tagline, nav and example disclaimer (validated at startup) |
| `content/components.json` | The canvas sidebar: categories, providers and components (validated at startup) |

## Run

```
cd backend
npm install
cp .env.example .env   # then fill in the placeholders
npm run dev            # or: npm start
npm test
```

The server refuses to start if `GOOGLE_CLIENT_ID`, `SESSION_SECRET`, `MONGODB_URI` or `FRONTEND_ORIGIN` is missing, or if any article is invalid (every error is listed).

## Environment variables

| Name | Purpose |
| --- | --- |
| `PORT` | Port to listen on (default 4000) |
| `MONGODB_URI` | MongoDB connection string (required) |
| `ACCOUNTS_DB` | Database that holds users and sessions (optional, default `techkatta_v2`; the live prototype's users stay in techkatta_proto; they are copied over in a later migration) |
| `GOOGLE_CLIENT_ID` | Google OAuth client ID, used as the ID token audience (required) |
| `SESSION_SECRET` | Secret that signs the session cookie (required) |
| `FRONTEND_ORIGIN` | Frontend origin allowed by CORS, with credentials (required: the server will not start without it). Also the only `Origin` that sign-in, sign-out and `/v1/me` writes accept (`403 bad_origin` otherwise); trailing slashes in the value are ignored |
| `SIGNIN_REQUIRED` | `1` requires sign-in for `/v1/articles` (default off) |
| `CONTENT_DIR` | Article directory (default `content/articles` at the repo root) |
| `PROBLEMS_DIR` | Problem directory (default `content/problems` at the repo root) |
| `SOLUTIONS_DIR` | Solution files directory (default `content/solutions` at the repo root; one `<problem slug>.json` per problem that has a reference solution; a bad file stops startup) |
| `JUDGE_WORKERS` | How many judge-runner instances the API hands Submits to (default 1, at most 2; `docs/JUDGE.md` 6.1) |
| `JUDGE_SOCKET_DIR` | Where the runner instances' sockets are (default `/run/judge-runner`; instance `n` is `<dir>/<n>/sock`) |
| `SITE_FILE` | Site config file (default `content/site.json` at the repo root) |
| `COMPONENTS_FILE` | Components file (default `content/components.json` at the repo root) |
| `RELEASE_NAME` | Release folder name echoed by `/health` (set by the deploy) |
| `TRUST_PROXY` | Which proxy Express believes for the client IP (default `loopback`: nginx on the same host). A number is a count of proxies, `false` turns trust off, anything else is an address list. The per-IP limiter on `POST /v1/simulate` keys on that IP, so nginx must send `X-Forwarded-For` (see `ops/DEPLOY.md`); `true` is refused at startup because it would let a visitor pick their own IP |
| `NODE_ENV` | `production` makes the session cookie `Secure` |

## Routes

Every API route lives under `/v1`; the unprefixed paths return `404` `{"error":"Not found"}`. `GET /health` is the one exception and stays at the root, because the deploy workflow curls it and it is infrastructure, not the API. It returns `200` `{status,articles,release?}`.

| Route | Result |
| --- | --- |
| `GET /v1/site` | `200` the site config `{name,tagline,nav,example,updated}` plus `counts` `{articles:{total,bySection},problems:{total,byDifficulty}}` computed at startup. Always public; `ETag`/`304`. |
| `GET /v1/articles` | `200` `{"articles":[{section,slug,group,no,tag,access,date,updated,title,dek,readingMinutes,fig?}],"problemLinks":{<tech.katta.cc problem or challenge>:<this site's problem slug or null>}}` in the reading order of `index.json`. Optional `?section=concepts\|components\|interview-questions\|real-systems`; an unknown section is `400`. Always public (headers only). |
| `GET /v1/articles/:slug` | `200` `{"article":{...the file, example, updated, readingMinutes}}` (the `practice` answers are never served), or `404` `{"error":"Article not found"}`. When sign-in is required (`SIGNIN_REQUIRED`), a signed-out reader gets a paid article as a preview `{...header, body:[first two paragraphs], headings, locked:true}`; `free` articles and signed-in readers get the whole. |
| `GET /v1/problems` | `200` `{"problems":[{slug,number,title,difficulty,topics,updated}]}` (header fields only), sorted by `number`. Optional `?difficulty=easy\|medium\|hard` (unknown is `400`) and `?topic=<slug>` (free-form; no match is an empty list). Public, no sign-in. |
| `GET /v1/problems/:slug/solution` | `200` `{"canvas":{...},"files":{...},"writeup":null}`: the problem's reference solution. **Signed in only**: `401` `{"error":"Signed out"}` otherwise, `404` `{"error":"Solution not found"}` for an unknown problem or one with no solution. `no-store`. |
| `GET /v1/problems/:slug` | `200` `{"problem":{...full problem, number},"nav":{prev,next},"links":{articles,problems}}`, or `404` `{"error":"Problem not found"}`. `nav.prev` / `nav.next` are the neighbours in `number` order, each `{slug,number,title,difficulty}` or `null` at either end (the top bar's arrows). `links.articles` is `related.articles` as `[{slug,section,title}]`, `links.problems` is `related.problems` as `[{slug,number,title,difficulty}]` (`[]` when none), both in the order the file lists them. All three are built once at startup. Public, `ETag`/`304`. |
| `POST /v1/auth/google` | Body `{credential,termsAccepted}`. `200` `{user:{id,email,name,picture}}` and sets the `tk_session` cookie. `400` bad or missing credential or a wrong `termsAccepted` (`terms_required`), `401` failed verification or unverified email. Needs an `Origin` equal to `FRONTEND_ORIGIN`, else `403` `{"error":"bad_origin"}`. 120 a minute per client IP, then `429` `{"error":"too_many_requests"}` with `Retry-After`. |
| `GET /v1/auth/config` | `200` `{enabled:true,provider:'google',clientId,signinRequired,termsVersion}`. Public (a Google client ID is public by design), `Cache-Control: public, max-age=300`. |
| `GET /v1/auth/me` | `200` `{user}`, or `401` `{"error":"Signed out"}`. On the renovate deployment only (`AUTH_DISABLED=renovate`, see below) a signed-out request gets the fixed test user `katta-test` instead of `401`. |
| `POST /v1/auth/signout` | `204`, clears the cookie. Needs the `Origin` (else `403` `bad_origin`). |
| `POST /v1/auth/signout-all` | Signed in only. Deletes every session of the user (every browser), clears the cookie, `204`. `401` without a session. Needs the `Origin` (else `403` `bad_origin`). |
| `DELETE /v1/me` | Signed in only. Body `{"confirm":"delete my account"}` (otherwise `400`). Deletes the account and all its data, submissions included, and cuts off a run of theirs that is in flight on a runner (`services/accountDeletion.js`). The commit point is deleting the user row: before it nothing is deleted and a failure is a `500` you can repeat; after it, sessions, workspaces and progress are cleanup that the server retries (at startup and hourly, `retryPendingDeletions`) until it works. A pending-deletion note stays for a 24 h grace period, so a late save's stray rows are swept too; a note whose user row still exists (the delete never committed) is just dropped and the person's data is left alone. A save that was already running when the delete committed checks, after its write, that the user still exists and removes its own rows if not (`401`). Clears the cookie, `204`. `401` without a session. |
| `GET /v1/components` | `200` `{categories:[{id,title}],providers:[{id,title}],components:[{id,title,category,provider,block,aliases,summary,docs?,retired?}]}`: the canvas sidebar (API-DESIGN 3.3.2), built once at startup. Always public; `ETag`/`304`, `Cache-Control: public, max-age=300`. |
| `POST /v1/simulate` | Public: no sign-in, no `Origin` check, no cookie. Body `{canvas}`, the same format and the same checks as a canvas save (`400` names the path, `413` over 65,536 bytes). `200` `{nodes:{<id>:{read,write,capacity,utilisation,instances,status,latencyMs}},edges:[{from,to,rps}],clients:{<id>:{readMs,writeMs}},issues:[{severity,code,node,message,edge?}]}`: the load, the latency and the problems of the design (API-DESIGN 3.3.3, "How the run works" below). `Cache-Control: no-store`. Its own limiter: 60 runs a minute per client IP (an IPv6 address counts as its /64, an IPv4-mapped one as the IPv4), then `429` `{"error":"too_many_requests"}` with `Retry-After`. |
| `GET /v1/me/problems/:slug/workspace` | Signed in. `200` `{workspace:{answer:{text,version,updatedAt},canvas:{doc,version,updatedAt},files:{doc,version,updatedAt}}}`, or `{workspace:null}` before the first save. `canvas.doc` is the saved canvas (`null` before anything is drawn) and `files.doc` the saved code (`null` before anything is written); both are sent from its stored text without parsing it; `answer.text` is `""` and `updatedAt` `null` until saved. Unknown problem `404` `{"error":"Problem not found"}`. |
| `PUT /v1/me/problems/:slug/workspace/canvas` | Signed in. Body `{canvas,version}`: `canvas` a canvas document (format 1, see below), `version` an integer of 0 or more (`0` = this half's first save, otherwise the canvas version last seen). `200` `{canvas:{doc,version,updatedAt}}` with `version + 1` and `doc` the stored canonical copy. `400` with a message that starts with the path of the problem (`canvas.nodes[3].pos must be 3 whole numbers ...`); `null` is refused (to clear, use `DELETE`). `413` over 65,536 bytes (63 KiB of canvas + 1 KiB for the wrapper, so the request fits `fetch` keepalive's 64 KiB cap). |
| `PUT /v1/me/problems/:slug/workspace/answer` | Signed in. Body `{answer,version}`: `answer` a string of at most 50,000 characters, `version` as above for the answer half. `200` `{answer:{text,version,updatedAt}}` with `version + 1`. `400` names the bad field; `413` over 301,024 bytes (6 bytes for each of 50,000 characters + 1 KB, computed in `models/Workspace.js`). |
| `PUT /v1/me/problems/:slug/workspace/files` | Signed in. Body `{files,version}`: `files` is `{language:"python", files:{"<name>.py":"<code>"}, notes?:{"<part id>":"<text>"}}`, `version` as above for the files half. Limits: a path matches `^[a-z][a-z0-9_]{0,40}\.py$`, at most 40 files, 20 KB each and 200 KB in all (UTF-8 bytes), notes at most 2 KB each and 40 KB in all, valid Unicode and no control characters except tab, line feed and carriage return. `200` `{files:{doc,version,updatedAt}}` with `version + 1` and `doc` the stored canonical copy (files and notes sorted, empty notes dropped). `400` names the file and line (`files.files["a.py"] line 2 has a control character`). `413` over 512 KB (this route has its own parser). |
| `GET /v1/me/problems/:slug/submissions` | Signed in. The reader's past Submits to the old judge (there is no POST any more): `200` `{submissions:[{id,status,verdict,passed,total,hiddenPassed,score,solvedWithSolution,phase,createdAt}]}`, newest first, at most 50. |
| `GET /v1/me/problems/:slug/submissions/:id` | Signed in, the reader's own only (anything else is `404` `{"error":"Submission not found"}`). `{submission}`: `{id,status,createdAt}` for one the old judge never finished, else the verdict, the stored result, `canvas` and `files`. |
| `DELETE /v1/me/problems/:slug/workspace` | Signed in. `204`, also when there was none; clears all three halves. Progress is left as it is. Works for any well-formed slug (`^[a-z0-9][a-z0-9-]{0,63}$`, otherwise `404`), even for a problem since removed from the content, so saved work can always be deleted. |
| `GET /v1/me/progress` | Signed in. `200` `{articles:{<slug>:{status,at}},problems:{<slug>:{status,at}}}` from one query; ticks for slugs that no longer exist are left out. |
| `GET /v1/me/progress/problems/:slug` | Signed in. `200` `{status,at}` for the one problem's tick, or `{status:null}` if never ticked (one indexed read; the "Solved" tick by the problem's title). Unknown problem `404` `{"error":"Problem not found"}`. `no-store`; no `Origin` needed. |
| `GET /v1/me/progress` (old judge's marks) | The answer also has `accepted:{<slug>:<time>}`, `solvedWithSolution` and `hldAccepted`, read from the stored submissions. `GET /v1/me/progress/problems/:slug` has `acceptedAt`, `solvedWithSolution` and `hldAcceptedAt`. Unticking never removes a mark. |
| `GET /v1/me/activity?year=YYYY&tz=Area/City` | Signed in. `200` `{from,to,days:[{date,submissions,accepted}],totals:{submissions,activeDays,maxStreak,currentStreak}}` for the profile heat map. `year` (2020 to this year) picks a calendar year; the default is the 365 days ending today. `tz` is an IANA name (UTC by default) and sets where a day starts, so the same submission can land on different dates for different readers. Only days with a submission are listed. One aggregation answered from the `(userId, createdAt, verdict)` index. A bad `year` or `tz` is `400` `{"error":...}`. `no-store`. |
| `GET /v1/me/profile-stats` | Signed in. `200` `{user:{name,picture,joinedAt},solved:{all,easy,medium,hard},attempting,acceptance:{accepted,submissions,rate},recent:[{id,at,problem:{slug,number,title,difficulty}}]}`; each `solved` entry is `{solved,total}`. Three reads at most. `rate` is `null` before any finished submission. `no-store`. |
| `PUT /v1/me/progress/articles/:slug` | Signed in. Body `{status:"read"}`. `200` `{status,at}`. Other status `400`, unknown slug `404` `{"error":"Article not found"}`. |
| `PUT /v1/me/progress/problems/:slug` | Signed in. Body `{status:"attempted"\|"solved"}`. `200` `{status,at}`. Other status `400`, unknown slug `404` `{"error":"Problem not found"}`. |
| `DELETE /v1/me/progress/:kind/:slug` | Signed in. `kind` is `articles` or `problems`. `204`, also when there was nothing; any other kind is `404` `{"error":"Not found"}`. |
| `GET /v1/me/marks` | Signed in. `200` `{marks:[<slug>]}`, the bookmarked problems, oldest mark first; slugs that no longer exist are left out. |
| `PUT /v1/me/marks/:slug` | Signed in. `204`; a repeat keeps the first time. Unknown problem `404` `{"error":"Problem not found"}`. |
| `DELETE /v1/me/marks/:slug` | Signed in. `204`, also when there was none. Works for any well-formed slug, so a mark on a removed problem can be cleared. |
| `GET /v1/me/notes` | Signed in. `200` `{notes:{<slug>:{text,updatedAt}}}`; notes on problems that no longer exist are left out. |
| `PUT /v1/me/notes/:slug` | Signed in. Body `{text}`, at most 16000 characters (else `400`), stored as sent. `200` `{text,updatedAt}`. Empty or whitespace-only text deletes the note (also for a removed problem) and answers `{text:"",updatedAt:null}`. Otherwise unknown problem, or a malformed slug, is `404`. |

The three workspace halves (canvas, files and answer) have separate versions, so typing an answer never conflicts with dragging a part or editing code. Each save is one atomic write: it matches only if that half's version is the one sent, and a first save (`version: 0`) creates the row if it does not exist. A stale or lost save is `409` `{error:"version_conflict",workspace}`, where `workspace` is the current copy of all three halves in the same shape as `GET` (or `null` if deleted). The save that creates the row also marks the problem `attempted` unless it already has a status; later saves of either half leave the tick alone, so unticking a problem sticks, and after `DELETE` the next save marks it again.

Article and problem responses carry an `ETag` and `Cache-Control: public, max-age=300, stale-while-revalidate=86400`, and answer `If-None-Match` with `304`. When `SIGNIN_REQUIRED=1` they use `private` instead of `public`. Anything else returns `404` `{"error":"Not found"}`.

`POST /v1/auth/google`, `/v1/auth/signout` and `/v1/auth/signout-all` change the session cookie, so they need the same `Origin` check (`403` `bad_origin`, and refused when `FRONTEND_ORIGIN` is unset). `GET /v1/auth/me` and those POSTs answer `Cache-Control: no-store`; `GET /v1/auth/config` stays public and cacheable.

**Sign-in switched off for renovate.** `AUTH_DISABLED` is a per-deployment setting (not a secret) that only `.github/workflows/deploy-renovate.yml` sets, to exactly `renovate`; `deploy.yml` (prototype) and production never set it, and any other value (a typo, `1`, `true`) leaves Google sign-in required. When it is on, every route that needs a signed-in user (`/v1/auth/me`, all of `/v1/me`, Submit for HLD, a problem's solution) runs, for a request with no live session, as one fixed user, `katta-test` (stored once at startup with `test: true`, googleSub `test:katta-test`); a real Google session still wins, and `DELETE /v1/me` on the test account is `403` `{"error":"test_account"}`. Rate limits and the Origin check are unchanged.

Everything under `/v1/me` is personal: responses are `Cache-Control: no-store`, and it needs the session cookie (`401` otherwise). A path under `/v1/me` that is not a route is the plain `404`, whoever asks. Writes (anything but `GET`/`HEAD`) also need:

- an `Origin` header equal to `FRONTEND_ORIGIN`, else `403` `{"error":"bad_origin"}`. If `FRONTEND_ORIGIN` is not set, every `/v1/me` write is refused, so set it in every environment that serves the frontend;
- to stay under the per-user rate limit (120 writes a minute, in memory per process), else `429` `{"error":"too_many_requests"}` with `Retry-After` in seconds.

## Adding an article

Articles are tech.katta.cc's, adopted as is: copy the file from `tech-katta-api/content/articles/<section>/<slug>.json`.

1. The folder must equal `section` (`concepts`, `components`, `interview-questions`, `real-systems`) and the file name must equal `slug`.
2. The shape is `{ section, slug, group, no, tag, access ("free"|"paid"), date ("9 Nov 2026"), title, dek, body[] }`, optionally `sources` (`[{label,url}]`, https) and `practice` (kept in the file, never served). `group` must be a group id of that section in `groups.json`.
3. Block `t` is one of `h2`, `h3`, `p`, `list`, `example`, `type`, `analogy`, `code`, `fig`, `table`, `more`, `lab` (the fields are in `backend/models/Article.js`). A `fig` names a figure drawn by the frontend (`id`), and a `lab` card's `to` must have an entry in `problem-links.json`.
4. Add `<section>/<slug>` to `index.json` at the place it should be read, restart the server. A bad article stops startup with every problem listed. `readingMinutes` (words of the body / 230, at least 3, as tech.katta.cc counts), the JSON body, the preview and the ETags are computed once at load.

## Adding a problem

1. Create `content/problems/<slug>.json`; the file name must equal `slug`.
2. Use this shape (see `content/problems/restaurant-search.json`):

```
{ "format": 1, "slug", "number" (1, 2, 3 ...), "title", "difficulty" (easy|medium|hard), "topics": [1+ lowercase slugs], "updated" (YYYY-MM-DD),
  "related": { "articles": [slugs], "problems": [slugs] (optional) },
  "sections": [{ "id", "title", "blocks": [...] }] }
```

   `number` is the display number ("Problem 01"): a positive integer, unique across all problems, and the list is sorted by it. The slug never changes, the number may when the order does. `format` must be a known version. Format 1 requires the sections `brief`, `requirements` and `constraints`, first and in that order; more sections may follow, with unique lowercase ids and non-empty blocks. The required sections per version live in `FORMATS` in `backend/models/Problem.js`, so a new version is one entry. Block types come from the shared registry in `backend/models/blocks.js` (the same list articles use; a new type is one entry there).
3. Every `related.articles` slug must be an existing article, and every article `lab` block's `problem` must be an existing problem. `related.problems` (optional, LeetCode's "Similar questions") is an array of problem slugs, each an existing problem other than this one, with no repeats; it feeds `links.problems`, so the order is the order shown. The previous/next arrows (`nav`) need no field: they follow `number`. Restart the server: any error stops startup with every problem listed.

## The canvas document

A saved canvas is one JSON document (full contract: `docs/API-DESIGN.md` 3.3.1):

```
{ "v": 1,
  "nodes":  [{ "id", "component" (an id from components.json), "pos": [x,y,z], "label"?, "parent"? (a group id), "props"? (settings, below), "file"? (a code file name, parts that have code), "app"? (a client's id from the judge file, client parts only) }],
  "groups": [{ "id", "kind" (region|zone|network|subnet|group), "label"?, "pos": [x,y,z], "size": [w,d], "parent"? }],
  "edges":  [{ "from", "to" (node ids), "label"? }],
  "view":   { "target": [x,y,z], "dist", "yaw", "pitch", } (optional) }
```

Whole-number positions within +-10,000; at most 200 nodes, 50 groups and 400 edges; ids `^[A-Za-z0-9_-]{1,32}$`, unique across nodes and groups; groups nest at most 4 deep with no loops; one arrow per `from`-`to` pair; at most 63 KB once saved (so the whole request fits `fetch` keepalive's 64 KB cap). The server checks the document (`models/Canvas.js`, one pass) and never grades the design. It stores a canonical compact copy (fixed key order, optional fields left out, `view` rounded to 2 decimals) as text and sends that text back unchanged.

**Settings (`props`).** A node may carry `props: { <key>: <value> }`. Each generic block declares its settings in `content/components.json` (`props: [{ key, title, kind: "int"|"number"|"bool", min, max, default, unit }]`; a bool has no `min`, `max` or `unit`), and a cloud service uses its block's. A value of the wrong kind (an `int` must be a whole number, a `number` finite, a `bool` true or false) or a `props` that is not an object is `400` naming the path, for example `canvas.nodes[2].props.replicas must be a whole number from 0 to 15`. Anything the file's later changes could explain is cleaned instead of refused, so an old canvas always saves again: a key the block no longer declares is dropped, and a number outside the range is clamped to it (an `int` stays whole). The stored copy has the keys in the block's declared order, values equal to the default dropped, `props` left out when nothing differs, and `number` values rounded to 2 decimals.

## How the run works

`POST /v1/simulate` runs `services/simulator.js` over a canvas that passed the same validator as a save. It teaches, it does not grade, and every number is a round teaching assumption written in `content/components.json`, not a provider's limit or price. It is one pass over the graph, O(parts + arrows).

1. **Roles.** Each generic block has a `role` that decides how traffic moves through it: `source` (client, scheduler: start the traffic), `proxy` (dns, waf, load-balancer, api-gateway: split evenly across targets; the gateway first drops what is over its `rateLimit`), `edge-cache` (cdn) and `cache` (forward the misses, `1 - hitRatio` of the reads, and every write, split evenly when there are several targets), `compute` (server, function, worker, workflow, realtime-gateway, ml-model: call every target; with a cache and a store among the targets it is cache-aside: the cache gets the reads, the store gets the misses and the writes; with several caches the reads are split evenly between them, and so are the writes when the server has no store arrow, and the server sends a store the misses of those caches that don't point at it; a cache that points at the store forwards its own misses there, so if every cache does, it is read-through and the server sends only writes), `store` (the end of the line; an arrow out of one carries only its writes), `queue` (consumers share the messages), `fanout` (event-stream, pubsub, data-pipeline: every consumer gets a full copy, and a pipeline's capacity is its `throughput`; only `partitions` instances of a consumer can work on a stream's messages, and only on those; other traffic uses them all) and `sink` (external-service, notification, identity, secrets, monitoring: they end the line). A part that no reached part calls is `UNREACHABLE` and sends nothing, so what it points at is unreached too.
2. **Order.** A depth-first pass over the live arrows (those that do not leave a queue, stream, topic, pipeline or database) finds the loops of live calls (arrows out of a sink are ignored for loops, since a sink forwards nothing), then a second pass gives a topological order and finds the arrows that close the rest; a loop counts as live when it can be closed using live calls alone, whatever order the parts were reached in; a loop of live calls is cut, reported as `CYCLE` (an error) and ignored. A loop that passes through a queue, stream, topic, pipeline or a database's change arrow is normal (a worker calling back into the API): its closing arrow is cut for the order but reported only as `ASYNC_LOOP` (info), and the traffic it carried, measured with the final queue shares, is added back at its target in the final pass, once, not followed round again (the arrow shows exactly the amount added). An arrow into a client is reported (`ARROW_INTO_CLIENT`) and ignored.
3. **Load.** In that order each part receives the reads and writes its callers send, applies its role's rule and passes the result along each arrow (the arrow's `rps` is the reads plus the writes sent along it). A queue's consumers pull, so a queue's messages are shared in proportion to what each consumer has to spare (capacity x the share not busy with other callers; evenly when none has any), which takes a first pass to see the other load and a second to apply it (repeated for queues chained one after another, up to 4 rounds, until no split moves); with a cut async loop as well there is one more measuring pass with the final shares, and the final pass adds the loop's traffic back.
4. **Capacity.** A block's `model` gives reads and writes per second per unit, and the setting that counts the units (`units`, such as `instances`, `shards`, `nodes` or `partitions`); `null` means managed, never the bottleneck. Replicas (`readReplicas`, switched by `readFromReplicas` where a block has it) add read capacity only. Function capacity is `maxConcurrency * 1000 / latency`; an external service's capacity is its `rateLimit` and its latency its `latencyMs`; a data pipeline's capacity is its `throughput`. A server with `autoscale` grows from `instances` up to `maxInstances` to stay under 60 % busy.
5. **Status and latency.** Utilisation is `reads / read capacity + writes / write capacity` (each term only when that capacity is finite): a sum, because reads and writes compete for the same instances. Autoscale uses the same figure. `ok` under 70 %, `hot` from 70 %, `overloaded` from 100 %. A part's latency is its own (weighted by the reads and writes it gets) times `1 / (1 - utilisation)` capped at 10, and `null` when overloaded. A client's `readMs` and `writeMs` add up down the calls: averaged across a load balancer's targets, weighted by the hit ratio at a cache, stopping at a queue or stream, and `null` if any part on the way is overloaded.
6. **Issues.** Errors: `NO_CLIENT`, `CYCLE`, `OVERLOADED`, `ARROW_INTO_CLIENT`. Warnings: `HOT`, `UNREACHABLE`, `SINGLE_POINT_OF_FAILURE`, `QUEUE_BACKLOG`, `NO_CONSUMER`, `DIRECT_DATABASE_ACCESS`, `ANALYTICS_IN_REQUEST_PATH`, `SECRETS_PER_REQUEST`, `RATE_LIMITED`. Info: `CONSUMERS_CAPPED`, `ASYNC_LOOP`. A node also carries `streamInstances` when a stream's partitions limit how many consumer instances can work on its messages; autoscale does not add instances for that share beyond the partitions. Each has a one-sentence `message` that says what to change; arrow issues also carry `edge: {from,to}`. Sorted errors first, then warnings, then info, then in the order of the parts, at most 100.

## Adding a component

1. Edit `content/components.json`. A generic block is `{ "id": "cache", "title", "category", "provider": null, "block": null, "aliases": [lowercase search words, at most 12], "summary" (at most 160 characters) }` and has no `docs`. A cloud service is the same with `"id": "<provider>.<name>"` (`aws.elasticache`), `provider` set, `block` naming the generic block it fills, and a required `"docs"`: an `https` link to the provider's own page for it, which must start with one of `https://aws.amazon.com/`, `https://docs.aws.amazon.com/`, `https://cloud.google.com/`, `https://firebase.google.com/`, `https://learn.microsoft.com/` or `https://azure.microsoft.com/`. `category` and `provider` must be ids from the file's `categories` and `providers`; `title` is at most 60 characters. Keep services grouped by block (in the blocks' order), then `aws`, `gcp`, `azure`.
   - **A generic block also declares how it works** (a service never does; it uses its block's): `"role"` (one of the nine above), `"props"` (its settings, see "The canvas document") and `"model"` (`{ capacity: { read, write } | null, latencyMs: { read, write }, units?, readReplicas?, readFromReplicas? }`, the last three naming settings). The validator checks them at startup, including that a block the engine treats specially declares the settings it reads, so a typo cannot turn into `NaN` in a run.
   - **Check the name on the provider's page before adding a service:** use its current official name as `title` (providers rename often), and put the old names people still type, and the open-source engine it runs (`redis`, `postgres`, `kafka`), in `aliases`. Leave out services that are retired or closed to new customers. The `summary` is one plain line on what it is and when to use it, with no numbers, limits or prices, which go out of date.
2. Never delete a component that a saved canvas may use: set `"retired": true` instead, so old canvases still open and save. The same goes for settings: never rename a prop (a saved value under the old name would be lost); to retire one, just remove it, and old values are dropped on the next save. Narrowing a range is safe too: old values are clamped to it.
3. Restart the server: a bad file stops startup with every problem listed (`models/Component.js`).

## Google sign-in flow

1. The frontend shows the Google Identity Services button and receives an ID token (`credential`) in the browser.
2. It shows "By signing in you accept the Terms and Privacy Policy" and sends `POST /v1/auth/google` with `{ "credential": "<token>", "termsAccepted": "<termsVersion from GET /v1/auth/config>" }` (a wrong or missing version is `400 terms_required`) and `credentials: 'include'`.
3. The API verifies the token with `google-auth-library` (audience `GOOGLE_CLIENT_ID`), requires `email_verified`, upserts the user by Google ID, sets `lastLoginAt` and records `terms` (version and time, kept unchanged on a repeat sign-in of the same version).
4. It sets an httpOnly `tk_session` cookie (a random token; the database stores only its HMAC in `sessions`, 30 days sliding, capped at 90 days from sign-in, SameSite=Lax, path `/`, `Secure` in production) and returns the user.
5. The frontend calls `GET /v1/auth/me` to restore the session `POST /v1/auth/signout` to sign out this browser and `POST /v1/auth/signout-all` to sign out everywhere. All calls must use `credentials: 'include'`, and `FRONTEND_ORIGIN` must match the frontend origin.

## Code comments

Every code block (function, middleware group, non-trivial guard, chosen constant, schema, test) carries a short comment explaining why it exists: the decision, risk or requirement, not a restatement of the code. This helps code reviewers.
