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
| `backend/models/` | `Article.js` (plain validator) and `User.js` (Mongoose) |
| `backend/services/` | `articleStore.js` loads and indexes the article files |
| `backend/test/` | `node:test` tests (in-memory MongoDB, no real database) |
| `content/articles/<type>/<slug>.json` | The articles |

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
| `ACCOUNTS_DB` | Database that holds users (optional, default `techkatta_proto`) |
| `GOOGLE_CLIENT_ID` | Google OAuth client ID, used as the ID token audience (required) |
| `SESSION_SECRET` | Secret that signs the session cookie (required) |
| `FRONTEND_ORIGIN` | Frontend origin allowed by CORS, with credentials |
| `SIGNIN_REQUIRED` | `1` requires sign-in for `/articles` (default off) |
| `CONTENT_DIR` | Article directory (default `content/articles` at the repo root) |
| `NODE_ENV` | `production` makes the session cookie `Secure` |

## Routes

| Route | Result |
| --- | --- |
| `GET /hello-world` | `200` `{"message":"Hello, World!"}` |
| `GET /articles` | `200` `{"articles":[{slug,type,series,title,dek,updated,readingMinutes}]}` sorted by `series`. Optional `?type=concept\|component\|design\|real-system`; an unknown type is `400`. |
| `GET /articles/:slug` | `200` `{"article":{...full article, readingMinutes}}`, or `404` `{"error":"Article not found"}` |
| `GET /problems` | STUB: `200` `{"problems":[{slug,title,difficulty,summary}]}`. Optional `?difficulty=easy\|medium\|hard`; an unknown difficulty is `400`. |
| `GET /problems/:slug` | STUB: `200` `{"problem":{...}}`, or `404` `{"error":"Problem not found"}` |
| `POST /auth/google` | Body `{credential}`. `200` `{user:{id,email,name,picture}}` and sets the `tk_session` cookie. `400` bad or missing credential, `401` failed verification or unverified email. |
| `GET /auth/me` | `200` `{user}`, or `401` `{"error":"Signed out"}` |
| `POST /auth/signout` | `204`, clears the cookie |

Article responses carry an `ETag` and `Cache-Control: public, max-age=300, stale-while-revalidate=86400`, and answer `If-None-Match` with `304`. When `SIGNIN_REQUIRED=1` they use `private` instead of `public`. Anything else returns `404` `{"error":"Not found"}`.

## Adding an article

1. Create `content/articles/<type>/<slug>.json`. The folder must equal `type` (`concept`, `component`, `design`, `real-system`) and the file name must equal `slug` (`^[a-z0-9][a-z0-9-]{0,63}$`).
2. Use this shape (see `content/articles/concept/caching.json`):

```
{ "slug","type","series" ("04.01"),"title","dek","updated" (YYYY-MM-DD),"scenario",
  "sections":[{"heading","blocks":[...]}], "onTheCloud":[{"need","aws","gcp","azure","note"}],
  "takeaways":[3..5 strings], "related":{"before":[slugs],"next":[slugs]}, "sources":[{"title","url"}] }
```

   Block `t` is one of: `p`, `h3`, `list`, `code`, `figure`, `table`, `numbers`, `pitfall`, `options`, `lab`. Every `related` slug must be an existing article.
3. Restart the server. A bad article stops startup with every problem listed, so broken content is never served. `readingMinutes` (words / 230, rounded up, minimum 1), the JSON body and the ETag are computed once at load.

## Google sign-in flow

1. The frontend shows the Google Identity Services button and receives an ID token (`credential`) in the browser.
2. It sends `POST /auth/google` with `{ "credential": "<token>" }` and `credentials: 'include'`.
3. The API verifies the token with `google-auth-library` (audience `GOOGLE_CLIENT_ID`), requires `email_verified`, upserts the user by Google ID and sets `lastLoginAt`.
4. It sets an httpOnly `tk_session` cookie (JWT, 7 days, `{sub: userId}`, SameSite=Lax, path `/`, `Secure` in production) and returns the user.
5. The frontend calls `GET /auth/me` to restore the session and `POST /auth/signout` to sign out. All calls must use `credentials: 'include'`, and `FRONTEND_ORIGIN` must match the frontend origin.

## Code comments

Every code block (function, middleware group, non-trivial guard, chosen constant, schema, test) carries a short comment explaining why it exists: the decision, risk or requirement, not a restatement of the code. This helps code reviewers.
