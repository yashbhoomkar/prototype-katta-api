# API contract for the website

Everything the frontend can call, as of `main`. Every example below comes from a real run of this API
against the sample seed (`npm run db:seed`), with headers cut down to the relevant ones; ids, timestamps and
tokens will differ on your machine.

- **Base URL:** `http://localhost:5100` locally; the deployed API's URL in production. Paths below start at `/`.
- **Format:** JSON in, JSON out, UTF-8. Send `Content-Type: application/json` on a request with a body (limit 100 KB).
- **Time:** every timestamp is ISO 8601 in UTC (`2026-12-01T00:00:00.000Z`).
- **Slugs** (`:course`, `:lesson`) are lowercase words joined by single hyphens, max 100 characters.
  A bad slug is a 400; a well-formed slug that does not exist is a 404.
- **No internal ids** appear in content responses. Fields are listed explicitly.

## How to read this document

### Two kinds of endpoint

| Kind             | Endpoints                                                                                              | CORS                                                                                                                           | Cookie                 | Cache                            |
| ---------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------- | -------------------------------- |
| **Public**       | `/health`, `/ready`, `/v1/courses…`, `/v1/lessons/latest`, `/v1/search`, `/v1/sitemap`, `/v1/feedback` | `Access-Control-Allow-Origin: *`, no credentials. Any origin may call them.                                                    | never sent, never read | cacheable (see each endpoint)    |
| **Credentialed** | `/v1/auth/*`, `/v1/me…`                                                                                | `Access-Control-Allow-Origin: <your origin>` and `Access-Control-Allow-Credentials: true`, only for origins in `CORS_ORIGINS`. | `tk_session`           | always `Cache-Control: no-store` |

Because public responses use `*`, **do not send `credentials: 'include'` to a public endpoint**: a browser refuses
a credentialed request to a `*` response. Plain `fetch(url)` is right for them.

### Calling the credentialed endpoints

The session is an `httpOnly` cookie the page cannot read, so the browser must be told to send it:

```js
const API = 'http://localhost:5100';

// Reading
const res = await fetch(`${API}/v1/me`, { credentials: 'include' });

// Changing something (PUT, POST, DELETE)
await fetch(`${API}/v1/me/progress/sample-system-design/latency-and-throughput`, {
  method: 'PUT',
  credentials: 'include',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ status: 'completed' }),
});
```

- **`Origin` header (CSRF check).** Every `POST`, `PUT` or `DELETE` under `/v1` (except `/v1/feedback`) must carry an
  `Origin` that is listed in the API's `CORS_ORIGINS`, otherwise the API answers `403 forbidden`. A browser adds
  `Origin` by itself on these requests; you do not set it in page code. When testing with `curl`, add
  `-H 'Origin: http://localhost:5173'`.
- **Preflight.** A `PUT` with a JSON body, or any `DELETE`, makes the browser send an `OPTIONS` request first. The API
  answers it (204) for allowed origins; there is nothing to do on the frontend.
- **Cookie:** `tk_session`, `httpOnly`, `Secure`, `SameSite=Lax`, no `Domain` (it belongs to the API host), path `/`,
  30 days, lengthened at most once a day. The website never sees its value. To know whether someone is signed in, call
  `GET /v1/me`.
- **`SameSite=Lax` and the API's host.** The cookie is sent on `fetch(..., { credentials: 'include' })` only when the
  website and the API are on the **same site** (the same registrable domain, e.g. `katta.cc` and `api.katta.cc`;
  `localhost:5173` and `localhost:5100` count as the same site). Different ports are fine; different domains are not.

### Errors

Every error has the same shape and is never cached (`Cache-Control: no-store`):

```json
{ "error": { "code": "not_found", "message": "Lesson not found" } }
```

`details` is added for validation errors (a list of what was wrong). Switch on `code`, show `message` only to developers.

