-- P3-11 skill execution: per-output job mapping and artifact lineage (PostgreSQL).
-- A batch node can produce several outputs (character sheet = 4 views, scene = 2 refs), so one
-- node maps to one job per unit instead of a single job. batch_node.job_id keeps the first job.
-- artifact_lineage records each produced artifact with the input versions it was built from,
-- and is append-only.

CREATE TABLE batch_node_job (
  batch_id text NOT NULL,
  node_key text NOT NULL,
  unit_index integer NOT NULL CHECK (unit_index >= 0),
  job_id text NOT NULL REFERENCES job (id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'succeeded', 'failed', 'blocked')),
  result_ref text,
  result_checksum text,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (batch_id, node_key, unit_index),
  CONSTRAINT batch_node_job_job_unique UNIQUE (job_id),
  CONSTRAINT batch_node_job_node_fk FOREIGN KEY (batch_id, node_key) REFERENCES batch_node (batch_id, node_key) ON DELETE CASCADE
);
CREATE INDEX batch_node_job_job_idx ON batch_node_job (job_id);

CREATE TABLE artifact_lineage (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  batch_id text NOT NULL,
  node_key text NOT NULL,
  output_slot text NOT NULL,
  output_index integer NOT NULL CHECK (output_index >= 0),
  unit_index integer NOT NULL CHECK (unit_index >= 0),
  job_id text NOT NULL,
  media_object_id text REFERENCES media_object (id) ON DELETE SET NULL,
  file_id text REFERENCES project_file (id) ON DELETE SET NULL,
  checksum text NOT NULL CHECK (length(checksum) = 64),
  content_type text NOT NULL,
  inputs jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(inputs) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT artifact_lineage_job_unique UNIQUE (job_id)
);
CREATE INDEX artifact_lineage_batch_idx ON artifact_lineage (batch_id, node_key, unit_index);
CREATE INDEX artifact_lineage_project_idx ON artifact_lineage (project_id, created_at DESC);

CREATE FUNCTION artifact_lineage_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % is not allowed on artifact_lineage', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER artifact_lineage_no_update BEFORE UPDATE ON artifact_lineage FOR EACH ROW EXECUTE FUNCTION artifact_lineage_append_only();
CREATE TRIGGER artifact_lineage_no_delete BEFORE DELETE ON artifact_lineage FOR EACH ROW EXECUTE FUNCTION artifact_lineage_append_only();

CREATE TABLE skill_preset_revision (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(trim(name)) > 0),
  base_preset text,
  version integer NOT NULL CHECK (version > 0),
  package_ids jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(package_ids) = 'array'),
  overrides jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(overrides) = 'object'),
  params jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(params) = 'object'),
  scope jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(scope) = 'object'),
  locked_assets jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(locked_assets) = 'array'),
  stop_point text,
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT skill_preset_revision_name_version_unique UNIQUE (project_id, name, version)
);
CREATE INDEX skill_preset_revision_project_idx ON skill_preset_revision (project_id, created_at DESC);
CREATE FUNCTION skill_preset_revision_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % is not allowed on skill_preset_revision', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER skill_preset_revision_no_update BEFORE UPDATE ON skill_preset_revision FOR EACH ROW EXECUTE FUNCTION skill_preset_revision_append_only();
CREATE TRIGGER skill_preset_revision_no_delete BEFORE DELETE ON skill_preset_revision FOR EACH ROW EXECUTE FUNCTION skill_preset_revision_append_only();
