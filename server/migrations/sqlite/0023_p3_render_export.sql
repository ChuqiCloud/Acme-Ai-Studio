-- P3-09 rendering (SQLite mirror): render snapshots, immutable outputs and reports.

CREATE TABLE render_snapshot (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  cut_revision_id TEXT REFERENCES cut_revision (id) ON DELETE SET NULL,
  cut_revision_no INTEGER NOT NULL CHECK (cut_revision_no > 0),
  kind TEXT NOT NULL CHECK (kind IN ('review', 'delivery')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'succeeded', 'failed')),
  format TEXT NOT NULL DEFAULT 'mp4' CHECK (format IN ('mp4', 'package')),
  fps_num INTEGER NOT NULL CHECK (fps_num > 0),
  fps_den INTEGER NOT NULL CHECK (fps_den > 0),
  width INTEGER NOT NULL CHECK (width > 0),
  height INTEGER NOT NULL CHECK (height > 0),
  total_frames INTEGER NOT NULL CHECK (total_frames >= 0),
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  burn_subtitles INTEGER NOT NULL DEFAULT 1 CHECK (burn_subtitles IN (0, 1)),
  snapshot TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(snapshot) AND json_type(snapshot) = 'object'),
  error_code TEXT,
  error_message TEXT,
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  started_at TEXT,
  completed_at TEXT
) STRICT;
CREATE INDEX render_snapshot_project_idx ON render_snapshot (project_id, created_at DESC, id DESC);

CREATE TABLE render_output (
  id TEXT NOT NULL PRIMARY KEY,
  render_id TEXT NOT NULL REFERENCES render_snapshot (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('mp4', 'srt', 'manifest_json', 'project_json', 'package')),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  content_type TEXT NOT NULL CHECK (length(trim(content_type)) > 0),
  storage_key TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  checksum TEXT NOT NULL CHECK (length(checksum) = 64),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX render_output_render_idx ON render_output (render_id, kind);

CREATE TABLE render_report (
  id TEXT NOT NULL PRIMARY KEY,
  render_id TEXT NOT NULL REFERENCES render_snapshot (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('passed', 'warning', 'failed')),
  probed_frames INTEGER NOT NULL CHECK (probed_frames >= 0),
  probed_duration_ms INTEGER NOT NULL CHECK (probed_duration_ms >= 0),
  expected_frames INTEGER NOT NULL CHECK (expected_frames >= 0),
  expected_duration_ms INTEGER NOT NULL CHECK (expected_duration_ms >= 0),
  has_audio INTEGER NOT NULL DEFAULT 0 CHECK (has_audio IN (0, 1)),
  width INTEGER NOT NULL CHECK (width > 0),
  height INTEGER NOT NULL CHECK (height > 0),
  fps_num INTEGER NOT NULL CHECK (fps_num > 0),
  fps_den INTEGER NOT NULL CHECK (fps_den > 0),
  checksum TEXT NOT NULL CHECK (length(checksum) = 64),
  details TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details) AND json_type(details) = 'object'),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT render_report_render_unique UNIQUE (render_id)
) STRICT;
CREATE INDEX render_report_project_idx ON render_report (project_id, created_at DESC);

CREATE TRIGGER render_output_no_update BEFORE UPDATE ON render_output
BEGIN
  SELECT RAISE(ABORT, 'append-only: render_output rows cannot be modified');
END;
CREATE TRIGGER render_output_no_delete BEFORE DELETE ON render_output
WHEN EXISTS (SELECT 1 FROM render_snapshot WHERE id = OLD.render_id) AND EXISTS (SELECT 1 FROM project WHERE id = OLD.project_id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: render_output rows cannot be deleted');
END;
CREATE TRIGGER render_output_no_replace BEFORE INSERT ON render_output
WHEN EXISTS (SELECT 1 FROM render_output WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: render_output rows cannot be replaced');
END;
CREATE TRIGGER render_report_no_update BEFORE UPDATE ON render_report
BEGIN
  SELECT RAISE(ABORT, 'append-only: render_report rows cannot be modified');
END;
CREATE TRIGGER render_report_no_delete BEFORE DELETE ON render_report
WHEN EXISTS (SELECT 1 FROM render_snapshot WHERE id = OLD.render_id) AND EXISTS (SELECT 1 FROM project WHERE id = OLD.project_id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: render_report rows cannot be deleted');
END;
CREATE TRIGGER render_report_no_replace BEFORE INSERT ON render_report
WHEN EXISTS (SELECT 1 FROM render_report WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: render_report rows cannot be replaced');
END;
