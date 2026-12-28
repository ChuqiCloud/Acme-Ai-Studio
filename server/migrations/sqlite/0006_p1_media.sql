-- P1-04 private media library (SQLite mirror of migrations/0006_p1_media.sql). STRICT tables;
-- large binary content lives in the media object store (storage_key) and the database keeps
-- metadata only. Uploaded parts and derivatives are immutable. The rebuild of project_file
-- keeps existing inline rows; deferred foreign keys allow dropping the old table in place.

PRAGMA defer_foreign_keys = ON;

CREATE TABLE project_file_new (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  media_kind TEXT NOT NULL CHECK (media_kind IN ('original', 'proxy')),
  content_type TEXT NOT NULL CHECK (length(trim(content_type)) > 0),
  content BLOB,
  storage_key TEXT,
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  checksum TEXT NOT NULL CHECK (length(checksum) = 64),
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT project_file_content_or_storage CHECK ((content IS NULL) <> (storage_key IS NULL)),
  CONSTRAINT project_file_storage_key_shape CHECK (storage_key IS NULL OR length(trim(storage_key)) > 0),
  CONSTRAINT project_file_size_matches CHECK (content IS NULL OR byte_size = length(content))
) STRICT;
INSERT INTO project_file_new (id, project_id, name, media_kind, content_type, content, storage_key, byte_size, checksum, created_by, created_at)
  SELECT id, project_id, name, media_kind, content_type, content, NULL, byte_size, checksum, created_by, created_at FROM project_file;
DROP TABLE project_file;
ALTER TABLE project_file_new RENAME TO project_file;
CREATE INDEX project_file_project_idx ON project_file (project_id);

CREATE TRIGGER project_file_no_update BEFORE UPDATE ON project_file
BEGIN
  SELECT RAISE(ABORT, 'immutable: project_file rows cannot be modified');
END;
CREATE TRIGGER project_file_no_replace BEFORE INSERT ON project_file
WHEN EXISTS (SELECT 1 FROM project_file WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'immutable: project_file rows cannot be replaced');
END;

CREATE TABLE upload_session (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  media_kind TEXT NOT NULL CHECK (media_kind IN ('original', 'proxy')),
  content_type TEXT NOT NULL CHECK (length(trim(content_type)) > 0),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  chunk_size INTEGER NOT NULL CHECK (chunk_size > 0),
  total_chunks INTEGER NOT NULL CHECK (total_chunks > 0),
  checksum TEXT CHECK (checksum IS NULL OR length(checksum) = 64),
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed', 'aborted')),
  file_id TEXT REFERENCES project_file (id) ON DELETE CASCADE,
  media_object_id TEXT REFERENCES media_object (id) ON DELETE CASCADE,
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  completed_at TEXT,
  CONSTRAINT upload_session_completed_shape CHECK ((status = 'completed') = (file_id IS NOT NULL)),
  CONSTRAINT upload_session_media_shape CHECK ((status = 'completed') = (media_object_id IS NOT NULL)),
  CONSTRAINT upload_session_completed_at_shape CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
  CONSTRAINT upload_session_id_project_unique UNIQUE (id, project_id)
) STRICT;
CREATE INDEX upload_session_project_idx ON upload_session (project_id);

CREATE TABLE upload_part (
  upload_id TEXT NOT NULL REFERENCES upload_session (id) ON DELETE CASCADE,
  part_no INTEGER NOT NULL CHECK (part_no > 0),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  checksum TEXT NOT NULL CHECK (length(checksum) = 64),
  storage_key TEXT NOT NULL CHECK (length(trim(storage_key)) > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (upload_id, part_no)
) STRICT;

CREATE TABLE media_derivative (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  media_object_id TEXT NOT NULL REFERENCES media_object (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('thumbnail', 'playback_proxy')),
  content_type TEXT NOT NULL CHECK (length(trim(content_type)) > 0),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  checksum TEXT NOT NULL CHECK (length(checksum) = 64),
  storage_key TEXT NOT NULL CHECK (length(trim(storage_key)) > 0),
  width INTEGER CHECK (width IS NULL OR width > 0),
  height INTEGER CHECK (height IS NULL OR height > 0),
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT media_derivative_kind_unique UNIQUE (media_object_id, kind)
) STRICT;
CREATE INDEX media_derivative_project_idx ON media_derivative (project_id);

CREATE TRIGGER upload_part_no_update BEFORE UPDATE ON upload_part
BEGIN
  SELECT RAISE(ABORT, 'immutable: upload_part rows cannot be modified');
END;

CREATE TRIGGER media_derivative_no_update BEFORE UPDATE ON media_derivative
BEGIN
  SELECT RAISE(ABORT, 'immutable: media_derivative rows cannot be modified');
END;
CREATE TRIGGER media_derivative_no_replace BEFORE INSERT ON media_derivative
WHEN EXISTS (SELECT 1 FROM media_derivative WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'immutable: media_derivative rows cannot be replaced');
END;
