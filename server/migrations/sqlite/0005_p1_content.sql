-- P1-03 content model (SQLite mirror of migrations/0005_p1_content.sql). STRICT tables;
-- revisions and media bytes are immutable (no in-place UPDATE / REPLACE).

CREATE TABLE episode (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  episode_no INTEGER NOT NULL CHECK (episode_no > 0),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT episode_project_no_unique UNIQUE (project_id, episode_no),
  CONSTRAINT episode_id_project_unique UNIQUE (id, project_id)
) STRICT;
CREATE INDEX episode_project_idx ON episode (project_id);

CREATE TABLE scene (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  episode_id TEXT NOT NULL,
  scene_no INTEGER NOT NULL CHECK (scene_no > 0),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  location TEXT NOT NULL DEFAULT '',
  time_of_day TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT scene_episode_same_project FOREIGN KEY (episode_id, project_id) REFERENCES episode (id, project_id) ON DELETE CASCADE,
  CONSTRAINT scene_episode_no_unique UNIQUE (episode_id, scene_no),
  CONSTRAINT scene_id_project_unique UNIQUE (id, project_id)
) STRICT;
CREATE INDEX scene_project_idx ON scene (project_id);

CREATE TABLE script_revision (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  episode_id TEXT NOT NULL,
  revision_no INTEGER NOT NULL CHECK (revision_no > 0),
  parent_revision_id TEXT REFERENCES script_revision (id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT script_revision_episode_same_project FOREIGN KEY (episode_id, project_id) REFERENCES episode (id, project_id) ON DELETE CASCADE,
  CONSTRAINT script_revision_episode_no_unique UNIQUE (episode_id, revision_no),
  CONSTRAINT script_revision_id_project_unique UNIQUE (id, project_id)
) STRICT;
CREATE INDEX script_revision_project_idx ON script_revision (project_id);

CREATE TABLE script_paragraph (
  revision_id TEXT NOT NULL REFERENCES script_revision (id) ON DELETE CASCADE,
  paragraph_id TEXT NOT NULL CHECK (length(trim(paragraph_id)) > 0),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  text TEXT NOT NULL,
  text_hash TEXT NOT NULL CHECK (length(text_hash) = 64),
  PRIMARY KEY (revision_id, paragraph_id),
  CONSTRAINT script_paragraph_ordinal_unique UNIQUE (revision_id, ordinal)
) STRICT;

CREATE TABLE asset (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('character', 'costume', 'scene', 'prop')),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  description TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT asset_id_project_unique UNIQUE (id, project_id)
) STRICT;
CREATE INDEX asset_project_idx ON asset (project_id);

