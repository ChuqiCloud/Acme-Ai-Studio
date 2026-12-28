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

Environment: `HOST`, `PORT` (8787), `LOG_LEVEL`, `SQLITE_PATH`, `DATABASE_URL`, `MEDIA_STORAGE_DIR` (default `.studio/media`), `ACME_SECRET_KEY` (32-byte master key as 64 hex chars or base64; when unset the server generates and reuses `SECRET_KEY_FILE`, default `.studio/master.key`, ignored by git under `.studio/`).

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

## Identity, project roles and session revocation (P1-02)

`0004_p1_identity` adds `app_user`, `auth_session`, `project_member`, `project_event` and `project_file` on both drivers. Passwords are stored as scrypt hashes; session tokens are 256-bit random values stored only as their sha256 digest. Every `/v1` route requires an active session except `POST /v1/auth/bootstrap` and `POST /v1/auth/login` (plus the health and OpenAPI probes). The token is accepted as `Authorization: Bearer <token>` or as the HttpOnly `acme_session` cookie; cookie-authenticated writes additionally require the session's `x-csrf-token`.

- Instance roles: `admin` (users, sessions, job recovery/cleanup, outbox) and `member`. An administrator gets **no implicit project access**; only explicit membership grants it. The one exception is member management, which an administrator may also perform.
- Project roles: `owner` (everything, including members, budget settlement/releases/manual ledger entries, job reconcile), `editor` (content writes, quote creation/confirmation, job enqueue/cancel, file upload and download) and `reviewer` (read project metadata/events and download `proxy` files only — never originals, budgets or ledger).
- The first administrator is created once with `POST /v1/auth/bootstrap`; once any user exists it returns `409`. The last active administrator cannot be demoted or disabled (`409`), and a project always keeps at least one `owner` (`409`).
- Disabling a user revokes all of their sessions in the same transaction; revoking a session takes effect on the very next request because the session and user rows are reloaded from the database every time.
- Project isolation: project lists only include projects the caller belongs to; cross-project quote/job lookups return `403` for non-members; events are cursor-paginated per project; a file id from another project returns `404`; non-members get `403` on every project-scoped read, write, event and file route.

Routes: `POST /v1/auth/bootstrap`, `POST /v1/auth/login`, `POST /v1/auth/logout`, `GET /v1/auth/me`; `GET/POST /v1/admin/users`, `GET/PATCH /v1/admin/users/{userId}`, `GET /v1/admin/users/{userId}/sessions`, `POST /v1/admin/users/{userId}/revoke-sessions`, `POST /v1/admin/sessions/{sessionId}/revoke`; `GET/POST /v1/projects`, `GET/PUT/DELETE /v1/projects/{projectId}/members(/{userId})`, `GET /v1/projects/{projectId}/events?after=&limit=`, `GET/POST /v1/projects/{projectId}/files`, `GET /v1/projects/{projectId}/files/{fileId}/content`.

## Project content model (P1-03)

`0005_p1_content` adds `episode`, `scene`, `script_revision`, `script_paragraph`, `shot_revision`, `shot_source_span`, `shot_binding`, `asset`, `asset_revision`, `asset_revision_media` and `media_object` on both drivers, and extends `shot` with `episode_id`, `scene_id`, `lock_version` and `updated_by`.

- **Stable shots.** A shot's `id`, `project_id` and readable `shot_no` can never change (trigger `shot_identity_stable`); `shot_no` is unique per project and auto-assigned when omitted.
- **Optimistic concurrency.** `PATCH /v1/projects/{projectId}/shots/{shotId}` requires `expectedLockVersion`. A successful edit bumps `lockVersion` and appends an immutable `shot_revision` snapshot with the changed fields. A stale version returns `409 CONFLICT` with `details.code = VERSION_CONFLICT`, `currentLockVersion`, the fields changed since the caller's version (`changedFields`), their current values and who last edited. A no-op edit does not bump the version.
- **Immutable revisions and media.** `script_revision`, `script_paragraph`, `shot_revision`, `asset_revision`, `media_object` and `project_file` reject UPDATE and replacement INSERT via triggers on both drivers. Script revisions are append-only (rewrites keep the old revision and paragraphs). Media objects copy checksum and byte size from the stored private file; `kind` must match the file's `contentType`.
- **Reverse lookups.** `GET .../script-revisions/{revisionId}/paragraphs/{paragraphId}/usages` returns the shots citing that paragraph (with offsets); `GET .../asset-revisions/{revisionId}` returns `referencedByShots`.
- **Asset library.** Creating an asset creates revision 1; `POST .../assets/{assetId}/revisions` appends immutable revisions referencing media objects; `PATCH .../assets/{assetId}` renames only and never alters revisions; `DELETE .../assets/{assetId}` returns `409` with `details.code = ASSET_IN_USE` and the referencing shots while any shot binds one of its revisions.
- **Permissions.** Content reads need project `read`; all writes need `content_write` (owner/editor). Cross-project ids resolve to `404`; non-members get `403`; anonymous gets `401`.

