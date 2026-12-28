-- P1-08 durable jobs, attempts, leases and transactional outbox extensions (SQLite, STRICT).
-- Mirrors migrations/0003_p1_jobs.sql; timestamps are ISO-8601 UTC TEXT.

CREATE TABLE job (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  reservation_id TEXT REFERENCES budget_reservation (id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (length(trim(kind)) > 0),
  idempotency_key TEXT NOT NULL CHECK (length(trim(idempotency_key)) > 0),
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN (
    'queued', 'submitting', 'accepted', 'acceptance_unknown', 'collecting',
    'succeeded', 'failed', 'rejected', 'cancelled', 'expired'
  )),
  payload TEXT NOT NULL DEFAULT '{}',
  input_digest TEXT NOT NULL CHECK (length(input_digest) > 0),
  attempt_no INTEGER NOT NULL DEFAULT 0 CHECK (attempt_no >= 0),
  remote_id TEXT,
  result_ref TEXT,
  result_checksum TEXT,
  next_run_at TEXT NOT NULL,
  lease_owner TEXT,
  lease_token TEXT,
  lease_expires_at TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  completed_at TEXT,
  CONSTRAINT job_project_idempotency_unique UNIQUE (project_id, idempotency_key),
  CONSTRAINT job_id_project_unique UNIQUE (id, project_id),
  CONSTRAINT job_kind_remote_unique UNIQUE (kind, remote_id),
  CONSTRAINT job_remote_required CHECK (state NOT IN ('accepted', 'collecting', 'succeeded') OR remote_id IS NOT NULL),
  CONSTRAINT job_unknown_has_no_remote CHECK (state <> 'acceptance_unknown' OR remote_id IS NULL),
  CONSTRAINT job_lease_shape CHECK ((lease_owner IS NULL) = (lease_token IS NULL) AND (lease_token IS NULL) = (lease_expires_at IS NULL)),
  CONSTRAINT job_submitting_leased CHECK (state <> 'submitting' OR lease_token IS NOT NULL),
  CONSTRAINT job_terminal_completed CHECK (
    (state IN ('succeeded', 'failed', 'rejected', 'cancelled', 'expired')) = (completed_at IS NOT NULL)
  )
) STRICT;
CREATE INDEX job_project_idx ON job (project_id);
CREATE INDEX job_due_idx ON job (state, next_run_at);

CREATE TABLE job_attempt (
  id TEXT NOT NULL PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES job (id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL CHECK (attempt_no > 0),
  input_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('started', 'submitted', 'accepted', 'rejected', 'failed', 'unknown')),
  remote_id TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT job_attempt_no_unique UNIQUE (job_id, attempt_no)
) STRICT;
CREATE INDEX job_attempt_job_idx ON job_attempt (job_id);

ALTER TABLE outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE outbox ADD COLUMN available_at TEXT;
ALTER TABLE outbox ADD COLUMN claimed_by TEXT;
ALTER TABLE outbox ADD COLUMN claimed_until TEXT;
ALTER TABLE outbox ADD COLUMN last_error TEXT;
ALTER TABLE outbox ADD COLUMN dedupe_key TEXT;
CREATE UNIQUE INDEX outbox_dedupe_key_unique ON outbox (dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX outbox_pending_idx ON outbox (dispatched_at, available_at);
