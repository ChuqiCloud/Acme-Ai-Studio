-- P1-04 private media library (PostgreSQL): resumable chunked uploads, immutable uploaded
-- files/media objects, immutable thumbnails and playback proxies. Originals and derivatives
-- are never overwritten in place. Large binary content lives in the media object store
-- (storage_key); the database stores metadata, sizes and checksums only.

-- project_file: allow storage-backed immutable files alongside legacy inline bytes (<= 4 MiB).
ALTER TABLE project_file ALTER COLUMN content DROP NOT NULL;
ALTER TABLE project_file DROP CONSTRAINT project_file_size_matches;
ALTER TABLE project_file ADD COLUMN storage_key text;
ALTER TABLE project_file ADD CONSTRAINT project_file_content_or_storage CHECK ((content IS NULL) <> (storage_key IS NULL));
ALTER TABLE project_file ADD CONSTRAINT project_file_storage_key_shape CHECK (storage_key IS NULL OR length(btrim(storage_key)) > 0);
ALTER TABLE project_file ADD CONSTRAINT project_file_size_matches CHECK (content IS NULL OR byte_size = octet_length(content));

CREATE TABLE upload_session (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  media_kind text NOT NULL CHECK (media_kind IN ('original', 'proxy')),
  content_type text NOT NULL CHECK (length(btrim(content_type)) > 0),
  byte_size integer NOT NULL CHECK (byte_size > 0),
  chunk_size integer NOT NULL CHECK (chunk_size > 0),
  total_chunks integer NOT NULL CHECK (total_chunks > 0),
  checksum text CHECK (checksum IS NULL OR length(checksum) = 64),
  status text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed', 'aborted')),
  file_id text REFERENCES project_file (id) ON DELETE CASCADE,
  media_object_id text REFERENCES media_object (id) ON DELETE CASCADE,
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CONSTRAINT upload_session_completed_shape CHECK ((status = 'completed') = (file_id IS NOT NULL)),
  CONSTRAINT upload_session_media_shape CHECK ((status = 'completed') = (media_object_id IS NOT NULL)),
  CONSTRAINT upload_session_completed_at_shape CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
  CONSTRAINT upload_session_id_project_unique UNIQUE (id, project_id)
);
CREATE INDEX upload_session_project_idx ON upload_session (project_id);

CREATE TABLE upload_part (
  upload_id text NOT NULL REFERENCES upload_session (id) ON DELETE CASCADE,
  part_no integer NOT NULL CHECK (part_no > 0),
  byte_size integer NOT NULL CHECK (byte_size > 0),
  checksum text NOT NULL CHECK (length(checksum) = 64),
  storage_key text NOT NULL CHECK (length(btrim(storage_key)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (upload_id, part_no)
);

CREATE TABLE media_derivative (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  media_object_id text NOT NULL REFERENCES media_object (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('thumbnail', 'playback_proxy')),
  content_type text NOT NULL CHECK (length(btrim(content_type)) > 0),
  byte_size integer NOT NULL CHECK (byte_size > 0),
  checksum text NOT NULL CHECK (length(checksum) = 64),
  storage_key text NOT NULL CHECK (length(btrim(storage_key)) > 0),
  width integer CHECK (width IS NULL OR width > 0),
  height integer CHECK (height IS NULL OR height > 0),
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT media_derivative_kind_unique UNIQUE (media_object_id, kind)
);
CREATE INDEX media_derivative_project_idx ON media_derivative (project_id);

CREATE TRIGGER upload_part_no_update BEFORE UPDATE ON upload_part FOR EACH ROW EXECUTE FUNCTION content_immutable_guard();
CREATE TRIGGER media_derivative_no_update BEFORE UPDATE ON media_derivative FOR EACH ROW EXECUTE FUNCTION content_immutable_guard();