Routes: `GET/POST /v1/projects/{projectId}/episodes`, `GET /v1/projects/{projectId}/episodes/{episodeId}`, `GET/POST /v1/projects/{projectId}/scenes`, `GET /v1/projects/{projectId}/scenes/{sceneId}`, `GET/POST /v1/projects/{projectId}/script-revisions`, `GET /v1/projects/{projectId}/script-revisions/{revisionId}`, `GET /v1/projects/{projectId}/script-revisions/{revisionId}/paragraphs/{paragraphId}/usages`, `GET/POST /v1/projects/{projectId}/media-objects`, `GET /v1/projects/{projectId}/media-objects/{mediaObjectId}`, `GET/POST /v1/projects/{projectId}/assets`, `GET/PATCH/DELETE /v1/projects/{projectId}/assets/{assetId}`, `GET/POST /v1/projects/{projectId}/assets/{assetId}/revisions`, `GET /v1/projects/{projectId}/asset-revisions/{revisionId}`, `GET/POST /v1/projects/{projectId}/shots`, `GET/PATCH /v1/projects/{projectId}/shots/{shotId}`, `GET /v1/projects/{projectId}/shots/{shotId}/revisions`.

`test/content-domain.test.mjs` runs the same P1-03 contract on SQLite locally and PostgreSQL in CI; `test/content-api.test.mjs` covers the HTTP routes, permissions, isolation and 409 conflict payloads.

## Private media library (P1-04)

`0006_p1_media` keeps large binaries out of the database: original bytes, upload parts and derivatives live in a private object store, while the database stores metadata, sizes and sha256 checksums only (`storage_key`, `byte_size`, `checksum`). The default driver is the local directory `MEDIA_STORAGE_DIR` (default `.studio/media`); the small `MediaStore` interface in `src/media/store.ts` (put/get/getStream/delete/assemble) is the seam for an S3-compatible driver later.

- **Immutable objects.** Every key is written once: a second `put` to the same key fails. Originals are stored under `projects/{projectId}/{originals|proxies}/{fileId}`, upload parts under `.../uploads/{uploadId}/parts/{partNo}`, derivatives under `.../derivatives/{mediaObjectId}/{derivativeId}`. New uploads always create new rows and new keys — an original is never overwritten.
- **project_file.** `content` becomes nullable and `storage_key` is added, with `(content IS NULL) <> (storage_key IS NULL)`. Legacy inline rows (≤ 4 MiB, `POST /files`) are preserved and still served; stored rows are served by streaming from the object store through the same download route (reviewer never gets originals).
- **Resumable chunked uploads.** `POST /v1/projects/{projectId}/uploads` declares `name`, an allowlisted `contentType`, `byteSize` (≤ 512 MiB; larger is `413 PAYLOAD_TOO_LARGE`), optional `chunkSize` (≤ 4 MiB, default `min(4 MiB, byteSize)`), `mediaKind` and optional whole-file sha256 `checksum`. The response carries the plan: `totalChunks`, `uploadedParts`, `missingParts`, `receivedBytes`.
- **Parts.** `PUT .../uploads/{uploadId}/parts/{partNo}` takes `{ contentBase64, checksum? }`, verifies the exact expected part size (last part may be shorter), hashes the bytes and rejects a bad `checksum` with `422 CHECKSUM_MISMATCH`. Re-sending identical bytes is an idempotent `200` replay; different bytes for an existing part number is `409`; parts past `totalChunks` or of the wrong size are `400`. `GET .../uploads/{uploadId}` returns the resume state at any time.
- **Completion.** `POST .../uploads/{uploadId}/complete` returns `409` with `details.code = UPLOAD_INCOMPLETE` and the missing parts while any part is absent. With all parts present it concatenates them in order outside the transaction, verifies the declared `byteSize` and whole-file `checksum` (mismatch is `422 CHECKSUM_MISMATCH` with `details.code = UPLOAD_CHECKSUM_MISMATCH`; the upload stays `in_progress` and stores nothing), then atomically writes the `project_file` (storage key) and `media_object`, marks the session `completed`, drops the part rows/objects and appends `file.created` and `media.created` events. Replaying completion returns the same ids with `replayed: true` (`200`).
- **Abort.** `POST .../uploads/{uploadId}/abort` drops parts and part objects; repeating it is idempotent. Completed uploads cannot be aborted (`409`); aborted uploads accept no parts.
- **Derivatives.** `POST /v1/projects/{projectId}/media-objects/{mediaObjectId}/derivatives` attaches one immutable `thumbnail` (image type, ≤ 8 MiB) or `playback_proxy` (video or audio type, ≤ 8 MiB) per media object with optional `width`/`height`; a second derivative of the same kind is `409`. `GET .../derivatives` lists them without storage keys; `GET .../derivatives/{derivativeId}/content` streams the bytes (thumbnail needs project `read`, playback proxy needs `file_download`; cross-project ids are `404`).
- **Immutability.** `upload_part` and `media_derivative` rows reject UPDATE (and replacement INSERT for derivatives) via triggers on both drivers; `upload_session` has CHECK constraints tying `completed` to `file_id`, `media_object_id` and `completed_at`. On SQLite, migrations run with foreign keys off and validate with `PRAGMA foreign_key_check` before commit so table rebuilds cannot cascade-delete child rows.

