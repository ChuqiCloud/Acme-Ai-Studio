-- P1-05 channels, encrypted credentials, route capabilities and versioned rate cards (PostgreSQL).
-- Channels store protocol, fixed base URL, region, egress zone, concurrency/rate limits,
-- available accounts, active key reference, adopted rate-table version and data-handling policy.
-- Credentials are encrypted at rest (AES-256-GCM ciphertext only; never plaintext) and only
-- exposed to execution code through the domain resolver; clients see status and a masked hint.
-- Key lifecycle events and published rate cards are append-only/immutable: history is kept.

CREATE TABLE provider_channel (
  id text NOT NULL PRIMARY KEY,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  protocol text NOT NULL CHECK (protocol IN (
    'openai_compatible', 'anthropic_compatible', 'xai_video', 'runway', 'luma',
    'gemini', 'deepseek', 'internal_http', 'mock_vendor'
  )),
  base_url text NOT NULL CHECK (
    base_url LIKE 'https://%' OR base_url LIKE 'http://%' OR base_url LIKE 'internal://%'
  ),
  region text NOT NULL CHECK (length(btrim(region)) > 0),
  zone text NOT NULL CHECK (zone IN ('internal', 'external')),
  concurrency_limit integer NOT NULL CHECK (concurrency_limit > 0),
  rate_limit_per_minute integer NOT NULL CHECK (rate_limit_per_minute > 0),
  available_accounts jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(available_accounts) = 'array'),
  key_ref text,
  rate_table_version text,
  data_policy jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(data_policy) = 'object'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT provider_channel_name_unique UNIQUE (name)
);

CREATE TABLE rate_version (
  id text NOT NULL PRIMARY KEY,
  channel_id text NOT NULL REFERENCES provider_channel (id) ON DELETE RESTRICT,
  version text NOT NULL CHECK (length(btrim(version)) > 0),
  currency text NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  note text NOT NULL DEFAULT '',
  supersedes_id text REFERENCES rate_version (id) ON DELETE SET NULL,
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rate_version_channel_version_unique UNIQUE (channel_id, version)
);
CREATE INDEX rate_version_channel_idx ON rate_version (channel_id, created_at);

CREATE TABLE rate_version_item (
  id text NOT NULL PRIMARY KEY,
  rate_version_id text NOT NULL REFERENCES rate_version (id) ON DELETE RESTRICT,
  operation text NOT NULL CHECK (length(btrim(operation)) > 0),
  unit text NOT NULL CHECK (unit IN ('token', 'image', 'second', 'request', 'minute')),
  variant text NOT NULL DEFAULT 'default' CHECK (length(btrim(variant)) > 0),
  unit_amount integer NOT NULL CHECK (unit_amount >= 0),
  minimum_charge integer NOT NULL DEFAULT 0 CHECK (minimum_charge >= 0),
  spec jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(spec) = 'object'),
  CONSTRAINT rate_version_item_key_unique UNIQUE (rate_version_id, operation, unit, variant)
);
CREATE INDEX rate_version_item_version_idx ON rate_version_item (rate_version_id);

CREATE TABLE channel_key (
  id text NOT NULL PRIMARY KEY,
  channel_id text NOT NULL REFERENCES provider_channel (id) ON DELETE RESTRICT,
  label text NOT NULL DEFAULT '' CHECK (length(label) <= 120),
  masked_hint text NOT NULL CHECK (length(btrim(masked_hint)) > 0),
  ciphertext text NOT NULL CHECK (length(ciphertext) > 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'rotated')),
  rotated_from_key_id text REFERENCES channel_key (id) ON DELETE SET NULL,
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz,
  rotated_at timestamptz,
  CONSTRAINT channel_key_disabled_shape CHECK ((status = 'disabled') = (disabled_at IS NOT NULL)),
  CONSTRAINT channel_key_rotated_shape CHECK ((status = 'rotated') = (rotated_at IS NOT NULL)),
  CONSTRAINT channel_key_id_channel_unique UNIQUE (id, channel_id)
);
CREATE INDEX channel_key_channel_idx ON channel_key (channel_id);
CREATE UNIQUE INDEX channel_key_one_active ON channel_key (channel_id) WHERE status = 'active';

