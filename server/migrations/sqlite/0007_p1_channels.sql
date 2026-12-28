-- P1-05 channels, encrypted credentials, route capabilities and versioned rate cards (SQLite mirror).
-- STRICT tables; timestamps are ISO-8601 UTC TEXT; JSON documents are validated TEXT. Credentials
-- are stored as AES-256-GCM ciphertext only. Key lifecycle audit and rate cards are immutable.

CREATE TABLE provider_channel (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  protocol TEXT NOT NULL CHECK (protocol IN (
    'openai_compatible', 'anthropic_compatible', 'xai_video', 'runway', 'luma',
    'gemini', 'deepseek', 'internal_http', 'mock_vendor'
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

CREATE TABLE rate_version (
  id TEXT NOT NULL PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES provider_channel (id) ON DELETE RESTRICT,
  version TEXT NOT NULL CHECK (length(trim(version)) > 0),
  currency TEXT NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  note TEXT NOT NULL DEFAULT '',
  supersedes_id TEXT REFERENCES rate_version (id) ON DELETE SET NULL,
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT rate_version_channel_version_unique UNIQUE (channel_id, version)
) STRICT;
CREATE INDEX rate_version_channel_idx ON rate_version (channel_id, created_at);

CREATE TABLE rate_version_item (
  id TEXT NOT NULL PRIMARY KEY,
  rate_version_id TEXT NOT NULL REFERENCES rate_version (id) ON DELETE RESTRICT,
  operation TEXT NOT NULL CHECK (length(trim(operation)) > 0),
  unit TEXT NOT NULL CHECK (unit IN ('token', 'image', 'second', 'request', 'minute')),
  variant TEXT NOT NULL DEFAULT 'default' CHECK (length(trim(variant)) > 0),
  unit_amount INTEGER NOT NULL CHECK (unit_amount >= 0),
  minimum_charge INTEGER NOT NULL DEFAULT 0 CHECK (minimum_charge >= 0),
  spec TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(spec) AND json_type(spec) = 'object'),
  CONSTRAINT rate_version_item_key_unique UNIQUE (rate_version_id, operation, unit, variant)
) STRICT;
CREATE INDEX rate_version_item_version_idx ON rate_version_item (rate_version_id);

CREATE TABLE channel_key (
  id TEXT NOT NULL PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES provider_channel (id) ON DELETE RESTRICT,
  label TEXT NOT NULL DEFAULT '' CHECK (length(label) <= 120),
  masked_hint TEXT NOT NULL CHECK (length(trim(masked_hint)) > 0),
  ciphertext TEXT NOT NULL CHECK (length(ciphertext) > 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'rotated')),
  rotated_from_key_id TEXT REFERENCES channel_key (id) ON DELETE SET NULL,
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  disabled_at TEXT,
  rotated_at TEXT,
  CONSTRAINT channel_key_disabled_shape CHECK ((status = 'disabled') = (disabled_at IS NOT NULL)),
  CONSTRAINT channel_key_rotated_shape CHECK ((status = 'rotated') = (rotated_at IS NOT NULL)),
  CONSTRAINT channel_key_id_channel_unique UNIQUE (id, channel_id)
) STRICT;
CREATE INDEX channel_key_channel_idx ON channel_key (channel_id);
CREATE UNIQUE INDEX channel_key_one_active ON channel_key (channel_id) WHERE status = 'active';

CREATE TABLE channel_key_audit (
  id TEXT NOT NULL PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES provider_channel (id) ON DELETE RESTRICT,
  key_id TEXT NOT NULL REFERENCES channel_key (id) ON DELETE RESTRICT,
  action TEXT NOT NULL CHECK (action IN ('created', 'rotated', 'disabled')),
  actor_user_id TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  previous_key_id TEXT REFERENCES channel_key (id) ON DELETE SET NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX channel_key_audit_channel_idx ON channel_key_audit (channel_id, created_at);

CREATE TABLE route_capability (
  id TEXT NOT NULL PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES provider_channel (id) ON DELETE CASCADE,
  model_id TEXT NOT NULL CHECK (length(trim(model_id)) > 0),
  model_version TEXT NOT NULL CHECK (length(trim(model_version)) > 0),
  operation TEXT NOT NULL CHECK (length(trim(operation)) > 0),
  region TEXT NOT NULL CHECK (length(trim(region)) > 0),
  status TEXT NOT NULL DEFAULT 'pending_verification' CHECK (status IN (
    'pending_verification', 'trial', 'enabled', 'paused', 'retired'
  )),
  documentation_url TEXT NOT NULL CHECK (length(trim(documentation_url)) > 0),
  last_verified_at TEXT,
  passed_tests TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(passed_tests) AND json_type(passed_tests) = 'array'),
  limits TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(limits) AND json_type(limits) = 'object'),
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT route_capability_key_unique UNIQUE (channel_id, model_id, model_version, operation, region),
  CONSTRAINT route_capability_id_channel_unique UNIQUE (id, channel_id),
  CONSTRAINT route_capability_verified_shape CHECK (status NOT IN ('trial', 'enabled') OR last_verified_at IS NOT NULL)
) STRICT;
CREATE INDEX route_capability_channel_idx ON route_capability (channel_id);
CREATE INDEX route_capability_status_idx ON route_capability (status);