Routes: `GET/POST /v1/projects/{projectId}/uploads`, `GET /v1/projects/{projectId}/uploads/{uploadId}`, `PUT /v1/projects/{projectId}/uploads/{uploadId}/parts/{partNo}`, `POST /v1/projects/{projectId}/uploads/{uploadId}/complete`, `POST /v1/projects/{projectId}/uploads/{uploadId}/abort`, `GET/POST /v1/projects/{projectId}/media-objects/{mediaObjectId}/derivatives`, `GET /v1/projects/{projectId}/media-objects/{mediaObjectId}/derivatives/{derivativeId}/content`.

`test/media-domain.test.mjs` runs the same P1-04 contract on SQLite locally and PostgreSQL in CI; `test/media-api.test.mjs` covers the HTTP flow, permissions, 400/403/404/409/413/422 responses, replay and downloads.

## Channels, credentials, capabilities and rate cards (P1-05)

`0007_p1_channels` adds channel administration on both drivers: `provider_channel`, `channel_key`, `channel_key_audit`, `rate_version`, `rate_version_item`, `route_capability` and `route_capability_trial_project`. All routes live under `/v1/admin/...` and require the instance `admin` role (`403 FORBIDDEN` for members, `401` anonymous).

- **Channels.** A channel stores `protocol` (one of `openai_compatible`, `anthropic_compatible`, `xai_video`, `runway`, `luma`, `gemini`, `deepseek`, `internal_http`, `mock_vendor`), a fixed `baseUrl` (`https://`/`http://` for public endpoints; private or local addresses must use `internal://`), `region`, `zone` (`internal`/`external`), `concurrencyLimit`, `rateLimitPerMinute`, `availableAccounts`, optional `dataPolicy` object, the active `keyRef`, the adopted `rateTableVersion` and `status` (`active`/`disabled`). Names are unique.
- **Credentials.** `POST /v1/admin/channels` (optional `apiKey`) or `POST .../keys` stores the secret encrypted with AES-256-GCM (`src/secrets.ts`, random 96-bit IV, AAD bound to channel id + key id). The database row holds only `ciphertext` and `masked_hint` (first 3 + `...` + last 4). Every API response exposes only status, `maskedHint` and the reference id; plaintext is never returned and never logged. `src/domain/channels.ts` exposes `readActiveChannelCredential` for server-side execution paths only, and rejects rotated/disabled keys or mismatched references. A partial unique index allows at most one `active` key per channel.
- **Key lifecycle and audit.** `POST .../keys/rotate` retires the old key (`rotated`) and activates a new one; `POST .../keys/disable` disables the active key and clears the channel reference. Every create/rotate/disable appends a row to append-only `channel_key_audit` (actor, previous key id, note, timestamp), readable at `GET .../key-audit`. Key material columns are immutable by trigger.
- **Capabilities.** Keys are `(channel, modelId, modelVersion, operation, region)`. Each row stores `status` (`pending_verification`, `trial`, `enabled`, `paused`, `retired`), `documentationUrl`, `lastVerifiedAt`, `passedTests`, `limits` and `trialProjectIds`. `trial` and `enabled` require `lastVerifiedAt`; unknown trial projects are rejected. `resolveRouteCapability` lets `enabled` routes serve any project, `trial` routes only their listed projects, and denies pending/paused/retired routes or disabled channels. Key fields are immutable by trigger.
- **Versioned rate cards.** `POST .../rates` publishes an immutable rate version (`currency`, `note`, items with `operation`, `unit` in `token | image | second | request | minute`, optional `variant`, integer minor-unit `unitAmount`, optional `minimumCharge`, optional `spec`) and adopts it on the channel via `rate_table_version`. The new version records `supersedesId`; all earlier versions remain readable at `GET .../rates` and `GET .../rates/{version}`. Duplicate versions are `409`; rate rows reject UPDATE/DELETE by triggers.

Routes: `GET/POST /v1/admin/channels`, `GET/PATCH /v1/admin/channels/{channelId}`, `GET/POST /v1/admin/channels/{channelId}/keys`, `POST /v1/admin/channels/{channelId}/keys/rotate`, `POST /v1/admin/channels/{channelId}/keys/disable`, `GET /v1/admin/channels/{channelId}/key-audit`, `GET/POST /v1/admin/channels/{channelId}/rates`, `GET /v1/admin/channels/{channelId}/rates/{version}`, `GET /v1/admin/capabilities`, `POST /v1/admin/channels/{channelId}/capabilities`, `GET/PATCH /v1/admin/capabilities/{capabilityId}`, `POST /v1/admin/capabilities/{capabilityId}/status`.

`test/channels-domain.test.mjs` runs the same P1-05 contract on SQLite locally and PostgreSQL in CI (encryption round-trip, masking, rotation/disable audit, immutable rate history, capability states and trial gating); `test/channels-api.test.mjs` covers the HTTP routes, admin-only access, masked responses, log scrubbing and the secret box.

## Project egress policy and route classification (P1-06)

`0008_p1_egress` adds the project egress policy and explicit route classification on both drivers.

