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

`npm test` runs the same domain contracts (`test/domain-schema.test.mjs`, `test/budget-ledger.test.mjs`) against SQLite locally and against PostgreSQL when `DATABASE_URL` is a PostgreSQL URL (CI). A `DATABASE_URL` starting with `sqlite:` selects SQLite and skips the PostgreSQL suites.

## Budget and ledger (P1-07)

Routes (all return the shared error envelope `{ error: { code, message, requestId, details? } }`):

- `POST /v1/projects/{projectId}/quotes` — create an `open` quote with itemized integer amounts (`amount = quantity * unitAmount`); quotes never reserve budget.
- `GET /v1/quotes/{quoteId}` — quote with items.
- `POST /v1/projects/{projectId}/budget/confirm` (header `Idempotency-Key`, body `{ quoteId }`) — confirms the quote once and reserves `reserveCeiling`; the same key + quote replays the same reservation, another key or another quote conflicts, insufficient budget is `422 BUDGET_EXCEEDED`.
- `POST /v1/projects/{projectId}/reservations/{reservationId}/settle` (`{ actualAmount }`) — retires the hold and books the actual charge (overage above the hold is recorded truthfully); replaying with the same amount is idempotent.
- `POST /v1/projects/{projectId}/reservations/{reservationId}/release` — frees the remaining hold.
- `GET /v1/projects/{projectId}/budget` — limit, committed, held, spent, disputed, available (derived from the ledger).
- `GET /v1/projects/{projectId}/ledger?limit=&after=` and `POST /v1/projects/{projectId}/ledger` — oldest-first ledger pages; manual `refund` (negative), `dispute` (positive) and `adjust` (non-zero) entries.

Concurrent confirmations never overdraw: PostgreSQL locks the project row with `SELECT ... FOR UPDATE`, SQLite serializes transactions on its single connection. `test/budget-ledger.test.mjs` runs the same contract on SQLite locally and PostgreSQL in CI; `test/budget-api.test.mjs` covers the HTTP routes.

## Durable jobs, leases and outbox (P1-08)

`0003_p1_jobs` adds `job` and `job_attempt` on both drivers and extends the P1-01 `outbox` table with delivery state (`attempts`, `available_at`, `claimed_by`, `claimed_until`, `last_error`, unique `dedupe_key`).

- `job` — one row per unit of external work: `kind`, per-project idempotent `idempotency_key`, canonical-JSON `input_digest`, `payload`, state, `attempt_no`, `remote_id`, `result_ref` / `result_checksum` (private storage reference, never a signed URL), lease columns (`lease_owner`, `lease_token`, `lease_expires_at`), `next_run_at`, terminal `completed_at`, error fields. `(kind, remote_id)` is unique so one vendor handle can never be attached to two jobs; CHECK constraints enforce the remote-required states and the terminal/leased shapes.
- `job_attempt` — one row per submission attempt: frozen `input_digest`, state (`started`, `accepted`, `rejected`, `failed`, `unknown`), remote id and error. Polling and collection never create attempts.
- `outbox` — the transactional outbox written in the same transaction as the job row; delivery is at-least-once and only a wakeup (the job table is the source of truth). Claimed rows get a lease and are retried with backoff until `maxAttempts`, after which they stay pending and visible with `last_error`.

State machine and recovery:

- `queued → submitting → accepted → collecting → succeeded`, with `failed`, `rejected`, `cancelled`, `expired` as terminal states. Every worker transition is fenced: `UPDATE ... WHERE id = ? AND lease_token = ? AND lease_expires_at > ? AND state IN (...)`, so a stalled worker or a late duplicate delivery cannot overwrite newer state.
- A vendor rejection is terminal (`rejected`); a known pre-acceptance failure (`429`, 5xx other than gateway timeout) returns to `queued` with backoff for a new attempt.
- A timeout, connection failure, or worker death while `submitting` cannot prove the vendor did not accept. The job parks in `acceptance_unknown` and is **never resubmitted automatically**; `POST /v1/projects/{projectId}/jobs/{jobId}/reconcile` resolves it with `adopted` (attach the remote handle and continue polling), `not_accepted` (requeue an explicit new attempt), or `failed` (close it).
- A worker killed while `accepted` or `collecting` is safe: the remote handle is already persisted, the lease simply expires and another worker resumes polling/collection without a new attempt and without re-billing.
- `JobWorker` (`src/domain/worker.ts`) drives the adapter contract (`submit`, `poll`, `collect`) and drains outbox wakeups. `src/mock-vendor/adapter.ts` implements that contract over the mock vendor HTTP protocol.
- Cleanup: `cleanupJobs` prunes terminal jobs past the retention window with their attempts and dispatched outbox rows; active jobs and undispatched outbox rows are never removed.

Routes (shared error envelope):

- `POST /v1/projects/{projectId}/jobs` — `{ idempotencyKey, kind, payload?, inputDigest?, reservationId? }`; returns `201` or `200` on replay with `{ job, replayed, outboxId }`; reused key with different input is `409`; unknown project/reservation is `404`.
- `GET /v1/jobs/{jobId}` — job with its `attempts`; `GET /v1/projects/{projectId}/jobs?state=&limit=&after=` — newest-first pages.
- `POST /v1/projects/{projectId}/jobs/{jobId}/cancel` — only `queued` jobs; idempotent on already cancelled; dispatched, terminal or `acceptance_unknown` jobs are `409`.
- `POST /v1/projects/{projectId}/jobs/{jobId}/reconcile` — resolves `acceptance_unknown` (see above).
- `POST /v1/admin/jobs/recover` — sweeps expired leases; `POST /v1/admin/jobs/cleanup` — retention cleanup; `GET /v1/admin/outbox` and `GET /v1/admin/outbox/{id}` — outbox delivery state.

## Endpoints

`GET /health/live`, `GET /health/ready` (`checks.database`: `ok` | `unavailable`; 503 when unavailable), `GET /openapi.json`.

## Mock vendor (P0-03)

`src/mock-vendor/` implements submit -> request_id -> poll -> signed media URL with scripted behaviors:
accept, rate_limited, reject, timeout, lost_acceptance, generation_failed, cancellable jobs, expired result URLs,
stale running read after done, duplicate callbacks (HMAC-signed, loopback-only, no redirects) and billed-seconds
discrepancy. Control endpoints: `POST /v1/admin/behavior`, `POST /v1/admin/jobs`, `GET /v1/admin/jobs`,
`GET /v1/admin/usage/:id`, `POST /v1/admin/callbacks`, `POST /v1/admin/reset`. Run standalone with
`npm run mock-vendor` (default `http://127.0.0.1:8799`).

The mock vendor is a simulator only (no real provider calls). Authentication and authorization (P1-02) are not implemented yet; budget and ledger persistence (P1-07) and durable jobs/worker recovery/outbox (P1-08) are implemented on both drivers.
