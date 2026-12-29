-- P3-09 rendering: render snapshots, output files and render reports (PostgreSQL).
-- A render freezes the cut revision it was made from (revision id + JSON snapshot of clips and
-- cues), records the exact ffmpeg plan and settings, then stores one immutable output file with
-- its SHA-256 checksum and a probe report read back from the produced media. A project package
-- is recorded as a second output kind (zip with manifest.json, srt, project.json and media files
-- referenced by relative path), so a clean instance can re-open the project and verify it.

CREATE TABLE render_snapshot (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  cut_revision_id text REFERENCES cut_revision (id) ON DELETE SET NULL,
  cut_revision_no integer NOT NULL CHECK (cut_revision_no > 0),
  kind text NOT NULL CHECK (kind IN ('review', 'delivery')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'succeeded', 'failed')),
  format text NOT NULL DEFAULT 'mp4' CHECK (format IN ('mp4', 'package')),
  fps_num integer NOT NULL CHECK (fps_num > 0),
  fps_den integer NOT NULL CHECK (fps_den > 0),
  width integer NOT NULL CHECK (width > 0),
  height integer NOT NULL CHECK (height > 0),
  total_frames integer NOT NULL CHECK (total_frames >= 0),
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  burn_subtitles boolean NOT NULL DEFAULT true,
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  error_code text,
  error_message text,
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  completed_at timestamptz
);
CREATE INDEX render_snapshot_project_idx ON render_snapshot (project_id, created_at DESC, id DESC);

CREATE TABLE render_output (
  id text NOT NULL PRIMARY KEY,
  render_id text NOT NULL REFERENCES render_snapshot (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('mp4', 'srt', 'manifest_json', 'project_json', 'package')),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  content_type text NOT NULL CHECK (length(btrim(content_type)) > 0),
  storage_key text NOT NULL,
  byte_size integer NOT NULL CHECK (byte_size > 0),
  checksum text NOT NULL CHECK (length(checksum) = 64),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT render_output_checksum_shape CHECK (length(checksum) = 64)
);
CREATE INDEX render_output_render_idx ON render_output (render_id, kind);

CREATE TABLE render_report (
  id text NOT NULL PRIMARY KEY,
  render_id text NOT NULL REFERENCES render_snapshot (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('passed', 'warning', 'failed')),
  probed_frames integer NOT NULL CHECK (probed_frames >= 0),
  probed_duration_ms integer NOT NULL CHECK (probed_duration_ms >= 0),
  expected_frames integer NOT NULL CHECK (expected_frames >= 0),
  expected_duration_ms integer NOT NULL CHECK (expected_duration_ms >= 0),
  has_audio boolean NOT NULL DEFAULT false,
  width integer NOT NULL CHECK (width > 0),
  height integer NOT NULL CHECK (height > 0),
  fps_num integer NOT NULL CHECK (fps_num > 0),
  fps_den integer NOT NULL CHECK (fps_den > 0),
  checksum text NOT NULL CHECK (length(checksum) = 64),
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT render_report_render_unique UNIQUE (render_id)
);
CREATE INDEX render_report_project_idx ON render_report (project_id, created_at DESC);

CREATE FUNCTION render_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % rows cannot be modified', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION render_no_delete() RETURNS trigger AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'append-only: DELETE is not allowed on render rows' USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER render_output_no_update BEFORE UPDATE ON render_output FOR EACH ROW EXECUTE FUNCTION render_append_only();
CREATE TRIGGER render_output_no_delete BEFORE DELETE ON render_output FOR EACH ROW EXECUTE FUNCTION render_no_delete();
CREATE TRIGGER render_output_no_truncate BEFORE TRUNCATE ON render_output FOR EACH STATEMENT EXECUTE FUNCTION render_append_only();
CREATE TRIGGER render_report_no_update BEFORE UPDATE ON render_report FOR EACH ROW EXECUTE FUNCTION render_append_only();
CREATE TRIGGER render_report_no_delete BEFORE DELETE ON render_report FOR EACH ROW EXECUTE FUNCTION render_no_delete();
CREATE TRIGGER render_report_no_truncate BEFORE TRUNCATE ON render_report FOR EACH STATEMENT EXECUTE FUNCTION render_append_only();
