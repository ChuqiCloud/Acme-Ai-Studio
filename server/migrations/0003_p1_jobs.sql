-- P1-08 durable jobs, attempts, leases and transactional outbox extensions (PostgreSQL).
-- The job row is the source of truth; outbox rows only wake up workers and are delivered at least once.

CREATE TABLE job (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  reservation_id text REFERENCES budget_reservation (id) ON DELETE SET NULL,
  kind text NOT NULL CHECK (length(btrim(kind)) > 0),
  idempotency_key text NOT NULL CHECK (length(btrim(idempotency_key)) > 0),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN (
    'queued', 'submitting', 'accepted', 'acceptance_unknown', 'collecting',
    'succeeded', 'failed', 'rejected', 'cancelled', 'expired'
  )),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  input_digest text NOT NULL CHECK (length(input_digest) > 0),
  attempt_no integer NOT NULL DEFAULT 0 CHECK (attempt_no >= 0),
  remote_id text,
  result_ref text,
  result_checksum text,
  next_run_at timestamptz NOT NULL DEFAULT now(),
  lease_owner text,
  lease_token text,
  lease_expires_at timestamptz,
  error_code text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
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
);
CREATE INDEX job_project_idx ON job (project_id);
CREATE INDEX job_due_idx ON job (state, next_run_at);

CREATE TABLE job_attempt (
  id text NOT NULL PRIMARY KEY,
  job_id text NOT NULL REFERENCES job (id) ON DELETE CASCADE,
  attempt_no integer NOT NULL CHECK (attempt_no > 0),
  input_digest text NOT NULL,
  state text NOT NULL CHECK (state IN ('started', 'submitted', 'accepted', 'rejected', 'failed', 'unknown')),
  remote_id text,
  error_code text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT job_attempt_no_unique UNIQUE (job_id, attempt_no)
);
CREATE INDEX job_attempt_job_idx ON job_attempt (job_id);

ALTER TABLE outbox ADD COLUMN attempts integer NOT NULL DEFAULT 0;
ALTER TABLE outbox ADD COLUMN available_at timestamptz;
ALTER TABLE outbox ADD COLUMN claimed_by text;
ALTER TABLE outbox ADD COLUMN claimed_until timestamptz;
ALTER TABLE outbox ADD COLUMN last_error text;
ALTER TABLE outbox ADD COLUMN dedupe_key text;
CREATE UNIQUE INDEX outbox_dedupe_key_unique ON outbox (dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX outbox_pending_idx ON outbox (dispatched_at, available_at);
