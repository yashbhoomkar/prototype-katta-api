# API design: articles, the problem workspace, and progress that brings people back

Status: **approved by the owner on 2026-12-15** (answers in section 7). Step 1 of section 5 is being built; the rest
is not built yet beyond the routes marked "exists".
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
- **Not now:** list filters, hints, solutions, submissions, a server-side judge.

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
   404 unknown slug, 409 conflict, 413 request body too large (a field over its own limit, such as `answer` or `design`, is `400` with a message), 429 too many writes.
8. **Writes** (`PUT`, `POST`, `DELETE` under `/me`) need the session cookie and an `Origin` equal to
   `FRONTEND_ORIGIN`, and are rate limited per user.

## 3. Routes

### 3.1 Public (no sign-in)

| Route | Returns | State |
|---|---|---|
| `GET /health` | `{ status, articles, release }` | exists |
| `GET /site` | Site config and counts | exists |
| `GET /articles` | `{ articles: [{ slug, type, series, title, dek, updated, readingMinutes }] }` | exists |
| `GET /articles/:slug` | `{ article }` | exists |
| `GET /problems` | `{ problems: [{ slug, number, title, difficulty, topics, updated }] }` | exists; add `number` |
| `GET /problems/:slug` | `{ problem, nav, links }` (3.1.1) | exists; `nav` and `links` new (#49) |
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
  - The problem list drawer is `GET /problems` plus `GET /me/progress` for the ticks; neither changes.
- **`/daily`:** the same pick for everyone on a UTC date, chosen by a fixed rotation over the problems and the
  articles, so it needs no database and caches until midnight UTC. The rotation is a pure function of the date, so a
  test can check it.

### 3.2 Sign-in (exists)

`GET /auth/config` · `POST /auth/google` · `GET /auth/me` · `POST /auth/signout` · `POST /auth/signout-all` ·
`DELETE /me`.

- The state-changing ones (`POST /auth/google`, `/auth/signout`, `/auth/signout-all`, `DELETE /me`) need an
  `Origin` equal to `FRONTEND_ORIGIN`, else `403 bad_origin`; with no `FRONTEND_ORIGIN` set they are refused. The
  session cookie is `SameSite=Lax`, which does not stop a request from a sibling subdomain.
- Responses that carry the user (`/auth/me`, `/auth/google`, the sign-outs) are `no-store`. `/auth/config` holds
  nothing personal and stays cacheable.
- Deleting an account records a pending deletion, then removes the user row (the point of no return), then sessions
  and data. If the user row survives a failure, nothing was deleted and the note is dropped. Once it is gone, a retry at
  startup and every hour sweeps that user's data for about a day, catching a late autosave too, so no personal data
  outlives the account.

### 3.3 The problem workspace (signed in)

LeetCode keeps the reader's editor contents on the server per problem (`syncedCode` / `updateSyncedCode`). Ours is
the same idea for a design instead of code.

| Route | Body / returns | Notes |
|---|---|---|
| `GET /me/problems/:slug/workspace` | `{ workspace: { answer, design, version, updatedAt } }`, or `{ workspace: null }` | One per user per problem |
| `PUT /me/problems/:slug/workspace` | Body `{ answer, design, version }`. Returns the saved workspace with `version + 1` | Autosave target |
| `DELETE /me/problems/:slug/workspace` | `204` | "Start over" |

- **`answer`** is the "Your answer" tab: one free Markdown string (owner, 2026-12-15), at most 50,000 characters,
  or `""`. The reader structures it as they like; the page may offer a starting outline as placeholder text, which is
  never saved unless they type into it.
- **`design`** is the canvas (owner, 2026-12-15: the workspace has both the canvas and the written answer), stored
  as an opaque JSON object the server does not read (at most 200 KB serialized), or `null` before anything is drawn.
  The server never judges it.
- **`version`** stops two tabs from overwriting each other. A `PUT` with an old version gets `409` and the current
  workspace, and the page asks which copy to keep. A first save sends `version: 0`.
- **Autosave** is debounced in the browser (about every 5 seconds while typing, and on leaving the page).
- The **first** save of a workspace (version 0) marks the problem `attempted` (3.4), never downgrading `solved`. Later
  saves leave the tick alone, so a reader who unticks a problem keeps it unticked. "Start over" (`DELETE`) ends the
  workspace, so the next save is a first save again and marks the problem `attempted`. Every save counts as activity for
  today (3.5, step 2).

### 3.4 Progress (signed in)

| Route | Body / returns | Notes |
|---|---|---|
| `GET /me/progress` | `{ articles: { <slug>: { status, at } }, problems: { <slug>: { status, at } } }` | One call gives every tick on every list |
| `GET /me/progress/problems/:slug` | `{ status, at }`, or `{ status: null }` if never ticked | The "Solved" tick by the problem's title (LeetCode's `userQuestionStatus`, #49); one indexed read. Unknown problem `404` |
| `PUT /me/progress/articles/:slug` | Body `{ status: "read" }` | Marks an article read |
| `PUT /me/progress/problems/:slug` | Body `{ status: "attempted" \| "solved" }` | "Mark as solved" |
| `DELETE /me/progress/:kind/:slug` | `204` | Undo a tick |

- **"Solved" is the reader's own word** (owner, 2026-12-15) until submissions exist: there is no judge on the server, nobody else sees
  it, and nothing is ranked by it. It never goes back to `attempted` by itself.
- The `PUT` routes answer `404` for unknown slugs, so a list can never fill with ticks for content that doesn't exist.
  `DELETE` is idempotent: it answers `204` for any slug, so a tick left on removed content can still be cleared.

### 3.5 Coming back: streak, stats, what next (signed in)

| Route | Returns |
|---|---|
| `GET /me/stats` | `{ streak: { current, longest, today }, problems: { solved: { easy, medium, hard }, attempted, total }, articles: { read, total }, daily: { done } }` |
| `GET /me/activity?days=365` | `{ days: [{ date, count }] }` for a calendar heatmap |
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
| `POST /me/sync` | Body `{ progress, workspaces: { <slug>: { answer, design, updatedAt } }, activity: [dates] }` from `localStorage`. Returns `/me/progress` and `/me/stats` after the merge |

- Merge rules: a tick is kept if either side has it (the higher status wins); a workspace keeps the newer
  `updatedAt`; activity dates are joined.
- One request and one batched write per collection, whatever the size (at most 1 MB).

## 4. Storage (MongoDB, database `techkatta_v2`)

The Dec 13 decision already names `progress`; these are the collections the routes need.

| Collection | One row per | Fields | Index |
|---|---|---|---|
| `users` (exists) | person | adds `timezone`, `streak { current, longest, lastDay }` | `googleSub` unique |
| `progress` | user, kind, slug | `userId, kind ("article" \| "problem"), slug, status, at` | unique `(userId, kind, slug)` |
| `workspaces` | user, problem | `userId, problem, answer, design, version, updatedAt` | unique `(userId, problem)` |
| `activity` | user, day | `userId, day ("YYYY-MM-DD" in their zone), count` | unique `(userId, day)` |

- The streak is kept on the user row and updated in the same request that records the activity, so
  `GET /me/stats` reads one user row and two small counts, not a year of days.
- **Account deletion** gets one line each for `progress`, `workspaces` and `activity` in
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
- **Submissions and a judge:** `POST /me/problems/:slug/submissions` and the history. A judged "solved" makes a
  leaderboard possible.
- **Filters and search** on the list, bookmarks and lists, notes per problem, milestones (first problem solved,
  7-day streak), reminder emails (only with consent), LLD problems.

## 7. The owner's answers (2026-12-15)

1. **The canvas:** both. The workspace holds the canvas (`design`) and the written answer (`answer`).
2. **The written answer:** one free Markdown box.
3. **"Solved":** marked by the reader until there is a judge.
4. **`/v1`:** every route, existing ones included, moves under `/v1`.