- **Project policy.** `project` carries `egress_policy` (`external_allowed` default, or `internal_only`) and `policy_version` (starts at 1, increments on every effective change). `project_policy_revision` is an append-only history: each change appends `(projectId, policyVersion, egressPolicy, actorUserId, note, createdAt)`. Creating a project writes a baseline revision (`note: initial`); the migration backfills one for existing projects (`note: migration baseline`). Setting the same policy is a no-op (`changed: false`, no version bump, no extra revision).
- **Who may change it.** Any project member may read the policy. The project owner or an instance `admin` may tighten `external_allowed -> internal_only`; loosening `internal_only -> external_allowed` requires an instance administrator (`403 FORBIDDEN`, `details.code: EGRESS_POLICY_ESCALATION_REQUIRES_ADMIN`). Every effective change appends a `policy.egress_changed` project event with payload `{ from, to, policyVersion }`.
- **Route classification.** `route_classification` maps a concrete route key `route_id` (e.g. `modelId:modelVersion:operation`) plus `channel_id` and `region` to `zone` (`internal` or `external`). The zone is copied from the registered `provider_channel.zone` (`source: channel_zone`) and the row is immutable by trigger (UPDATE/DELETE/TRUNCATE rejected; duplicate `(route_id, channel_id, region)` is `409 ROUTE_ALREADY_CLASSIFIED`). Only instance administrators may list or classify routes. A channel referenced by a classification has its `zone` and `region` frozen (`409 CONFLICT`, `details.code: CHANNEL_CLASSIFIED`).
- **Channel address rules.** A channel whose fixed `baseUrl` uses `internal://` must be `internal`; an `http(s)://` address must be `external` (`400 VALIDATION_FAILED`, `details.code: ZONE_URL_MISMATCH`). An omitted `zone` is inferred from the address.
- **Enforcement.** `quote_item.route_classification_id` is required by a schema trigger and must agree with the quote item `zone`. Quote creation resolves every item's route against the current classifications: unclassified `403 ROUTE_UNCLASSIFIED`, ambiguous `400 ROUTE_AMBIGUOUS` (pass `channelId`/`region` to disambiguate), zone mismatch `400 ROUTE_ZONE_MISMATCH`, and an external route on an `internal_only` project `403 EGRESS_BLOCKED`. Each quote stores the `policy_version` it was issued under. Confirmation re-reads the project policy and rejects a quote whose `policyVersion` is stale (`409 CONFLICT`, `details.code: POLICY_CHANGED`, quote stays `open`, nothing is reserved) and re-checks every item against the current policy. `resolveRouteCapability` applies the same rules when resolving a capability route for a project, and `listAllowedRoutes` only returns active channels whose classification zone still matches the channel.

Routes: `GET/PUT /v1/projects/{projectId}/policy`, `GET /v1/projects/{projectId}/routes`, `GET/POST /v1/admin/route-classifications` (filters `zone`, `channelId`).

`test/egress-domain.test.mjs` runs the same P1-06 contract on SQLite locally and PostgreSQL in CI; `test/egress-api.test.mjs` covers the HTTP flow, policy permissions, escalation guard, quote/confirm blocking and channel zone freeze.

## Skill registry, manifest validation, grants and rollback (P1-09)

`0009_p1_skills` adds the skill registry on both drivers: `skill_release`, `skill_grant`, `skill_pin` and append-only `skill_audit`.

- **Built-in and team packages.** Six built-in packages (`builtin.breakdown`, `builtin.style`, `builtin.character`, `builtin.scene`, `builtin.board`, `builtin.motion`) are seeded as published from the product catalog (instructions, manifest, checksums). The `builtin.` namespace is reserved; team packages must use `team.<owner>.<name>` and are imported by an instance administrator. Built-in and team packages coexist (a `team.acme.motion` does not collide with `builtin.motion`).
- **Manifest validation.** Team imports are declarative JSON only: `packageId`, semver `version`, `title`, `kind`, `scope`, allowlisted `tools`, `requires`, `provides`, allowlisted `permissions`, bounded `steps` (each step tool must be allowlisted and declared in `tools`), `instructions`, `source` and `license`. External references (`http(s)://`, `file://`, `javascript:`), control characters, unsafe field names, oversize instructions and unknown tools/permissions are rejected with `400` and `details.code: SKILL_MANIFEST_INVALID`; a supplied `contentHash` that disagrees with the content is `SKILL_CHECKSUM_MISMATCH`. Duplicate `(packageId, version)` is `409 SKILL_VERSION_CONFLICT`. Release content is immutable by trigger; a change requires a new version.
- **Lifecycle.** `draft -> sandbox -> published -> disabled -> retired` (sandbox may return to draft; disabled may be re-published or retired). Invalid transitions are `409 SKILL_STATUS_TRANSITION`. Only `published` releases can be granted, resolved or pinned.
- **Grants and rollback.** A grant attaches a published release to a project (`active`/`revoked`); repeating an active grant is a no-op. A pin locks a project to one granted published release of a package (`POST /v1/admin/skill-pins`); pinning a different granted release is a rollback/switch that records `rolled_back` in the audit log. Revoking a grant clears any pin on that release. Pins and grants never edit releases or historical batches. The effective release for a project is the pinned release when it is still published and granted, otherwise the newest published granted release; a requested specific `version` must be that project's usable release.
- **Visibility and audit.** Project members (`read` permission) see built-in published packages plus team packages granted to their project, with versions, pin state and disabled reasons; ungranted or disabled releases never expose instructions or manifests. Every import, status change, grant, revoke and pin appends an immutable `skill_audit` row; grant, revoke, pin and unpin also append a project event (`skill.granted`, `skill.revoked`, `skill.pinned`, `skill.unpinned`).