CREATE TABLE asset_revision (
  id TEXT NOT NULL PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES asset (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  revision_no INTEGER NOT NULL CHECK (revision_no > 0),
  label TEXT NOT NULL CHECK (length(trim(label)) > 0),
  description TEXT NOT NULL DEFAULT '',
  attributes TEXT NOT NULL DEFAULT '{}',
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT asset_revision_asset_no_unique UNIQUE (asset_id, revision_no),
  CONSTRAINT asset_revision_id_project_unique UNIQUE (id, project_id)
) STRICT;
CREATE INDEX asset_revision_project_idx ON asset_revision (project_id);

CREATE TABLE media_object (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  file_id TEXT NOT NULL REFERENCES project_file (id) ON DELETE CASCADE,
  media_kind TEXT NOT NULL CHECK (media_kind IN ('original', 'proxy')),
  kind TEXT NOT NULL CHECK (kind IN ('image', 'video', 'audio', 'document')),
  content_type TEXT NOT NULL CHECK (length(trim(content_type)) > 0),
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  checksum TEXT NOT NULL CHECK (length(checksum) = 64),
  width INTEGER CHECK (width IS NULL OR width > 0),
  height INTEGER CHECK (height IS NULL OR height > 0),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  frame_rate_num INTEGER CHECK (frame_rate_num IS NULL OR frame_rate_num > 0),
  frame_rate_den INTEGER CHECK (frame_rate_den IS NULL OR frame_rate_den > 0),
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT media_object_file_unique UNIQUE (file_id),
  CONSTRAINT media_object_frame_rate_shape CHECK ((frame_rate_num IS NULL) = (frame_rate_den IS NULL))
) STRICT;
CREATE INDEX media_object_project_idx ON media_object (project_id);

CREATE TABLE asset_revision_media (
  asset_revision_id TEXT NOT NULL REFERENCES asset_revision (id) ON DELETE CASCADE,
  media_object_id TEXT NOT NULL REFERENCES media_object (id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'reference' CHECK (role IN ('original', 'reference', 'proxy')),
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  PRIMARY KEY (asset_revision_id, media_object_id, role)
) STRICT;
CREATE INDEX asset_revision_media_media_idx ON asset_revision_media (media_object_id);

ALTER TABLE shot ADD COLUMN episode_id TEXT REFERENCES episode (id) ON DELETE SET NULL;
ALTER TABLE shot ADD COLUMN scene_id TEXT REFERENCES scene (id) ON DELETE SET NULL;
ALTER TABLE shot ADD COLUMN lock_version INTEGER NOT NULL DEFAULT 1 CHECK (lock_version > 0);
ALTER TABLE shot ADD COLUMN updated_by TEXT REFERENCES app_user (id) ON DELETE SET NULL;

CREATE TABLE shot_revision (
  id TEXT NOT NULL PRIMARY KEY,
  shot_id TEXT NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  revision_no INTEGER NOT NULL CHECK (revision_no > 0),
  snapshot TEXT NOT NULL DEFAULT '{}',
  changed_fields TEXT NOT NULL DEFAULT '[]',
  change_summary TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT shot_revision_shot_no_unique UNIQUE (shot_id, revision_no)
) STRICT;
CREATE INDEX shot_revision_shot_idx ON shot_revision (shot_id);

CREATE TABLE shot_source_span (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id TEXT NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  revision_id TEXT NOT NULL,
  paragraph_id TEXT NOT NULL,
  start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
  end_offset INTEGER NOT NULL,
  excerpt TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT shot_source_span_range CHECK (end_offset > start_offset),
  CONSTRAINT shot_source_span_paragraph FOREIGN KEY (revision_id, paragraph_id) REFERENCES script_paragraph (revision_id, paragraph_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX shot_source_span_shot_idx ON shot_source_span (shot_id);
CREATE INDEX shot_source_span_paragraph_idx ON shot_source_span (revision_id, paragraph_id);

CREATE TABLE shot_binding (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id TEXT NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('character', 'costume', 'scene', 'prop')),
  asset_revision_id TEXT NOT NULL REFERENCES asset_revision (id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT shot_binding_order_unique UNIQUE (shot_id, role, sort_order)
) STRICT;
CREATE INDEX shot_binding_revision_idx ON shot_binding (asset_revision_id);
CREATE INDEX shot_binding_project_idx ON shot_binding (project_id);

CREATE TRIGGER project_file_no_update BEFORE UPDATE ON project_file
BEGIN
  SELECT RAISE(ABORT, 'immutable: project_file rows cannot be modified');
END;
CREATE TRIGGER project_file_no_replace BEFORE INSERT ON project_file
WHEN EXISTS (SELECT 1 FROM project_file WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'immutable: project_file rows cannot be replaced');
END;

CREATE TRIGGER script_revision_no_update BEFORE UPDATE ON script_revision
BEGIN
  SELECT RAISE(ABORT, 'immutable: script_revision rows cannot be modified');
END;
CREATE TRIGGER script_revision_no_replace BEFORE INSERT ON script_revision
WHEN EXISTS (SELECT 1 FROM script_revision WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'immutable: script_revision rows cannot be replaced');
END;

CREATE TRIGGER script_paragraph_no_update BEFORE UPDATE ON script_paragraph
BEGIN
  SELECT RAISE(ABORT, 'immutable: script_paragraph rows cannot be modified');
END;

CREATE TRIGGER shot_identity_stable BEFORE UPDATE ON shot
WHEN NEW.id <> OLD.id OR NEW.project_id <> OLD.project_id OR NEW.shot_no <> OLD.shot_no
BEGIN
  SELECT RAISE(ABORT, 'shot identity is stable: id, project_id and shot_no cannot change');
END;

CREATE TRIGGER shot_revision_no_update BEFORE UPDATE ON shot_revision
BEGIN
  SELECT RAISE(ABORT, 'immutable: shot_revision rows cannot be modified');
END;
CREATE TRIGGER shot_revision_no_replace BEFORE INSERT ON shot_revision
WHEN EXISTS (SELECT 1 FROM shot_revision WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'immutable: shot_revision rows cannot be replaced');
END;

CREATE TRIGGER asset_revision_no_update BEFORE UPDATE ON asset_revision
BEGIN
  SELECT RAISE(ABORT, 'immutable: asset_revision rows cannot be modified');
END;
CREATE TRIGGER asset_revision_no_replace BEFORE INSERT ON asset_revision
WHEN EXISTS (SELECT 1 FROM asset_revision WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'immutable: asset_revision rows cannot be replaced');
END;

CREATE TRIGGER media_object_no_update BEFORE UPDATE ON media_object
BEGIN
  SELECT RAISE(ABORT, 'immutable: media_object rows cannot be modified');
END;
CREATE TRIGGER media_object_no_replace BEFORE INSERT ON media_object
WHEN EXISTS (SELECT 1 FROM media_object WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'immutable: media_object rows cannot be replaced');
END;