| Status | `code`                                                     | When                                                                        |
| ------ | ---------------------------------------------------------- | --------------------------------------------------------------------------- |
| 400    | `bad_request`, `bad_json`                                  | A bad slug, query or body                                                   |
| 401    | `unauthorized`                                             | `/v1/me…` without a valid session                                           |
| 403    | `forbidden`                                                | A state-changing request whose `Origin` is missing or not in `CORS_ORIGINS` |
| 404    | `not_found`                                                | Unknown course, unknown lesson, a draft or scheduled lesson, unknown path   |
| 413    | `bad_request`                                              | Body over 100 KB                                                            |
| 429    | `too_many_requests`                                        | `POST /v1/feedback`: over 10 a minute from one IP (`Retry-After` is set)    |
| 500    | `internal_error`                                           | Our bug. Nothing about the cause is exposed                                 |
| 503    | `sign_in_unavailable`, `feedback_unavailable`, or `/ready` | A feature is not configured, or the database is down                        |

The 403 for a bad `Origin` carries no CORS headers, so a browser page on an origin that is not in `CORS_ORIGINS` (say a dev server on another port) sees a generic CORS failure rather than this JSON. Add that origin to `CORS_ORIGINS`; `curl` shows the real 403.

### Caching of public responses

Public responses have an `ETag`; send it back as `If-None-Match` and a `304` comes back with no body. Browsers and
Cloudflare do this for you. A lesson published or edited shows up within the cache time shown for each endpoint:
at most about 5 minutes (plus 1 minute in the browser) for course and lesson endpoints, and up to an hour for the sitemap.

---

## Health

### `GET /health`

The process is up. Never touches the database.

- **Params / body:** none. **Cookie:** no. **CORS:** public `*`. **Cache:** none set.
- **200**

```json
{ "status": "ok", "version": "dev", "uptimeSeconds": 11 }
```

### `GET /ready`

The database answers.

- **Params / body:** none. **Cookie:** no. **CORS:** public `*`. **Cache:** none set.
- **200**

```json
{ "status": "ready", "checks": { "database": true } }
```

- **503** when the database does not answer: `{ "status": "not_ready", "checks": { "database": false } }`

---

## Library (public, cacheable)

All of these: **no cookie**, **CORS `*`**, successful responses `Cache-Control: public, max-age=60, s-maxage=300`
unless noted.

### `GET /v1/courses`

Every course in display order, with its published lesson count.

- **Params / body:** none.
- **200**

```json
{
  "courses": [
    {
      "slug": "sample-system-design",
      "title": "Sample: System Design",
      "summary": "A sample course used in development. Not real content.",
      "status": "open",
      "lessonCount": 3
    }
  ]
}
```

`status` is `open` or `coming_soon`. A `coming_soon` course can have `lessonCount: 0`.

### `GET /v1/courses/:course`

The table of contents: modules in order, each with its published lessons in reading order. Drafts and scheduled
lessons are not listed.

- **Params:** `course` (slug). **Body:** none.
- **200**

```json
{
  "course": {
    "slug": "sample-system-design",
    "title": "Sample: System Design",
    "summary": "A sample course used in development. Not real content.",
    "status": "open"
  },
  "modules": [
    {
      "position": 1,
      "slug": "foundations",
      "title": "Foundations",
      "summary": "The words and numbers every design discussion uses.",
      "lessons": [
        {
          "slug": "what-system-design-is",
          "title": "What system design is",
          "summary": "Choosing the parts of a system and how they talk, under real limits.",
          "isFree": true,
          "readingMinutes": 1
        },
        {
          "slug": "latency-and-throughput",
          "title": "Latency and throughput",
          "summary": "How long one request takes, and how many fit in a second.",
          "isFree": true,
          "readingMinutes": 1
        }
      ]
    },
    {
      "position": 2,
      "slug": "storage",
      "title": "Storage",
      "summary": "How data is kept, found and copied.",
      "lessons": [
        {
          "slug": "how-databases-store-data",
          "title": "How databases store data",
          "summary": "Pages, indexes and logs.",
          "isFree": true,
          "readingMinutes": 1
        }
      ]
    }
  ]
}
```

