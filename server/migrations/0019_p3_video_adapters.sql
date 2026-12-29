-- P3-05 video adapters (PostgreSQL): Grok Imagine Video (xai_video) and Seedance / Ark (ark_video).
-- Jobs record the resolved channel and the upstream usage evidence; job_charge is the
-- append-only per-item billing record (at most one row per billed job).

ALTER TABLE provider_channel DROP CONSTRAINT IF EXISTS provider_channel_protocol_check;
ALTER TABLE provider_channel ADD CONSTRAINT provider_channel_protocol_check CHECK (protocol IN (
  'openai_compatible', 'anthropic_compatible', 'xai_video', 'runway', 'luma',
  'gemini', 'deepseek', 'internal_http', 'mock_vendor', 'ark_video'
));

ALTER TABLE job ADD COLUMN channel_id text REFERENCES provider_channel (id) ON DELETE SET NULL;
ALTER TABLE job ADD COLUMN usage jsonb;
CREATE INDEX job_channel_idx ON job (channel_id, state);

CREATE TABLE job_charge (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE RESTRICT,
  job_id text NOT NULL,
  reservation_id text,
  channel_id text NOT NULL,
  model_id text NOT NULL DEFAULT '',
  operation text NOT NULL,
  unit text NOT NULL CHECK (unit IN ('token', 'image', 'second', 'request', 'minute')),
  units integer NOT NULL CHECK (units >= 0),
  unit_amount integer NOT NULL CHECK (unit_amount >= 0),
  minimum_charge integer NOT NULL DEFAULT 0 CHECK (minimum_charge >= 0),
  amount integer NOT NULL CHECK (amount >= 0),
  currency text NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  basis text NOT NULL CHECK (basis IN ('upstream_usage', 'upstream_evidence', 'quoted_duration', 'pending_review')),
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT job_charge_job_unique UNIQUE (job_id)
);
CREATE INDEX job_charge_project_idx ON job_charge (project_id, created_at DESC, id DESC);
CREATE TRIGGER job_charge_no_update BEFORE UPDATE ON job_charge FOR EACH ROW EXECUTE FUNCTION content_immutable_guard();
CREATE TRIGGER job_charge_no_delete BEFORE DELETE ON job_charge FOR EACH ROW EXECUTE FUNCTION content_immutable_guard();
CREATE TRIGGER job_charge_no_truncate BEFORE TRUNCATE ON job_charge FOR EACH STATEMENT EXECUTE FUNCTION content_immutable_guard();
