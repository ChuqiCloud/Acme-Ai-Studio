-- P3-13 continuity, locked assets and partial repair (SQLite mirror).

CREATE TABLE asset_lock (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES asset (id) ON DELETE CASCADE,
  asset_revision_id TEXT NOT NULL REFERENCES asset_revision (id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  action TEXT NOT NULL CHECK (action IN ('lock', 'unlock')),
  reason TEXT NOT NULL DEFAULT '',
  actor_user_id TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT asset_lock_asset_seq_unique UNIQUE (asset_id, sequence)
) STRICT;
CREATE INDEX asset_lock_project_idx ON asset_lock (project_id, asset_id, sequence DESC);
CREATE TRIGGER asset_lock_no_update BEFORE UPDATE ON asset_lock
BEGIN SELECT RAISE(ABORT, 'append-only: asset_lock rows cannot be modified'); END;
CREATE TRIGGER asset_lock_no_delete BEFORE DELETE ON asset_lock
BEGIN SELECT RAISE(ABORT, 'append-only: asset_lock rows cannot be deleted'); END;

CREATE TABLE repair_plan (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('asset_revision', 'artifact')),
  source_id TEXT NOT NULL,
  asset_id TEXT,
  asset_revision_id TEXT,
  artifact_id TEXT,
  base_quote_id TEXT,
  base_batch_id TEXT,
  repair_quote_id TEXT REFERENCES quote (id) ON DELETE SET NULL,
  reason TEXT NOT NULL DEFAULT '',
  selected_node_keys TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(selected_node_keys) AND json_type(selected_node_keys) = 'array'),
  reused_artifacts TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(reused_artifacts) AND json_type(reused_artifacts) = 'array'),
  total_amount INTEGER NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  currency TEXT NOT NULL DEFAULT 'CNY',
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX repair_plan_project_idx ON repair_plan (project_id, created_at DESC, id DESC);

CREATE TABLE repair_node (
  plan_id TEXT NOT NULL REFERENCES repair_plan (id) ON DELETE CASCADE,
  node_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  action TEXT NOT NULL CHECK (action IN ('redo', 'reuse')),
  skill_package_id TEXT NOT NULL,
  output_slot TEXT NOT NULL,
  output_index INTEGER NOT NULL CHECK (output_index >= 0),
  shot_id TEXT,
  operation TEXT,
  model_id TEXT,
  prompt TEXT,
  prompt_hash TEXT,
  max_step_amount INTEGER NOT NULL DEFAULT 0 CHECK (max_step_amount >= 0),
  source_artifact_id TEXT,
  source_checksum TEXT,
  PRIMARY KEY (plan_id, node_key),
  CONSTRAINT repair_node_redo_prompt_shape CHECK (action = 'reuse' OR prompt IS NULL OR prompt_hash IS NOT NULL),
  CONSTRAINT repair_node_reuse_artifact_shape CHECK (action = 'redo' OR (source_artifact_id IS NOT NULL AND source_checksum IS NOT NULL))
) STRICT;
CREATE INDEX repair_node_plan_idx ON repair_node (plan_id, ordinal);
CREATE TRIGGER repair_plan_no_update BEFORE UPDATE ON repair_plan
BEGIN SELECT RAISE(ABORT, 'append-only: repair_plan rows cannot be modified'); END;
CREATE TRIGGER repair_plan_no_delete BEFORE DELETE ON repair_plan
BEGIN SELECT RAISE(ABORT, 'append-only: repair_plan rows cannot be deleted'); END;
CREATE TRIGGER repair_node_no_update BEFORE UPDATE ON repair_node
BEGIN SELECT RAISE(ABORT, 'append-only: repair_node rows cannot be modified'); END;
CREATE TRIGGER repair_node_no_delete BEFORE DELETE ON repair_node
BEGIN SELECT RAISE(ABORT, 'append-only: repair_node rows cannot be deleted'); END;

CREATE TABLE quote_reuse_input (
  quote_id TEXT NOT NULL,
  node_key TEXT NOT NULL,
  slot TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  checksum TEXT NOT NULL CHECK (length(checksum) = 64),
  media_object_id TEXT,
  file_id TEXT,
  PRIMARY KEY (quote_id, node_key, slot),
  CONSTRAINT quote_reuse_input_node FOREIGN KEY (quote_id, node_key) REFERENCES quote_node (quote_id, node_key) ON DELETE CASCADE
) STRICT;
CREATE TRIGGER quote_reuse_input_no_update BEFORE UPDATE ON quote_reuse_input
BEGIN SELECT RAISE(ABORT, 'append-only: quote_reuse_input rows cannot be modified'); END;
CREATE TRIGGER quote_reuse_input_no_delete BEFORE DELETE ON quote_reuse_input
BEGIN SELECT RAISE(ABORT, 'append-only: quote_reuse_input rows cannot be deleted'); END;