- **404** `not_found` ("Course not found"); **400** for a bad slug.

### `GET /v1/courses/:course/lessons/:lesson`

One published lesson with its module and its neighbours in reading order (across modules).

- **Params:** `course`, `lesson` (slugs). **Body:** none.
- **200**

```json
{
  "course": "sample-system-design",
  "module": { "position": 1, "slug": "foundations", "title": "Foundations" },
  "lesson": {
    "slug": "latency-and-throughput",
    "title": "Latency and throughput",
    "summary": "How long one request takes, and how many fit in a second.",
    "isFree": true,
    "locked": false,
    "readingMinutes": 1,
    "headings": [{ "id": "they-are-different", "text": "They are different", "level": 2 }],
    "body": "# Latency and throughput\n\nLatency is how long one request takes. Throughput is how many requests finish each second.\n\n## They are different\n\nA system can have low latency and low throughput at the same time.",
    "blocks": [
      {
        "type": "paragraph",
        "text": "Latency is how long one request takes. Throughput is how many requests finish each second."
      },
      { "type": "heading", "level": 2, "id": "they-are-different", "text": "They are different" },
      { "type": "paragraph", "text": "A system can have low latency and low throughput at the same time." }
    ],
    "publishedAt": "2026-12-01T00:00:00.000Z",
    "updatedAt": "2026-12-03T09:20:42.098Z"
  },
  "previous": { "slug": "what-system-design-is", "title": "What system design is" },
  "next": { "slug": "how-databases-store-data", "title": "How databases store data" }
}
```

- **`blocks` is what the website renders**: the lesson compiled to a list of typed blocks (see below). `body` is the
  same text as Markdown, for a fallback or an RSS feed. **`blocks` is `[]` for a lesson that has not been compiled
  yet, so render `blocks` when it is not empty and fall back to `body` otherwise.**
- `headings` lists the headings in order (`id`, plain `text`, `level` 2 to 4), for an "on this page" list; each `id`
  matches the `id` of the heading block, so `#they-are-different` can scroll to it.
- `previous` / `next` are `null` at the start and end of the course.
- **Block types.** Inline text (bold, italic, `code`, links) stays Markdown inside a block's text; render it with a
  Markdown renderer. There is no raw HTML anywhere, and links are `http(s):`, `mailto:` or relative. The writer's rules
  are in [lesson-format.md](lesson-format.md).

| `type`      | Fields                                                  |
| ----------- | ------------------------------------------------------- |
| `paragraph` | `text`                                                  |
| `heading`   | `level` (2, 3 or 4), `text` (Markdown), `id`            |
| `code`      | `lang` (`text` when none was given), `code` (verbatim)  |
| `callout`   | `kind` (`note`, `tip` or `warning`), `text`             |
| `image`     | `src` (a `/path` or an `http(s)` URL), `alt`            |
| `list`      | `ordered` (boolean), `items` (list of Markdown strings) |

Ignore a `type` you do not know yet (quiz and trade-off blocks are planned) instead of failing the page.

- **Locked lessons.** A lesson that is not free (`isFree: false`) is still listed and still returns its metadata, but
  `locked` is `true`, **`body` is `null` and `blocks` is `[]`**. The text is never sent, so it can never leak through the shared cache.
  Show a sign-in or upgrade prompt instead of the text. The sample seed has no locked lesson; to see one locally run
  `update lessons set is_free = false where slug = 'how-databases-store-data'`. Example of that response:

```json
{
  "course": "sample-system-design",
  "module": { "position": 2, "slug": "storage", "title": "Storage" },
  "lesson": {
    "slug": "how-databases-store-data",
    "title": "How databases store data",
    "summary": "Pages, indexes and logs.",
    "isFree": false,
    "locked": true,
    "readingMinutes": 1,
    "headings": [],
    "body": null,
    "blocks": [],
    "publishedAt": "2026-12-01T00:00:00.000Z",
    "updatedAt": "2026-12-03T09:20:42.098Z"
  },
  "previous": { "slug": "latency-and-throughput", "title": "Latency and throughput" },
  "next": null
}
```

