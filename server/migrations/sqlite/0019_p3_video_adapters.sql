-- P3-05 video adapters (SQLite mirror of migrations/0019_p3_video_adapters.sql).
-- provider_channel is rebuilt to admit the ark_video protocol; job gains channel_id and usage;
-- job_charge is append-only with immutable triggers.

PRAGMA defer_foreign_keys = ON;

CREATE TABLE provider_channel_new (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  protocol TEXT NOT NULL CHECK (protocol IN (
    'openai_compatible', 'anthropic_compatible', 'xai_video', 'runway', 'luma',
    'gemini', 'deepseek', 'internal_http', 'mock_vendor', 'ark_video'
  )),
  base_url TEXT NOT NULL CHECK (
    base_url LIKE 'https://%' OR base_url LIKE 'http://%' OR base_url LIKE 'internal://%'
  ),
  region TEXT NOT NULL CHECK (length(trim(region)) > 0),
  zone TEXT NOT NULL CHECK (zone IN ('internal', 'external')),
  concurrency_limit INTEGER NOT NULL CHECK (concurrency_limit > 0),
  rate_limit_per_minute INTEGER NOT NULL CHECK (rate_limit_per_minute > 0),
  available_accounts TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(available_accounts) AND json_type(available_accounts) = 'array'),
  key_ref TEXT REFERENCES channel_key (id) ON DELETE SET NULL,
  rate_table_version TEXT,
  data_policy TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data_policy) AND json_type(data_policy) = 'object'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT provider_channel_name_unique UNIQUE (name)
) STRICT;
INSERT INTO provider_channel_new (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute, available_accounts, key_ref, rate_table_version, data_policy, status, created_by, created_at, updated_at)
  SELECT id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute, available_accounts, key_ref, rate_table_version, data_policy, status, created_by, created_at, updated_at FROM provider_channel;
DROP TABLE provider_channel;
ALTER TABLE provider_channel_new RENAME TO provider_channel;

ALTER TABLE job ADD COLUMN channel_id TEXT REFERENCES provider_channel (id) ON DELETE SET NULL;
ALTER TABLE job ADD COLUMN usage TEXT;
CREATE INDEX job_channel_idx ON job (channel_id, state);

CREATE TABLE job_charge (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE RESTRICT,
  job_id TEXT NOT NULL,
  reservation_id TEXT,
  channel_id TEXT NOT NULL,
  model_id TEXT NOT NULL DEFAULT '',
  operation TEXT NOT NULL,
  unit TEXT NOT NULL CHECK (unit IN ('token', 'image', 'second', 'request', 'minute')),
  units INTEGER NOT NULL CHECK (units >= 0),
  unit_amount INTEGER NOT NULL CHECK (unit_amount >= 0),
  minimum_charge INTEGER NOT NULL DEFAULT 0 CHECK (minimum_charge >= 0),
  amount INTEGER NOT NULL CHECK (amount >= 0),
  currency TEXT NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  basis TEXT NOT NULL CHECK (basis IN ('upstream_usage', 'upstream_evidence', 'quoted_duration', 'pending_review')),
  evidence TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(evidence) AND json_type(evidence) = 'object'),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT job_charge_job_unique UNIQUE (job_id)
) STRICT;
CREATE INDEX job_charge_project_idx ON job_charge (project_id, created_at DESC, id DESC);

CREATE TRIGGER job_charge_no_update BEFORE UPDATE ON job_charge
BEGIN
  SELECT RAISE(ABORT, 'immutable: job_charge rows cannot be modified');
END;
CREATE TRIGGER job_charge_no_delete BEFORE DELETE ON job_charge
BEGIN
  SELECT RAISE(ABORT, 'immutable: job_charge rows cannot be deleted');
END;
CREATE TRIGGER job_charge_no_replace BEFORE INSERT ON job_charge
WHEN EXISTS (SELECT 1 FROM job_charge WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'immutable: job_charge rows cannot be replaced');
END;