Routes: `GET /v1/admin/skills` (filters `packageId`, `status`, `origin`), `POST /v1/admin/skills/import`, `GET /v1/admin/skills/{releaseId}`, `POST /v1/admin/skills/{releaseId}/status`, `GET /v1/admin/skills/{releaseId}/audit`, `GET/POST /v1/admin/skill-grants`, `POST /v1/admin/skill-grants/revoke`, `GET/POST /v1/admin/skill-pins`, `DELETE /v1/admin/skill-pins/{projectId}/{packageId}`, `GET /v1/projects/{projectId}/skills`, `GET /v1/projects/{projectId}/skills/{packageId}` (optional `version`).

`test/skills-domain.test.mjs` runs the same P1-09 contract on SQLite locally and PostgreSQL in CI; `test/skills-api.test.mjs` covers the HTTP flow, admin-only access, manifest rejections, grant/pin/rollback and audit.

## Agent conversations, streaming events and paid planning (P2-01)

`0010_p2_conversations` adds the conversation store on both drivers: `agent_planning_config`, `conversation`, `conversation_turn`, `conversation_message`, `conversation_event`, `conversation_plan`, `agent_tool_audit` and append-only `agent_planning_config_audit`.

- **Boundaries.** Pi (`@earendil-works/pi-agent-core` `1.12.0`) runs only the dialogue loop, the streamed events and schema-constrained tool calls. Route resolution, credential decryption, egress enforcement, metering, audit and persistence stay in the server. Every request reloads the actor and the conversation's project permission from the database.
- **Unpredictable ids under the project ACL.** Conversations are created with `conv_` + 24 random bytes (base64url) and are only reachable by project members with `read` (reads) or `content_write` (create, message, cancel, plan accept, archive). A non-member is `403`, a missing id is `404`, and the instance administrator gets no implicit project access.
- **Idempotent turns.** `POST /v1/conversations/{id}/messages` takes a `clientMessageId`. A first submission returns `202` with the queued turn and runs planning in the background; repeating the same `clientMessageId` returns `200 { replayed: true }` with the original turn and never re-runs inference.
- **Cursor event log.** Each event gets a per-conversation `seq` allocated on the conversation row (`next_event_seq`), so ordering stays monotonic across writers. Clients read `GET /v1/conversations/{id}/events` with `after` (last event id), `afterSeq`, `turnId` and `limit`; the response carries `nextCursor`, `latestSeq` and `hasMore`. Re-reading from the same cursor is idempotent, so a reconnect never re-runs a turn or double-charges it. Event rows are append-only by trigger.
- **Only read-only and draft tools.** The registered tools are `read_project_context`, `list_routes`, `list_skills`, `propose_skill_plan`, `quote_batch`, `get_batch_status`, `draft_script_revision` and `propose_shots`. There is no submit, charge, arbitrary HTTP, shell or arbitrary SQL tool. A model-supplied tool name is never authorization: each `execute` re-checks project permission, and every call appends a `agent_tool_audit` row (actor, tool, object id/version, route, result code, duration, argument key names). Prompt bodies and signed URLs are never recorded.
- **Draft plans are immutable versions.** Draft tools create a `conversation_plan` version with a canonical content digest, supersede older drafts and set `conversation.last_plan_id`. Content changes require a new version (trigger-enforced); `POST .../plans/{planId}/accept` accepts the current draft and rejects superseded ones with `409 PLAN_SUPERSEDED`.
- **Paid planning is separate and off by default.** `conversation.planning_cost_minor` and `conversation_turn.planning_cost_minor` track planning spend independently of project quotes and `ledger_entry`. Planning is enabled only when the instance `agent_planning_config` names a channel/model/version/region, that channel's active rate card has a `token` rate for the operation, both cost allowances are non-zero, the conversation still has allowance left, and the project egress policy permits the resolved route zone. Otherwise the turn is failed with a `planning_blocked` event and the endpoint answers `409` with `details.code` (`PLANNING_ROUTE_NOT_CONFIGURED`, `PLANNING_BUDGET_NOT_CONFIGURED`, `PLANNING_RATE_NOT_FOUND`, `PLANNING_CONVERSATION_LIMIT_REACHED`, `EGRESS_BLOCKED`, `NO_ACTIVE_KEY`). No provider call is made in those cases. Cost is computed server-side from the token rate (per 1k tokens, ceiling, minimum charge) and can never be supplied by the model.
- **Credentials stay in the closure.** `readActiveChannelCredential` decrypts the channel key inside the server stream factory and injects it into the provider `streamFn` closure. It is never written to a turn, message, event, audit row, log line or API response.
- **Cancellation.** `POST .../turns/{turnId}/cancel` aborts the in-process Pi run through its `AbortController` (the turn ends `cancelled` with a `turn_cancelled` event); a terminal turn is returned unchanged. Turns also fail with `TURN_TIMEOUT` at `turnTimeoutMs` and stop calling tools after `maxToolCallsPerTurn`.