- **404** `not_found` ("Lesson not found") for an unknown course or lesson, **a draft, or a lesson scheduled for the
  future**; **400** for a bad slug.

### `GET /v1/lessons/latest`

The newest published lessons across all courses, newest `publishedAt` first. For a "New lessons" list and an RSS feed.

- **Query:** `limit`, an integer from 1 to 50, default 10. Anything else is a 400.
- **Body:** none.
- **200** (`GET /v1/lessons/latest?limit=2`)

```json
{
  "lessons": [
    {
      "course": { "slug": "sample-system-design", "title": "Sample: System Design" },
      "lesson": {
        "slug": "how-databases-store-data",
        "title": "How databases store data",
        "summary": "Pages, indexes and logs.",
        "readingMinutes": 1,
        "publishedAt": "2026-12-01T00:00:00.000Z"
      }
    },
    {
      "course": { "slug": "sample-system-design", "title": "Sample: System Design" },
      "lesson": {
        "slug": "latency-and-throughput",
        "title": "Latency and throughput",
        "summary": "How long one request takes, and how many fit in a second.",
        "readingMinutes": 1,
        "publishedAt": "2026-12-01T00:00:00.000Z"
      }
    }
  ]
}
```

- Drafts and scheduled lessons never appear. Lessons with the same `publishedAt` come in a stable order.
- Link to a lesson with `course.slug` and `lesson.slug`: `/courses/<course.slug>/lessons/<lesson.slug>`.
- **400** `bad_request` for a bad `limit`:

```json
{
  "error": {
    "code": "bad_request",
    "message": "Invalid request",
    "details": [
      {
        "origin": "number",
        "code": "too_big",
        "maximum": 50,
        "inclusive": true,
        "path": ["limit"],
        "message": "Too big: expected number to be <=50"
      }
    ]
  }
}
```

### `GET /v1/search`

Full-text search over published lessons: up to 20, best match first.

- **Query:** `q`, 2 to 100 characters (trimmed). Web-style syntax works: `"quoted phrase"`, `-excluded`, `a or b`.
- **Body:** none. **Cache:** `public, max-age=60` (shorter: queries are many).
- **200** (`GET /v1/search?q=latency`)

```json
{
  "q": "latency",
  "results": [
    {
      "courseSlug": "sample-system-design",
      "lessonSlug": "latency-and-throughput",
      "title": "Latency and throughput",
      "snippet": "<mark>Latency</mark> and throughput\n\n<mark>Latency</mark> is how long one request takes. Throughput is how many requests finish each second.\n\n## They are different\n\nA system can have low <mark>latency</mark> and low throughput"
    }
  ]
}
```

- `results` is `[]` when nothing matches (still 200).
- **`snippet` is HTML-escaped text with `<mark>` around the matches**, so it is safe to render as HTML
  (`innerHTML`, `dangerouslySetInnerHTML`, `v-html`). The only tags it can contain are `<mark>` and `</mark>`.
  The snippet comes from the lesson body, except for a locked lesson, where it comes from the summary.
- **400** `bad_request` when `q` is missing, shorter than 2 or longer than 100 characters.

### `GET /v1/sitemap`

Every published course and lesson with last-changed times, for the website's `sitemap.xml`.

- **Params / body:** none. **Cache:** `public, max-age=300, s-maxage=3600`.
- **200**

```json
{
  "courses": [
    {
      "slug": "sample-system-design",
      "updatedAt": "2026-12-03T09:20:42.098Z",
      "lessons": [
        { "slug": "what-system-design-is", "updatedAt": "2026-12-03T09:20:42.098Z" },
        { "slug": "latency-and-throughput", "updatedAt": "2026-12-03T09:20:42.098Z" },
        { "slug": "how-databases-store-data", "updatedAt": "2026-12-03T09:20:42.098Z" }
      ]
    }
  ]
}
```

