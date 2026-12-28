# Acme AI Studio server

P1-01 API skeleton (Fastify 5 + TypeScript + OpenAPI 3.1) and P0-03 deterministic mock vendor.

## Database: SQLite locally, PostgreSQL online

- No `DATABASE_URL` (or `DATABASE_URL=sqlite:...` / `SQLITE_PATH=...`): local SQLite file via Node's built-in `node:sqlite` (no native install, Node >= 22.19). Default path: `.studio/acme.sqlite`, created and migrated automatically on start.
- `DATABASE_URL=postgres://...`: PostgreSQL driver with the original migrations in `migrations/`. SQLite uses `migrations/sqlite/`.

```powershell
cd server
npm ci
npm run build
npm start            # local: SQLite at .studio/acme.sqlite, http://127.0.0.1:8787
npm run migrate      # apply pending migrations for whichever database is configured
npm test             # node:sqlite tests always run; PostgreSQL tests run when DATABASE_URL is set
```

Environment: `HOST`, `PORT` (8787), `LOG_LEVEL`, `SQLITE_PATH`, `DATABASE_URL`.

## P1 business tables

`0002_p1_domain` adds the same six tables on both drivers (`migrations/` for PostgreSQL, `migrations/sqlite/` for SQLite):

- `project` — template (`comic_drama` / `live_drama` / `brand_film`), aspect, status, integer `budget_limit`.
- `shot` — `shot_no` unique per project, duration in frames, review status.
- `quote` + `quote_item` — frozen digest and rate version, `total_amount` and `reserve_ceiling`, `reserved_amount <= reserve_ceiling`; item `amount = quantity * unit_amount`.
- `budget_reservation` — one per quote, per-project idempotency key, `settled_amount` may exceed `amount` (overage is recorded truthfully).
- `ledger_entry` — append-only signed changes to committed budget: `reserve +R`, `release -X`, `settle +actual`, `refund -X`, `dispute +X`, `adjust ±X`. UPDATE/DELETE are rejected by triggers on both drivers; SQLite tables are `STRICT` so money stays integer.

`npm test` runs the same domain contract (`test/domain-schema.test.mjs`) against SQLite locally and against PostgreSQL when `DATABASE_URL` is set (CI).

## Endpoints

`GET /health/live`, `GET /health/ready` (`checks.database`: `ok` | `unavailable`; 503 when unavailable), `GET /openapi.json`.

## Mock vendor (P0-03)

`src/mock-vendor/` implements submit -> request_id -> poll -> signed media URL with scripted behaviors:
accept, rate_limited, reject, timeout, lost_acceptance, generation_failed, cancellable jobs, expired result URLs,
stale running read after done, duplicate callbacks (HMAC-signed, loopback-only, no redirects) and billed-seconds
discrepancy. Control endpoints: `POST /v1/admin/behavior`, `POST /v1/admin/jobs`, `GET /v1/admin/jobs`,
`GET /v1/admin/usage/:id`, `POST /v1/admin/callbacks`, `POST /v1/admin/reset`. Run standalone with
`npm run mock-vendor` (default `http://127.0.0.1:8799`).

This is a simulator and skeleton only: no real provider calls, persistent worker recovery or production accounting.