Routes: `GET/POST /v1/projects/{projectId}/conversations`, `GET /v1/conversations/{conversationId}`, `POST /v1/conversations/{conversationId}/archive`, `GET /v1/conversations/{conversationId}/planning`, `GET/POST /v1/conversations/{conversationId}/messages`, `GET /v1/conversations/{conversationId}/turns`, `GET /v1/conversations/{conversationId}/turns/{turnId}`, `POST /v1/conversations/{conversationId}/turns/{turnId}/cancel`, `GET /v1/conversations/{conversationId}/events`, `GET /v1/conversations/{conversationId}/plans`, `POST /v1/conversations/{conversationId}/plans/{planId}/accept`, `GET /v1/conversations/{conversationId}/tool-audit`, `GET/PUT /v1/admin/agent/planning-config`, `GET /v1/admin/agent/planning-config/audit`.

`test/conversations-domain.test.mjs` runs the same P2-01 contract on SQLite locally and PostgreSQL in CI (ACL, idempotency, event cursors, plan immutability, audit append-only, planning gating); `test/conversations-api.test.mjs` drives the HTTP flow with a scripted Pi stream: a streamed tool call plus text, replayed submissions, draft plan acceptance, an unknown tool (`submit_job`) that never executes, cancellation of a held-open stream, archive blocking and internal-only egress rejection.

## Structured plan schemas, locked content and preserved drafts (P2-02)

`0011_p2_plan_schema` adds the P2-02 tables on both drivers: `plan_locked_span`, `plan_locked_fact` and append-only `agent_draft_attempt`.

- **Four draft shapes, one validator.** `src/domain/plan-schema.ts` defines the structured script (`script_revision`: ordered paragraphs with optional source spans plus confirmed facts), the shot breakdown (`shots`: stable shot id/number, size, camera move, integer-frame duration, dialogue, characters and the source span each shot comes from), the production plan (`production_plan`: steps with typed `kind`, output slot and `dependsOn` edges) and the per-shot generation input (`shot_inputs`: the documented `{"shotId","revision","operation","routeVersion","inputs","targetFrames","fps","aspect","resolution","candidates"}` shape with rational fps and half-open source spans). Every shape has a version (`PLAN_SCHEMA_VERSION`), and validation runs through `@earendil-works/pi-schema` `compile()`, so an issue carries a JSON Pointer, a keyword and a dotted field path.
- **Beyond JSON Schema.** Duplicate shot numbers or ids, reversed source spans, dependency cycles and dangling dependencies, non-reduced or zero-denominator frame rates, inputs with two sources or none, and a future output without an `outputIndex` are all rejected with the offending path.
- **Invalid JSON keeps the raw draft.** A model that emits a truncated object, a trailing comma or a code fence is parsed best-effort: `salvageJson` reports whether the value needed structural repair (`repaired`). Either way the raw text is stored verbatim and the tool returns a `DRAFT_INVALID_JSON` rejection with a repair hint. Because Pi discards a tool call whose arguments fail to parse before `execute` runs, the draft tools take an open envelope and the server-owned stream rewrites such a call into `{ rawJson }`, so the draft is always preserved instead of vanishing.
- **Locked source text and locked facts are server-owned.** `POST /v1/projects/{projectId}/locked-spans` locks a half-open range of a stored `script_paragraph`; the excerpt and its SHA-256 hash are read from the stored row (`LOCK_EXCERPT_MISMATCH` if a caller supplies different text), so a model or client cannot lock invented copy. `POST /v1/projects/{projectId}/locked-facts` locks confirmed ad copy/brand claims by label; the same label and value is idempotent and a different value becomes a new immutable version.
- **A draft cannot rewrite them.** Before a script draft becomes a plan, every locked span must survive verbatim in a draft paragraph whose source span overlaps it, and every locked fact must be present with an unchanged value. Dropping the citation, citing another paragraph and paraphrasing all fail with `LOCKED_CONTENT_MODIFIED` plus a per-lock diff (`code`, `expected`, `actual`, `hint`). The target script revision is derived on the server from the conversation's episode (or the project's latest revision), never from model arguments.
- **Rejected drafts never displace valid ones.** A rejected attempt is appended to `agent_draft_attempt` (raw payload, issues, repair hints, outcome) and streamed as a `plan_rejected` event; it creates no `conversation_plan` row and therefore cannot supersede an earlier valid draft. Attempts are append-only by trigger, and the table is capped at 40k characters of raw payload.
- **Read-only validation for reviewers and clients.** `POST /v1/conversations/{conversationId}/draft-validation` validates a raw or structured payload without creating a plan (`read`), and `GET /v1/conversations/{conversationId}/draft-attempts` lists preserved attempts by outcome. Locked spans and facts are readable by any project member and writable only by `content_write`.

Routes: `POST /v1/conversations/{conversationId}/draft-validation`, `GET /v1/conversations/{conversationId}/draft-attempts`, `GET/POST /v1/projects/{projectId}/locked-spans`, `GET/POST /v1/projects/{projectId}/locked-facts`.

