# prototype-katta-api

An Express backend (Net Ninja "MERN Stack Tutorial" layout) that serves system design articles and handles Google sign-in.

The site is free for now: there is no free/paid logic. Articles are JSON files in git, loaded into memory at startup (no article database). MongoDB only stores users.

## Layout

| Folder | Purpose |
| --- | --- |
| `backend/` | The Express app (`app.js` builds it, `server.js` starts it) |
| `backend/routes/` | Which URL maps to which controller |
| `backend/controllers/` | What to do when a route is hit |
| `backend/middleware/` | Code that runs before the routes (logger, `requireAuth`) |
| `backend/models/` | `Article.js` and `Problem.js` (plain validators), `blocks.js` (shared block registry), `rules.js` (shared slug/date checks), `User.js` (Mongoose) |
| `backend/services/` | `contentStore.js` is the generic file loader; `articleStore.js` and `problemStore.js` use it; `crossRefs.js` checks links between the two |
| `backend/test/` | `node:test` tests (in-memory MongoDB, no real database) |
| `content/articles/<type>/<slug>.json` | The articles |
| `content/problems/<slug>.json` | The problems |
| `content/site.json` | Site name, tagline, nav and example disclaimer (validated at startup) |

## Run

```
cd backend
npm install
cp .env.example .env   # then fill in the placeholders
npm run dev            # or: npm start
npm test
```

The server refuses to start if `GOOGLE_CLIENT_ID`, `SESSION_SECRET` or `MONGODB_URI` is missing, or if any article is invalid (every error is listed).

## Environment variables