CREATE TABLE route_capability_trial_project (
  capability_id TEXT NOT NULL REFERENCES route_capability (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  granted_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  granted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (capability_id, project_id)
) STRICT;
CREATE INDEX route_capability_trial_project_idx ON route_capability_trial_project (project_id);

CREATE TRIGGER channel_key_audit_no_update BEFORE UPDATE ON channel_key_audit
BEGIN
  SELECT RAISE(ABORT, 'append-only: UPDATE is not allowed on channel_key_audit');
END;
CREATE TRIGGER channel_key_audit_no_delete BEFORE DELETE ON channel_key_audit
BEGIN
  SELECT RAISE(ABORT, 'append-only: DELETE is not allowed on channel_key_audit');
END;
CREATE TRIGGER channel_key_audit_no_replace BEFORE INSERT ON channel_key_audit
WHEN EXISTS (SELECT 1 FROM channel_key_audit WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: channel_key_audit rows cannot be replaced');
END;

CREATE TRIGGER rate_version_no_update BEFORE UPDATE ON rate_version
BEGIN
  SELECT RAISE(ABORT, 'immutable: rate_version rows cannot be modified');
END;
CREATE TRIGGER rate_version_no_delete BEFORE DELETE ON rate_version
BEGIN
  SELECT RAISE(ABORT, 'immutable: rate_version rows cannot be deleted');
END;
CREATE TRIGGER rate_version_no_replace BEFORE INSERT ON rate_version
WHEN EXISTS (SELECT 1 FROM rate_version WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'immutable: rate_version rows cannot be replaced');
END;

CREATE TRIGGER rate_version_item_no_update BEFORE UPDATE ON rate_version_item
BEGIN
  SELECT RAISE(ABORT, 'immutable: rate_version_item rows cannot be modified');
END;
CREATE TRIGGER rate_version_item_no_delete BEFORE DELETE ON rate_version_item
BEGIN
  SELECT RAISE(ABORT, 'immutable: rate_version_item rows cannot be deleted');
END;
CREATE TRIGGER rate_version_item_no_replace BEFORE INSERT ON rate_version_item
WHEN EXISTS (SELECT 1 FROM rate_version_item WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'immutable: rate_version_item rows cannot be replaced');
END;

CREATE TRIGGER channel_key_material_stable BEFORE UPDATE ON channel_key
WHEN NEW.id <> OLD.id OR NEW.channel_id <> OLD.channel_id OR NEW.ciphertext <> OLD.ciphertext OR NEW.masked_hint <> OLD.masked_hint
BEGIN
  SELECT RAISE(ABORT, 'immutable: channel_key identity and key material cannot be modified');
END;

CREATE TRIGGER route_capability_identity_stable BEFORE UPDATE ON route_capability
WHEN NEW.id <> OLD.id OR NEW.channel_id <> OLD.channel_id OR NEW.model_id <> OLD.model_id OR NEW.model_version <> OLD.model_version OR NEW.operation <> OLD.operation OR NEW.region <> OLD.region
BEGIN
  SELECT RAISE(ABORT, 'immutable: route_capability key fields cannot be modified');
END;
