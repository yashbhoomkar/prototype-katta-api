# prototype-katta-api

A minimal Express backend (Net Ninja "MERN Stack Tutorial" layout) that serves one API: `GET /hello-world`.

## Layout

| Folder | Purpose |
| --- | --- |
| `backend/` | The Express app (`server.js` wires everything together) |
| `backend/routes/` | Which URL maps to which controller |
| `backend/controllers/` | What to do when a route is hit |
| `backend/middleware/` | Code that runs before the routes (e.g. logger) |
| `backend/models/` | Mongoose schemas will go here later (no database yet) |

## Run

```
cd backend
npm install
cp .env.example .env
npm run dev   # or: npm start
```

## Endpoint

`GET /hello-world` returns `200` with `{"message":"Hello, World!"}`. Anything else returns `404` with `{"error":"Not found"}`.
