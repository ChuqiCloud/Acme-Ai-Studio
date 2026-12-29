-- P3-04 image generation (SQLite mirror). Same columns and guards as the PostgreSQL migration.

CREATE TABLE image_generation (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  operation TEXT NOT NULL CHECK (operation IN ('image.generate', 'image.reference')),
  prompt TEXT NOT NULL CHECK (length(trim(prompt)) > 0),
  negative_prompt TEXT NOT NULL DEFAULT '',
  params TEXT NOT NULL DEFAULT '{}',
  reference_ids TEXT NOT NULL DEFAULT '[]',
  base_media_object_id TEXT REFERENCES media_object (id) ON DELETE SET NULL,
  candidate_count INTEGER NOT NULL CHECK (candidate_count >= 1 AND candidate_count <= 8),
  route_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  model_version TEXT NOT NULL,
  region TEXT NOT NULL,
  zone TEXT NOT NULL CHECK (zone IN ('internal', 'external')),
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'succeeded', 'partial', 'failed')),
  error_code TEXT,
  error_message TEXT,
  actor_user_id TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  started_at TEXT,
  completed_at TEXT
) STRICT;
CREATE INDEX image_generation_project_idx ON image_generation (project_id, created_at, id);

CREATE TABLE image_candidate (
  id TEXT NOT NULL PRIMARY KEY,
  generation_id TEXT NOT NULL REFERENCES image_generation (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  candidate_index INTEGER NOT NULL CHECK (candidate_index >= 0),
  job_id TEXT REFERENCES job (id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed')),
  media_object_id TEXT REFERENCES media_object (id) ON DELETE SET NULL,
  file_id TEXT REFERENCES project_file (id) ON DELETE SET NULL,
  checksum TEXT,
  content_type TEXT,
  byte_size INTEGER CHECK (byte_size IS NULL OR byte_size >= 0),
  width INTEGER,
  height INTEGER,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  completed_at TEXT,
  CONSTRAINT image_candidate_gen_index_unique UNIQUE (generation_id, candidate_index),
  CONSTRAINT image_candidate_ready_shape CHECK ((status = 'ready') = (media_object_id IS NOT NULL))
) STRICT;
CREATE INDEX image_candidate_project_idx ON image_candidate (project_id, generation_id);
CREATE UNIQUE INDEX image_candidate_job_unique ON image_candidate (job_id) WHERE job_id IS NOT NULL;

CREATE TRIGGER image_generation_identity_guard BEFORE UPDATE ON image_generation
WHEN NEW.operation IS NOT OLD.operation
  OR NEW.prompt IS NOT OLD.prompt
  OR NEW.negative_prompt IS NOT OLD.negative_prompt
  OR NEW.params IS NOT OLD.params
  OR NEW.reference_ids IS NOT OLD.reference_ids
  OR NEW.base_media_object_id IS NOT OLD.base_media_object_id
  OR NEW.candidate_count IS NOT OLD.candidate_count
  OR NEW.route_id IS NOT OLD.route_id
  OR NEW.channel_id IS NOT OLD.channel_id
  OR NEW.model_id IS NOT OLD.model_id
  OR NEW.model_version IS NOT OLD.model_version
  OR NEW.region IS NOT OLD.region
  OR NEW.zone IS NOT OLD.zone
  OR NEW.request_hash IS NOT OLD.request_hash
BEGIN
  SELECT RAISE(ABORT, 'immutable: an image generation request cannot be rewritten');
END;

CREATE TRIGGER image_candidate_terminal_guard BEFORE UPDATE ON image_candidate
WHEN OLD.status = 'ready' AND (NEW.status IS NOT OLD.status OR NEW.media_object_id IS NOT OLD.media_object_id OR NEW.file_id IS NOT OLD.file_id OR NEW.checksum IS NOT OLD.checksum)
BEGIN
  SELECT RAISE(ABORT, 'immutable: a ready image candidate cannot change');
END;