CREATE TABLE channel_key_audit (
  id text NOT NULL PRIMARY KEY,
  channel_id text NOT NULL REFERENCES provider_channel (id) ON DELETE RESTRICT,
  key_id text NOT NULL REFERENCES channel_key (id) ON DELETE RESTRICT,
  action text NOT NULL CHECK (action IN ('created', 'rotated', 'disabled')),
  actor_user_id text REFERENCES app_user (id) ON DELETE SET NULL,
  previous_key_id text REFERENCES channel_key (id) ON DELETE SET NULL,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX channel_key_audit_channel_idx ON channel_key_audit (channel_id, created_at);

CREATE TABLE route_capability (
  id text NOT NULL PRIMARY KEY,
  channel_id text NOT NULL REFERENCES provider_channel (id) ON DELETE CASCADE,
  model_id text NOT NULL CHECK (length(btrim(model_id)) > 0),
  model_version text NOT NULL CHECK (length(btrim(model_version)) > 0),
  operation text NOT NULL CHECK (length(btrim(operation)) > 0),
  region text NOT NULL CHECK (length(btrim(region)) > 0),
  status text NOT NULL DEFAULT 'pending_verification' CHECK (status IN (
    'pending_verification', 'trial', 'enabled', 'paused', 'retired'
  )),
  documentation_url text NOT NULL CHECK (length(btrim(documentation_url)) > 0),
  last_verified_at timestamptz,
  passed_tests jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(passed_tests) = 'array'),
  limits jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(limits) = 'object'),
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT route_capability_key_unique UNIQUE (channel_id, model_id, model_version, operation, region),
  CONSTRAINT route_capability_id_channel_unique UNIQUE (id, channel_id),
  CONSTRAINT route_capability_verified_shape CHECK (status NOT IN ('trial', 'enabled') OR last_verified_at IS NOT NULL)
);
CREATE INDEX route_capability_channel_idx ON route_capability (channel_id);
CREATE INDEX route_capability_status_idx ON route_capability (status);

CREATE TABLE route_capability_trial_project (
  capability_id text NOT NULL REFERENCES route_capability (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  granted_by text REFERENCES app_user (id) ON DELETE SET NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (capability_id, project_id)
);
CREATE INDEX route_capability_trial_project_idx ON route_capability_trial_project (project_id);

ALTER TABLE provider_channel
  ADD CONSTRAINT provider_channel_key_ref_fk FOREIGN KEY (key_ref) REFERENCES channel_key (id) ON DELETE SET NULL;

CREATE FUNCTION channel_key_audit_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % is not allowed on %', TG_OP, TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER channel_key_audit_no_update BEFORE UPDATE ON channel_key_audit FOR EACH ROW EXECUTE FUNCTION channel_key_audit_append_only();
CREATE TRIGGER channel_key_audit_no_delete BEFORE DELETE ON channel_key_audit FOR EACH ROW EXECUTE FUNCTION channel_key_audit_append_only();

CREATE TRIGGER rate_version_no_update BEFORE UPDATE ON rate_version FOR EACH ROW EXECUTE FUNCTION content_immutable_guard();
CREATE TRIGGER rate_version_no_delete BEFORE DELETE ON rate_version FOR EACH ROW EXECUTE FUNCTION content_immutable_guard();
CREATE TRIGGER rate_version_item_no_update BEFORE UPDATE ON rate_version_item FOR EACH ROW EXECUTE FUNCTION content_immutable_guard();
CREATE TRIGGER rate_version_item_no_delete BEFORE DELETE ON rate_version_item FOR EACH ROW EXECUTE FUNCTION content_immutable_guard();

CREATE FUNCTION channel_key_material_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.channel_id <> OLD.channel_id OR NEW.ciphertext <> OLD.ciphertext OR NEW.masked_hint <> OLD.masked_hint THEN
    RAISE EXCEPTION 'immutable: channel_key identity and key material cannot be modified' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER channel_key_material_stable BEFORE UPDATE ON channel_key FOR EACH ROW EXECUTE FUNCTION channel_key_material_guard();

CREATE FUNCTION route_capability_identity_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.channel_id <> OLD.channel_id OR NEW.model_id <> OLD.model_id OR NEW.model_version <> OLD.model_version OR NEW.operation <> OLD.operation OR NEW.region <> OLD.region THEN
    RAISE EXCEPTION 'immutable: route_capability key fields cannot be modified' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER route_capability_identity_stable BEFORE UPDATE ON route_capability FOR EACH ROW EXECUTE FUNCTION route_capability_identity_guard();
