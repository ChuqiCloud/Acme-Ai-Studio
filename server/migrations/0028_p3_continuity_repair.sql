-- P3-13 continuity, locked assets and partial repair (PostgreSQL).
-- asset_lock is an append-only ledger: the latest row per asset is the effective lock, which
-- pins the asset revision that later compiles, shot edits and repairs must keep using.
-- repair_plan / repair_node freeze a partial repair: the source asset revision (or produced
-- artifact), which nodes the user ticked to redo, and which existing artifacts are reused.
-- quote_reuse_input freezes a produced artifact (not a formal asset revision) as a direct
-- input edge of one quote node, so a repair quote never chases "the latest artifact".

CREATE TABLE asset_lock (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  asset_id text NOT NULL REFERENCES asset (id) ON DELETE CASCADE,
  asset_revision_id text NOT NULL REFERENCES asset_revision (id) ON DELETE CASCADE,
  sequence integer NOT NULL CHECK (sequence > 0),
  action text NOT NULL CHECK (action IN ('lock', 'unlock')),
  reason text NOT NULL DEFAULT '',
  actor_user_id text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT asset_lock_asset_seq_unique UNIQUE (asset_id, sequence)
);
CREATE INDEX asset_lock_project_idx ON asset_lock (project_id, asset_id, sequence DESC);

CREATE FUNCTION asset_lock_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % is not allowed on asset lock rows', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;
CREATE FUNCTION asset_lock_no_delete() RETURNS trigger AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'append-only: DELETE is not allowed on asset lock rows' USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER asset_lock_no_update BEFORE UPDATE ON asset_lock FOR EACH ROW EXECUTE FUNCTION asset_lock_append_only();
CREATE TRIGGER asset_lock_no_delete BEFORE DELETE ON asset_lock FOR EACH ROW EXECUTE FUNCTION asset_lock_no_delete();
CREATE TRIGGER asset_lock_no_truncate BEFORE TRUNCATE ON asset_lock FOR EACH STATEMENT EXECUTE FUNCTION asset_lock_append_only();

CREATE TABLE repair_plan (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  source_kind text NOT NULL CHECK (source_kind IN ('asset_revision', 'artifact')),
  source_id text NOT NULL,
  asset_id text,
  asset_revision_id text,
  artifact_id text,
  base_quote_id text,
  base_batch_id text,
  repair_quote_id text REFERENCES quote (id) ON DELETE SET NULL,
  reason text NOT NULL DEFAULT '',
  selected_node_keys jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(selected_node_keys) = 'array'),
  reused_artifacts jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(reused_artifacts) = 'array'),
  total_amount integer NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  currency text NOT NULL DEFAULT 'CNY',
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX repair_plan_project_idx ON repair_plan (project_id, created_at DESC, id DESC);

CREATE TABLE repair_node (
  plan_id text NOT NULL REFERENCES repair_plan (id) ON DELETE CASCADE,
  node_key text NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  action text NOT NULL CHECK (action IN ('redo', 'reuse')),
  skill_package_id text NOT NULL,
  output_slot text NOT NULL,
  output_index integer NOT NULL CHECK (output_index >= 0),
  shot_id text,
  operation text,
  model_id text,
  prompt text,
  prompt_hash text,
  max_step_amount integer NOT NULL DEFAULT 0 CHECK (max_step_amount >= 0),
  source_artifact_id text,
  source_checksum text,
  PRIMARY KEY (plan_id, node_key),
  CONSTRAINT repair_node_redo_prompt_shape CHECK (action = 'reuse' OR prompt IS NULL OR prompt_hash IS NOT NULL),
  CONSTRAINT repair_node_reuse_artifact_shape CHECK (action = 'redo' OR (source_artifact_id IS NOT NULL AND source_checksum IS NOT NULL))
);
CREATE INDEX repair_node_plan_idx ON repair_node (plan_id, ordinal);

CREATE FUNCTION repair_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % rows cannot be modified', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;
CREATE FUNCTION repair_no_delete() RETURNS trigger AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'append-only: DELETE is not allowed on repair rows' USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER repair_plan_no_update BEFORE UPDATE ON repair_plan FOR EACH ROW EXECUTE FUNCTION repair_append_only();
CREATE TRIGGER repair_plan_no_delete BEFORE DELETE ON repair_plan FOR EACH ROW EXECUTE FUNCTION repair_no_delete();
CREATE TRIGGER repair_plan_no_truncate BEFORE TRUNCATE ON repair_plan FOR EACH STATEMENT EXECUTE FUNCTION repair_append_only();
CREATE TRIGGER repair_node_no_update BEFORE UPDATE ON repair_node FOR EACH ROW EXECUTE FUNCTION repair_append_only();
CREATE TRIGGER repair_node_no_delete BEFORE DELETE ON repair_node FOR EACH ROW EXECUTE FUNCTION repair_no_delete();
CREATE TRIGGER repair_node_no_truncate BEFORE TRUNCATE ON repair_node FOR EACH STATEMENT EXECUTE FUNCTION repair_append_only();

CREATE TABLE quote_reuse_input (
  quote_id text NOT NULL,
  node_key text NOT NULL,
  slot text NOT NULL,
  artifact_id text NOT NULL,
  checksum text NOT NULL CHECK (length(checksum) = 64),
  media_object_id text,
  file_id text,
  PRIMARY KEY (quote_id, node_key, slot),
  CONSTRAINT quote_reuse_input_node FOREIGN KEY (quote_id, node_key) REFERENCES quote_node (quote_id, node_key) ON DELETE CASCADE
);
CREATE FUNCTION quote_reuse_input_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % rows cannot be modified', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;
CREATE FUNCTION quote_reuse_input_no_delete() RETURNS trigger AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'append-only: DELETE is not allowed on quote reuse input rows' USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER quote_reuse_input_no_update BEFORE UPDATE ON quote_reuse_input FOR EACH ROW EXECUTE FUNCTION quote_reuse_input_append_only();
CREATE TRIGGER quote_reuse_input_no_delete BEFORE DELETE ON quote_reuse_input FOR EACH ROW EXECUTE FUNCTION quote_reuse_input_no_delete();
CREATE TRIGGER quote_reuse_input_no_truncate BEFORE TRUNCATE ON quote_reuse_input FOR EACH STATEMENT EXECUTE FUNCTION quote_reuse_input_append_only();
