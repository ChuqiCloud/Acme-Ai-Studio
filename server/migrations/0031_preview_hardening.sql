-- Preview hardening (PostgreSQL):
-- 1) quote_node_pricing: rate card version, modelId, unit, unit price, minimum charge and per-node
--    job expansion frozen at quote time.
-- 2) job_pricing_freeze: per-job frozen pricing written when a channel job is enqueued.
--    Append-only audit records intentionally carry no FK to job/charge so 30-day job retention
--    cleanup and project cascading deletes never trip append-only DELETE triggers.
-- 3) job_cost_booking: append-only link between non-batch job_charge rows and their ledger entry.
-- 4) cut_clip_media: links a cut clip to a concrete media_object (video take or image artifact)
--    without altering the append-only cut_clip table.
CREATE TABLE quote_node_pricing (
  quote_id text NOT NULL REFERENCES quote (id) ON DELETE CASCADE,
  node_key text NOT NULL,
  operation text NOT NULL,
  model_id text NOT NULL DEFAULT '',
  rate_version text NOT NULL,
  unit text NOT NULL CHECK (unit IN ('token', 'image', 'second', 'request', 'minute')),
  unit_amount integer NOT NULL CHECK (unit_amount >= 0),
  minimum_charge integer NOT NULL DEFAULT 0 CHECK (minimum_charge >= 0),
  currency text NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  jobs_per_node integer NOT NULL DEFAULT 1 CHECK (jobs_per_node >= 1),
  units_per_job integer NOT NULL DEFAULT 1 CHECK (units_per_job >= 1),
  estimated_total integer NOT NULL CHECK (estimated_total >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (quote_id, node_key)
);
CREATE INDEX quote_node_pricing_quote_idx ON quote_node_pricing (quote_id);

CREATE TABLE job_pricing_freeze (
  job_id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL,
  channel_id text NOT NULL,
  model_id text NOT NULL DEFAULT '',
  operation text NOT NULL,
  rate_version text NOT NULL,
  unit text NOT NULL CHECK (unit IN ('token', 'image', 'second', 'request', 'minute')),
  unit_amount integer NOT NULL CHECK (unit_amount >= 0),
  minimum_charge integer NOT NULL DEFAULT 0 CHECK (minimum_charge >= 0),
  currency text NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX job_pricing_freeze_project_idx ON job_pricing_freeze (project_id);

CREATE TABLE job_cost_booking (
  job_id text NOT NULL PRIMARY KEY,
  charge_id text NOT NULL,
  ledger_entry_id text,
  booked_amount integer NOT NULL CHECK (booked_amount >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX job_cost_booking_charge_idx ON job_cost_booking (charge_id);

CREATE TABLE cut_clip_media (
  clip_id text NOT NULL PRIMARY KEY REFERENCES cut_clip (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  media_object_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('image', 'video', 'audio')),
  storage_key text CHECK (storage_key IS NULL OR length(btrim(storage_key)) > 0),
  content_type text NOT NULL CHECK (length(btrim(content_type)) > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cut_clip_media_project_idx ON cut_clip_media (project_id);

CREATE FUNCTION preview_append_only_guard() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % is not allowed on %', TG_OP, TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER quote_node_pricing_no_update BEFORE UPDATE OR DELETE ON quote_node_pricing FOR EACH ROW EXECUTE FUNCTION preview_append_only_guard();
CREATE TRIGGER quote_node_pricing_no_truncate BEFORE TRUNCATE ON quote_node_pricing FOR EACH STATEMENT EXECUTE FUNCTION preview_append_only_guard();
CREATE TRIGGER job_pricing_freeze_no_update BEFORE UPDATE OR DELETE ON job_pricing_freeze FOR EACH ROW EXECUTE FUNCTION preview_append_only_guard();
CREATE TRIGGER job_pricing_freeze_no_truncate BEFORE TRUNCATE ON job_pricing_freeze FOR EACH STATEMENT EXECUTE FUNCTION preview_append_only_guard();
CREATE TRIGGER job_cost_booking_no_update BEFORE UPDATE OR DELETE ON job_cost_booking FOR EACH ROW EXECUTE FUNCTION preview_append_only_guard();
CREATE TRIGGER job_cost_booking_no_truncate BEFORE TRUNCATE ON job_cost_booking FOR EACH STATEMENT EXECUTE FUNCTION preview_append_only_guard();
CREATE TRIGGER cut_clip_media_no_update BEFORE UPDATE OR DELETE ON cut_clip_media FOR EACH ROW EXECUTE FUNCTION preview_append_only_guard();
CREATE TRIGGER cut_clip_media_no_truncate BEFORE TRUNCATE ON cut_clip_media FOR EACH STATEMENT EXECUTE FUNCTION preview_append_only_guard();
