-- P3-11 skill execution (SQLite mirror): per-output job mapping and artifact lineage.

CREATE TABLE batch_node_job (
  batch_id TEXT NOT NULL,
  node_key TEXT NOT NULL,
  unit_index INTEGER NOT NULL CHECK (unit_index >= 0),
  job_id TEXT NOT NULL REFERENCES job (id) ON DELETE CASCADE,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'succeeded', 'failed', 'blocked')),
  result_ref TEXT,
  result_checksum TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (batch_id, node_key, unit_index),
  CONSTRAINT batch_node_job_job_unique UNIQUE (job_id),
  CONSTRAINT batch_node_job_node_fk FOREIGN KEY (batch_id, node_key) REFERENCES batch_node (batch_id, node_key) ON DELETE CASCADE
) STRICT;
CREATE INDEX batch_node_job_job_idx ON batch_node_job (job_id);

CREATE TABLE artifact_lineage (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  batch_id TEXT NOT NULL,
  node_key TEXT NOT NULL,
  output_slot TEXT NOT NULL,
  output_index INTEGER NOT NULL CHECK (output_index >= 0),
  unit_index INTEGER NOT NULL CHECK (unit_index >= 0),
  job_id TEXT NOT NULL,
  media_object_id TEXT REFERENCES media_object (id) ON DELETE SET NULL,
  file_id TEXT REFERENCES project_file (id) ON DELETE SET NULL,
  checksum TEXT NOT NULL CHECK (length(checksum) = 64),
  content_type TEXT NOT NULL,
  inputs TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(inputs) AND json_type(inputs) = 'array'),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT artifact_lineage_job_unique UNIQUE (job_id)
) STRICT;
CREATE INDEX artifact_lineage_batch_idx ON artifact_lineage (batch_id, node_key, unit_index);
CREATE INDEX artifact_lineage_project_idx ON artifact_lineage (project_id, created_at DESC);

CREATE TRIGGER artifact_lineage_no_update BEFORE UPDATE ON artifact_lineage
BEGIN SELECT RAISE(ABORT, 'append-only: UPDATE is not allowed on artifact_lineage'); END;
CREATE TRIGGER artifact_lineage_no_delete BEFORE DELETE ON artifact_lineage
BEGIN SELECT RAISE(ABORT, 'append-only: DELETE is not allowed on artifact_lineage'); END;

CREATE TABLE skill_preset_revision (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  base_preset TEXT,
  version INTEGER NOT NULL CHECK (version > 0),
  package_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(package_ids) AND json_type(package_ids) = 'array'),
  overrides TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(overrides) AND json_type(overrides) = 'object'),
  params TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(params) AND json_type(params) = 'object'),
  scope TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(scope) AND json_type(scope) = 'object'),
  locked_assets TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(locked_assets) AND json_type(locked_assets) = 'array'),
  stop_point TEXT,
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT skill_preset_revision_name_version_unique UNIQUE (project_id, name, version)
) STRICT;
CREATE INDEX skill_preset_revision_project_idx ON skill_preset_revision (project_id, created_at DESC);
CREATE TRIGGER skill_preset_revision_no_update BEFORE UPDATE ON skill_preset_revision
BEGIN SELECT RAISE(ABORT, 'append-only: UPDATE is not allowed on skill_preset_revision'); END;
CREATE TRIGGER skill_preset_revision_no_delete BEFORE DELETE ON skill_preset_revision
BEGIN SELECT RAISE(ABORT, 'append-only: DELETE is not allowed on skill_preset_revision'); END;