| Name | Purpose |
| --- | --- |
| `PORT` | Port to listen on (default 4000) |
| `MONGODB_URI` | MongoDB connection string (required) |
| `ACCOUNTS_DB` | Database that holds users and sessions (optional, default `techkatta_v2`; the live prototype's users stay in techkatta_proto; they are copied over in a later migration) |
| `GOOGLE_CLIENT_ID` | Google OAuth client ID, used as the ID token audience (required) |
| `SESSION_SECRET` | Secret that signs the session cookie (required) |
| `FRONTEND_ORIGIN` | Frontend origin allowed by CORS, with credentials |
| `SIGNIN_REQUIRED` | `1` requires sign-in for `/articles` (default off) |
| `CONTENT_DIR` | Article directory (default `content/articles` at the repo root) |
| `PROBLEMS_DIR` | Problem directory (default `content/problems` at the repo root) |
| `SITE_FILE` | Site config file (default `content/site.json` at the repo root) |
| `RELEASE_NAME` | Release folder name echoed by `/health` (set by the deploy) |
| `NODE_ENV` | `production` makes the session cookie `Secure` |

## Routes

| Route | Result |
| --- | --- |
| `GET /site` | `200` the site config `{name,tagline,nav,example,updated}` plus `counts` `{articles:{total,byType},problems:{total,byDifficulty}}` computed at startup. Always public; `ETag`/`304`. |
| `GET /articles` | `200` `{"articles":[{slug,type,series,title,dek,updated,readingMinutes}]}` sorted by `series`. Optional `?type=concept\|component\|design\|real-system`; an unknown type is `400`. |
| `GET /articles/:slug` | `200` `{"article":{...full article, readingMinutes}}`, or `404` `{"error":"Article not found"}` |
| `GET /problems` | `200` `{"problems":[{slug,title,difficulty,topics,updated}]}` (header fields only), easy first. Optional `?difficulty=easy\|medium\|hard` (unknown is `400`) and `?topic=<slug>` (free-form; no match is an empty list). Public, no sign-in. |
| `GET /problems/:slug` | `200` `{"problem":{...full problem}}`, or `404` `{"error":"Problem not found"}` |
| `POST /auth/google` | Body `{credential}`. `200` `{user:{id,email,name,picture}}` and sets the `tk_session` cookie. `400` bad or missing credential, `401` failed verification or unverified email. |
| `GET /auth/config` | `200` `{enabled:true,provider:'google',clientId,signinRequired}`. Public (a Google client ID is public by design), `Cache-Control: public, max-age=300`. |
| `GET /auth/me` | `200` `{user}`, or `401` `{"error":"Signed out"}` |
| `POST /auth/signout` | `204`, clears the cookie |
| `DELETE /me` | Signed in only. Body `{"confirm":"delete my account"}` (otherwise `400`). Deletes the account and all its data (`services/accountDeletion.js`), clears the cookie, `204`. `401` without a session. |

Article and problem responses carry an `ETag` and `Cache-Control: public, max-age=300, stale-while-revalidate=86400`, and answer `If-None-Match` with `304`. When `SIGNIN_REQUIRED=1` they use `private` instead of `public`. Anything else returns `404` `{"error":"Not found"}`.

## Adding an article

1. Create `content/articles/<type>/<slug>.json`. The folder must equal `type` (`concept`, `component`, `design`, `real-system`) and the file name must equal `slug` (`^[a-z0-9][a-z0-9-]{0,63}$`).
2. Use this shape (see `content/articles/concept/caching.json`):

```
{ "slug","type","series" ("04.01"),"title","dek","updated" (YYYY-MM-DD),"scenario",
  "sections":[{"heading","blocks":[...]}], "onTheCloud":[{"need","aws","gcp","azure","note"}],
  "takeaways":[3..5 strings], "related":{"before":[slugs],"next":[slugs]}, "sources":[{"title","url"}] }
```

   Block `t` is one of: `p`, `h3`, `list`, `code`, `figure`, `table`, `numbers`, `pitfall`, `options`, `lab`, each with its own fields (the text field is `x` in `p`, `h3`, `code` and `pitfall`; the shapes are in `backend/models/blocks.js`). `sources[].url` must be `https://`; figure `src` must be `/...` or `https://`. Every `related` slug must be an existing article.
3. Restart the server. A bad article stops startup with every problem listed, so broken content is never served. `readingMinutes` (words / 230, rounded up, minimum 1), the JSON body and the ETag are computed once at load.

## Adding a problem

1. Create `content/problems/<slug>.json`; the file name must equal `slug`.
2. Use this shape (see `content/problems/restaurant-search.json`):

```
{ "format": 1, "slug", "title", "difficulty" (easy|medium|hard), "topics": [1+ lowercase slugs], "updated" (YYYY-MM-DD),
  "related": { "articles": [slugs] },
  "sections": [{ "id", "title", "blocks": [...] }] }
```

   `format` must be a known version. Format 1 requires the sections `brief`, `requirements` and `constraints`, first and in that order; more sections may follow, with unique lowercase ids and non-empty blocks. The required sections per version live in `FORMATS` in `backend/models/Problem.js`, so a new version is one entry. Block types come from the shared registry in `backend/models/blocks.js` (the same list articles use; a new type is one entry there).
3. Every `related.articles` slug must be an existing article, and every article `lab` block's `problem` must be an existing problem. Restart the server: any error stops startup with every problem listed.

## Google sign-in flow

1. The frontend shows the Google Identity Services button and receives an ID token (`credential`) in the browser.
2. It shows "By signing in you accept the Terms and Privacy Policy" and sends `POST /auth/google` with `{ "credential": "<token>", "termsAccepted": "<termsVersion from GET /auth/config>" }` (a wrong or missing version is `400 terms_required`) and `credentials: 'include'`.
3. The API verifies the token with `google-auth-library` (audience `GOOGLE_CLIENT_ID`), requires `email_verified`, upserts the user by Google ID, sets `lastLoginAt` and records `terms` (version and time, kept unchanged on a repeat sign-in of the same version).
4. It sets an httpOnly `tk_session` cookie (a random token; the database stores only its HMAC in `sessions`, 30 days sliding, capped at 90 days from sign-in, SameSite=Lax, path `/`, `Secure` in production) and returns the user.
5. The frontend calls `GET /auth/me` to restore the session `POST /auth/signout` to sign out this browser and `POST /auth/signout-all` to sign out everywhere. All calls must use `credentials: 'include'`, and `FRONTEND_ORIGIN` must match the frontend origin.

## Code comments

Every code block (function, middleware group, non-trivial guard, chosen constant, schema, test) carries a short comment explaining why it exists: the decision, risk or requirement, not a restatement of the code. This helps code reviewers.