`test/plan-schema.test.mjs` runs the P2-02 contract on SQLite locally and PostgreSQL in CI (lock derivation from stored text, append-only locks and attempts, all four shapes, cycle and dependency reporting, locked-span and locked-fact diffs, JSON salvage); `test/plan-api.test.mjs` drives the real HTTP flow with a scripted Pi stream: a truncated draft preserved as an attempt with hints and no plan, a valid draft that a later invalid one does not supersede, rewritten locked dialogue and rewritten locked ad copy both rejected and preserved, and the read-only validation endpoint.

## Scoped read-only Agent tools (P2-03)

`0012_p2_shot_scope` adds `conversation.shot_scope_mode` (`project` | `shots`) and `conversation.shot_scope_ids` on both drivers. The scope is server-owned state, not a model argument.

- **Three new read-only tools.** `list_shots` (number, title, status, size, camera move, integer-frame duration, source paragraph spans, bound assets), `list_assets` (kind, name, latest revision, and which scoped shots reference it) and `pending_review` (status counts plus the shots awaiting review). None of them approve, reject, reassign, submit, charge or return media bytes or signed URLs.
- **The scope is re-read on every call.** `readShotScope` queries the conversation row inside each tool invocation, so a narrowed scope or a revoked membership takes effect immediately instead of relying on the scope captured when the turn started. A model-supplied shot id is a request: `list_shots` with an id outside the scope fails with `SHOT_OUT_OF_SCOPE` rather than silently returning an empty list, so a prompt-injected id can neither probe nor widen the scope.
- **Both modes are explicit.** `project` authorizes every shot in the project; `shots` authorizes exactly `shot_scope_ids`. An empty `shots` scope authorizes nothing (`AND 1 = 0`), never "all shots" - the earlier snapshot builder treated an empty id list as unrestricted, which is fixed here.
- **Scope filters before the row limit.** `buildProjectContextSnapshot` now applies the scope in SQL before `LIMIT`, so an authorized shot beyond the first page is reachable; the scope filter is no longer applied after pagination.
- **Drafts cannot cite a shot outside the scope.** `propose_shots`, `shot_inputs` and `production_plan` drafts are checked before acceptance; an out-of-scope citation is preserved as a `schema_invalid` attempt with `SHOT_OUT_OF_SCOPE` and emits `plan_rejected`, so it never becomes a plan.
- **Narrowing is a write.** `PUT /v1/conversations/{conversationId}/shot-scope` requires `content_write` (owner/editor), verifies every id belongs to the project (`SHOT_NOT_FOUND` otherwise), rejects an empty id list for `shots`, bumps the conversation context version so a stale scope is visibly outdated, emits `shot_scope_updated` and is idempotent for an unchanged scope. Reviewers may read the scope but not change it.

Routes: `GET/PUT /v1/conversations/{conversationId}/shot-scope`.

`test/shot-scope-api.test.mjs` drives the HTTP flow (default project scope, reviewer read-only, unknown-shot rejection, idempotent re-application, in-scope listing, an injected out-of-scope id refused by the tool audit, an out-of-scope draft rejected and preserved, widening making the same draft legal, an empty scope authorizing nothing, revoked membership losing access); `test/shot-scope-domain.test.mjs` covers the scoped list, review counts, asset usages and the SQL-before-limit ordering on both drivers in CI.

## Deterministic Skill graph compilation (P2-10)

`src/domain/skill-compile.ts` compiles the selected skill packages into the dependency graph a quote is built from. It reads only the declared relationships of the effective releases (`provides`, `requires` / `inputs`, `after`, `scope`, step limits); it never trusts a model's description of the plan and adds no table.

- **Selection order is irrelevant.** Packages are sorted by id, nodes by a stable key and edges by `(to, slot, from)`, so the same selection always compiles to the same graph and the same `digest`. The digest is what a later frozen quote binds to.
- **One node per business object.** A batch skill expands per look (`character:<revision>|costume:<revision>`) or per scene, so two shots sharing one orange-coat look share one character sheet; a costume change is a second, separately priced look. Shot-scoped skills expand one node per shot and are never shared.
- **Empty shots carry no character edge.** `board` declares `characterSheet?` optional, so a shot with no character binding gets no character sheet edge and cannot be charged for one, while `motion` still requires its own first frame.
- **Missing inputs are located, not silently skipped.** A required slot nobody provides becomes an `INPUT_MISSING` issue with the `nodeKey`, the `slot` and three remedies (`select_existing_asset`, `add_prerequisite_skill`, `skip_dependent`), and the plan is returned with `confirmable: false` instead of a cheaper quote.
- **Conflicts and cycles are reported with names.** Two selected skills writing one output slot yield `SKILL_CONFLICT` listing both package ids; a declaration loop yields `SKILL_CYCLE` with the cycle path. Ordering edges from `after` are collapsed onto data edges before topological sorting, so a shared pair cannot be mistaken for a cycle.
- **An explicit asset wins.** A slot named in `externalInputs` is satisfied by an `asset:` edge and the node is marked `reusedAsset`, so an already approved version is reused instead of regenerated. Grants and pins are re-resolved on every compile: a revoked or disabled release is refused with `SKILL_NOT_GRANTED` rather than planned from a stale version.
- **Read-only in the Agent loop.** `compile_skill_plan` is registered as a read-only tool, bounded by the server-held conversation scope (`SHOT_OUT_OF_SCOPE` for an injected id) and audited; it creates no plan, reserves no budget and returns no media.