Only courses with at least one published lesson are listed; lessons are in reading order. A course's `updatedAt` is the
latest change to it or to any of its lessons.

---

## Feedback (public, not cached)

### `POST /v1/feedback`

A reader reports a mistake, says a passage is unclear, or says a lesson was helpful. No sign-in and no cookie; it
stores no user id.

- **Body** (JSON; unknown fields are rejected):

| Field        | Type                                  | Required | Notes                                                             |
| ------------ | ------------------------------------- | -------- | ----------------------------------------------------------------- |
| `courseSlug` | string (slug)                         | yes      |                                                                   |
| `lessonSlug` | string (slug)                         | yes      | Must be a published lesson, else 404                              |
| `kind`       | `"mistake"`, `"unclear"`, `"helpful"` | yes      |                                                                   |
| `message`    | string, max 1000                      | no       | Trimmed                                                           |
| `headingId`  | string, max 100                       | no       | The section the report is about                                   |
| `website`    | string                                | no       | **Honeypot.** Add a hidden input the user never fills in; bots do |

```js
await fetch(`${API}/v1/feedback`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    courseSlug: 'sample-system-design',
    lessonSlug: 'latency-and-throughput',
    kind: 'helpful',
  }),
});
```

- **CORS:** public `*`. Send **no** `credentials` and no cookie; no `Origin` check applies (there is no session to forge).
  **Cache:** `no-store`.
- **202 Accepted**, empty body. (A request with the honeypot filled gets the same 202 and nothing is stored.)
- **400** `bad_request` for an invalid body (`details` lists the fields); **404** `not_found` for an unknown or
  unpublished lesson; **429** `too_many_requests` after 10 a minute from one IP; **503** `feedback_unavailable` when
  the server has no `FEEDBACK_SALT` set (always the case unless you set it, see the local setup section).

---

## Sign in with Google (credentialed)

Readers sign in with Google. There are no passwords. **These are browser navigations, not `fetch` calls**: send the
whole page to the API and the API sends it back.

### `GET /v1/auth/google/start`

Starts a sign-in: redirects the browser to Google.

- **Query:** `returnTo` (optional), the URL to come back to afterwards. It must be on an origin in `CORS_ORIGINS`;
  anything else is ignored and the user returns to the first origin in `CORS_ORIGINS`.
- **Use:** `window.location.href = `${API}/v1/auth/google/start?returnTo=${encodeURIComponent(location.href)}``
- **Cookie:** sets a short-lived (10 minute) `tk_oauth` cookie that carries the state for the callback. You never touch it.
- **302** to `https://accounts.google.com/o/oauth2/v2/auth?client_id=…&redirect_uri=…&response_type=code&scope=openid+email+profile&state=…&code_challenge=…&code_challenge_method=S256`
- **503** `sign_in_unavailable` (`"Sign in is not set up"`) when the server has no Google settings. See the local setup section.
- **Cache:** `no-store`.

### `GET /v1/auth/google/callback`

Where Google sends the browser back. The frontend never calls it. It checks the sign-in attempt, creates or finds the
user, sets the session cookie and redirects to `returnTo`.

- **Success:** `302` to `returnTo` (or the first `CORS_ORIGINS` origin), with `Set-Cookie: tk_session=…`.
  Then call `GET /v1/me` to learn who signed in.
- **Failure:** `302` to the same place with `?auth_error=<reason>` added, and **no** session cookie. Read the query
  string on page load, show a message, and remove the parameter from the URL. Example Location:
  `http://localhost:5173/?auth_error=expired`

| `auth_error` | Meaning                                                                                                        | Suggested message                         |
| ------------ | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `expired`    | The sign-in attempt is unknown, expired (over 10 minutes) or already used. Also: the page was opened directly. | "That sign-in took too long. Try again."  |
| `denied`     | The user pressed cancel at Google.                                                                             | "Sign-in was cancelled."                  |
| `failed`     | Google or our database failed.                                                                                 | "Sign-in did not work. Please try again." |

When the attempt itself is unknown (`expired`), the redirect goes to the first `CORS_ORIGINS` origin, not to `returnTo`.

- **503** `sign_in_unavailable` as above (this one is JSON, since there is no attempt to redirect).

### `POST /v1/auth/logout`

Signs this browser out: deletes the session and clears the cookie.

- **Body:** none. **Cookie:** `tk_session` (send `credentials: 'include'`). **Origin:** required (see above).
- **204**, empty body, `Set-Cookie: tk_session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax`.
  It also answers 204 when nobody was signed in.
- **403** `forbidden` for a missing or foreign `Origin`.

```js
await fetch(`${API}/v1/auth/logout`, { method: 'POST', credentials: 'include' });
```

---

## The signed-in reader (credentialed)

Every `/v1/me` endpoint needs the `tk_session` cookie (`credentials: 'include'`), answers **401** `unauthorized`
without one, and is never cached. State-changing ones (`PUT`, `DELETE`) also need an allowed `Origin`.
CORS: `Access-Control-Allow-Origin: <your origin>`, `Access-Control-Allow-Credentials: true`.

### `GET /v1/me`

Who is signed in. Call it on page load to decide what to show.

- **Params / body:** none.
- **200**

```json
{
  "user": {
    "id": "f5933da6-d184-41ce-9ff6-ca63a6388c4d",
    "email": "ada@example.com",
    "name": "Ada Lovelace",
    "avatarUrl": "https://lh3.googleusercontent.com/a/example"
  }
}
```

`email`, `name` and `avatarUrl` can be `null`.

- **401** when signed out:

```json
{ "error": { "code": "unauthorized", "message": "Sign in required" } }
```

```js
const res = await fetch(`${API}/v1/me`, { credentials: 'include' });
const user = res.ok ? (await res.json()).user : null;
```

### `GET /v1/me/progress`

The reader's progress in one course. Only lessons they have touched are listed.

- **Query:** `course` (slug), required. **Body:** none.
- **200** (`GET /v1/me/progress?course=sample-system-design`)

```json
{
  "course": "sample-system-design",
  "lessons": [{ "lesson": "latency-and-throughput", "status": "completed", "updatedAt": "2026-12-03T01:52:14.784Z" }]
}
```

`status` is `started` or `completed`. A lesson absent from the list has not been started.

- **400** `bad_request` for a missing or bad `course`; **401** when signed out.

### `PUT /v1/me/progress/:course/:lesson`

Sets the reader's status for one published lesson to exactly what you send (so a completed lesson can be set back to
`started`). The website decides when to send `started` (e.g. when the lesson is opened) and `completed`.

- **Params:** `course`, `lesson` (slugs).
- **Body:** `{ "status": "started" }` or `{ "status": "completed" }`.
- **200**

```json
{ "lesson": "latency-and-throughput", "status": "completed", "updatedAt": "2026-12-03T01:52:14.784Z" }
```

- **404** `not_found` ("Lesson not found") for an unknown, draft or scheduled lesson; **400** for a bad slug or
  status; **401** when signed out; **403** for a missing or foreign `Origin`.

```js
await fetch(`${API}/v1/me/progress/${course}/${lesson}`, {
  method: 'PUT',
  credentials: 'include',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ status: 'completed' }),
});
```

### `DELETE /v1/me`

Deletes the reader's account and everything tied to it: the user, their Google link, all their sessions (on every
device) and all their lesson progress. It happens in one transaction, so it is all or nothing. Anonymous feedback is
not tied to a user and stays.

- **Params / body:** none. **Cookie:** `tk_session`. **Origin:** required.
- **204**, empty body, `Cache-Control: no-store`, and the cookie is cleared:

```
HTTP/1.1 204 No Content
Cache-Control: no-store
Access-Control-Allow-Origin: http://localhost:5173
Access-Control-Allow-Credentials: true
Set-Cookie: tk_session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax
```

- **401** `unauthorized` when signed out, including a second call after success (the session no longer exists);
  **403** `forbidden` for a missing or foreign `Origin`.
- It cannot be undone. Ask the reader to confirm first; afterwards treat them as signed out (clear any cached user)
  and go to the home page. Signing in with Google again creates a brand-new, empty account.

```js
const res = await fetch(`${API}/v1/me`, { method: 'DELETE', credentials: 'include' });
if (res.status === 204) location.assign('/');
```

---

## Run the API locally for the website

You need Node 22+ and a local PostgreSQL. Use a local database only: never put the production connection string in `.env`.

```sh
npm ci
createdb tech_katta            # or any empty local database
cp .env.example .env           # then edit .env, see below
npm run db:migrate             # creates the tables
npm run db:seed                # adds the sample course (refuses to run in production)
npm run dev                    # http://localhost:5100
```

Check it: `curl localhost:5100/ready` should print `{"status":"ready","checks":{"database":true}}`, and
`curl localhost:5100/v1/courses` should list `sample-system-design`.

In `.env`:

| Setting                                                                            | Value for local work                                       | Why                                                                                                                                              |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL`                                                                     | `postgresql://postgres:postgres@localhost:5432/tech_katta` | Your local database                                                                                                                              |
| `NODE_ENV`                                                                         | `development`                                              | Allows the seed                                                                                                                                  |
| `CORS_ORIGINS`                                                                     | `http://localhost:5173`                                    | The website's dev server. Needed for `/v1/me…` and `/v1/auth…`, for the `Origin` check, and for `returnTo`. Several origins are comma-separated. |
| `FEEDBACK_SALT`                                                                    | any string of 16+ characters                               | Without it `POST /v1/feedback` answers 503                                                                                                       |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `AUTH_COOKIE_SECRET`, `API_PUBLIC_URL` | see below                                                  | Sign-in                                                                                                                                          |

Public endpoints (everything under Library, plus feedback) work from any origin without any of this.

### Sign-in locally

- **Without the Google settings** (the default), `GET /v1/auth/google/start` and `/callback` answer **503**
  `sign_in_unavailable`, and `/v1/me` answers 401. The app still starts, and the rest of the API works. Build the
  signed-out website against this; show the sign-in button, and handle the 503.
- **With them**, set all four: `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` from a Google OAuth client you own,
  `AUTH_COOKIE_SECRET` (32+ random characters, e.g. `openssl rand -base64 48`) and
  `API_PUBLIC_URL=http://localhost:5100`. Register `http://localhost:5100/v1/auth/google/callback` as an authorised
  redirect URI in Google's console. Ask the owner for a development client; do not commit the values.
- **The cookie is `Secure`.** Browsers only keep a `Secure` cookie from `http://localhost` in **Chrome and Firefox**;
  **Safari does not**, so sign-in will appear to succeed and `/v1/me` will still say 401. Use Chrome or Firefox for
  local sign-in. (`curl` ignores this.)
- **Same site:** website on `localhost:5173` and API on `localhost:5100` is the same site, so the cookie is sent with
  `credentials: 'include'`. Do not open the website as `127.0.0.1` while the API is on `localhost`.
- **Testing signed-in screens without Google:** insert a user and a session straight into your local database. The
  cookie value is a random 43-character token; the database stores only its SHA-256 hex.

```sh
TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
HASH=$(printf %s "$TOKEN" | sha256sum | cut -d' ' -f1)
psql tech_katta -c "insert into users(email,name) values ('me@example.com','Me')" \
  -c "insert into sessions(id,user_id,expires_at) select '$HASH', id, now()+interval '30 days' from users where email='me@example.com'"
curl localhost:5100/v1/me -H 'Origin: http://localhost:5173' -H "Cookie: tk_session=$TOKEN"
```