Routes: `POST /v1/projects/{projectId}/skill-plans`.

`test/skill-compile-api.test.mjs` checks the reversed selection producing an identical digest, one shared character sheet across two shots, a separately priced costume change, an empty shot carrying no character edge, dependency ordinals, located `INPUT_MISSING` / `SKILL_CONFLICT` / `SKILL_CYCLE`, asset reuse, an empty shot range and a revoked grant; `test/skill-compile-agent.test.mjs` drives the tool through a real planning turn.

## Frozen quotes (P2-04)

`src/domain/frozen-quote.ts` turns a compiled skill graph into a frozen quote. The client names only the project and the packages: the server re-compiles, resolves every route and price from the published rate card, and stores the whole graph in one transaction. Migration `0013` adds the nullable owner columns on `quote` / `quote_item` plus the append-only `quote_node` and `quote_input` tables (PostgreSQL and the SQLite mirror).

- **Server-priced, never client-priced.** Each node's declared operation selects its billing unit (`image.reference` → image, `video.firstFrame` → second, `text.generate` → token in 1,000-token blocks, `derive.local` → request); the server picks an allowed, classified route for the project, loads that channel's applied rate version, and takes the matching rate item. Quantity comes from the node's declared units, capped by its manifest step limits.
- **Minimum charge lifts the unit price.** `quote_item` enforces `amount = quantity * unitAmount`, so a minimum charge raises the effective unit price for that line instead of inventing units the supplier never produced.
- **A quote is never partial.** Any node with no allowed route, no published rate version or no matching rate item fails the whole request (`QUOTE_NOT_PRICED` with the located node, operation and candidate reasons), and an unconfirmable plan is refused with `REQUOTE_REQUIRED` / `PLAN_NOT_CONFIRMABLE` and its issues. A failed quote leaves no row behind, so a partial quote can never reserve too little budget.
- **Frozen evidence.** The quote binds `skill_plan_digest`, `skill_compile_version`, the project policy version, the actor's permission version, the egress policy, the budget limit and committed amount at quote time, and the sorted set of applied rate versions. Each node keeps the compiler's ordinal, reuse key, output slot, limits and per-step ceiling (`max_step_amount` = the node's item amount); each input edge keeps its source kind and licence state, an asset edge pointing at the exact approved revision and its content hash, a skill edge at the producing node.
- **Append-only graph, immutable money.** Both drivers reject `UPDATE` / `DELETE` on `quote_node` and `quote_input` and re-inserting the same key; a trigger also refuses to change a frozen quote's digest, amounts, rate version, policy version or compile version, while `status` stays updatable for confirmation.
- **Freshness is reported, not guessed.** `checkFrozenQuoteFreshness` (task P2-06 input) returns a located difference for each moved binding: expiry, non-open status, policy or egress change, permission change, budget shortfall, a route that is no longer allowed, a rate version that moved, or a package whose release was revoked or switched.

Routes: `POST /v1/projects/{projectId}/skill-quotes`, `GET /v1/projects/{projectId}/skill-quotes/{quoteId}`, `GET /v1/projects/{projectId}/skill-quotes/{quoteId}/freshness`.

`test/frozen-quote-api.test.mjs` checks server-side pricing of a full six-skill chain, tick-order independence, per-skill quantities and minimum charge, the reserve buffer, every authority refusal, that freezing reserves nothing, the unpriced / unresolved / over-budget atomic failures, asset-revision edges, revoked-grant and disabled-release refusals and each freshness difference; `test/frozen-quote-domain.test.mjs` covers the append-only and immutable triggers on SQLite, with the PostgreSQL mirror verified in CI.

## Endpoints

`GET /health/live`, `GET /health/ready` (`checks.database`: `ok` | `unavailable`; 503 when unavailable), `GET /openapi.json`.

## Mock vendor (P0-03)

`src/mock-vendor/` implements submit -> request_id -> poll -> signed media URL with scripted behaviors:
accept, rate_limited, reject, timeout, lost_acceptance, generation_failed, cancellable jobs, expired result URLs,
stale running read after done, duplicate callbacks (HMAC-signed, loopback-only, no redirects) and billed-seconds
discrepancy. Control endpoints: `POST /v1/admin/behavior`, `POST /v1/admin/jobs`, `GET /v1/admin/jobs`,
`GET /v1/admin/usage/:id`, `POST /v1/admin/callbacks`, `POST /v1/admin/reset`. Run standalone with
`npm run mock-vendor` (default `http://127.0.0.1:8799`).

The mock vendor is a simulator only (no real provider calls). Identity, project roles, permission checks and session revocation (P1-02), project content model with script revisions, stable shots, assets and immutable media (P1-03), the private media library with chunked uploads, resume, integrity checks and derivatives (P1-04), channels with encrypted credentials, route capabilities and versioned rate cards (P1-05), project egress policy and route classification (P1-06), budget and ledger persistence (P1-07), durable jobs/worker recovery/outbox (P1-08) and the skill registry with manifest validation, grants and version rollback (P1-09) the P2-01 conversation store with streaming events, idempotent turns, draft plans and gated paid planning, the P2-02 structured plan schemas with locked content and preserved drafts, and the P2-03 server-held shot scope enforced by scoped read-only tools are implemented on both drivers.
