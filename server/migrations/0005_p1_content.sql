-- P1-03 content model (PostgreSQL): episodes, scenes, immutable script revisions and
-- paragraphs, shot revisions, stable shot numbers, source spans, shot bindings, assets with
-- immutable revisions, and immutable media objects. Revisions and media bytes are never
-- updated in place.

CREATE TABLE episode (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  episode_no integer NOT NULL CHECK (episode_no > 0),
  title text NOT NULL CHECK (length(btrim(title)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT episode_project_no_unique UNIQUE (project_id, episode_no),
  CONSTRAINT episode_id_project_unique UNIQUE (id, project_id)
);
CREATE INDEX episode_project_idx ON episode (project_id);

CREATE TABLE scene (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  episode_id text NOT NULL,
  scene_no integer NOT NULL CHECK (scene_no > 0),
  title text NOT NULL CHECK (length(btrim(title)) > 0),
  location text NOT NULL DEFAULT '',
  time_of_day text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT scene_episode_same_project FOREIGN KEY (episode_id, project_id) REFERENCES episode (id, project_id) ON DELETE CASCADE,
  CONSTRAINT scene_episode_no_unique UNIQUE (episode_id, scene_no),
  CONSTRAINT scene_id_project_unique UNIQUE (id, project_id)
);
CREATE INDEX scene_project_idx ON scene (project_id);

CREATE TABLE script_revision (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  episode_id text NOT NULL,
  revision_no integer NOT NULL CHECK (revision_no > 0),
  parent_revision_id text REFERENCES script_revision (id) ON DELETE CASCADE,
  title text NOT NULL DEFAULT '',
  summary text NOT NULL DEFAULT '',
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT script_revision_episode_same_project FOREIGN KEY (episode_id, project_id) REFERENCES episode (id, project_id) ON DELETE CASCADE,
  CONSTRAINT script_revision_episode_no_unique UNIQUE (episode_id, revision_no),
  CONSTRAINT script_revision_id_project_unique UNIQUE (id, project_id)
);
CREATE INDEX script_revision_project_idx ON script_revision (project_id);

CREATE TABLE script_paragraph (
  revision_id text NOT NULL REFERENCES script_revision (id) ON DELETE CASCADE,
  paragraph_id text NOT NULL CHECK (length(btrim(paragraph_id)) > 0),
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  text text NOT NULL,
  text_hash text NOT NULL CHECK (length(text_hash) = 64),
  PRIMARY KEY (revision_id, paragraph_id),
  CONSTRAINT script_paragraph_ordinal_unique UNIQUE (revision_id, ordinal)
);

CREATE TABLE asset (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('character', 'costume', 'scene', 'prop')),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  description text NOT NULL DEFAULT '',
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT asset_id_project_unique UNIQUE (id, project_id)
);
CREATE INDEX asset_project_idx ON asset (project_id);

CREATE TABLE asset_revision (
  id text NOT NULL PRIMARY KEY,
  asset_id text NOT NULL REFERENCES asset (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  revision_no integer NOT NULL CHECK (revision_no > 0),
  label text NOT NULL CHECK (length(btrim(label)) > 0),
  description text NOT NULL DEFAULT '',
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT asset_revision_asset_no_unique UNIQUE (asset_id, revision_no),
  CONSTRAINT asset_revision_id_project_unique UNIQUE (id, project_id)
);
CREATE INDEX asset_revision_project_idx ON asset_revision (project_id);

CREATE TABLE media_object (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  file_id text NOT NULL REFERENCES project_file (id) ON DELETE CASCADE,
  media_kind text NOT NULL CHECK (media_kind IN ('original', 'proxy')),
  kind text NOT NULL CHECK (kind IN ('image', 'video', 'audio', 'document')),
  content_type text NOT NULL CHECK (length(btrim(content_type)) > 0),
  byte_size integer NOT NULL CHECK (byte_size >= 0),
  checksum text NOT NULL CHECK (length(checksum) = 64),
  width integer CHECK (width IS NULL OR width > 0),
  height integer CHECK (height IS NULL OR height > 0),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  frame_rate_num integer CHECK (frame_rate_num IS NULL OR frame_rate_num > 0),
  frame_rate_den integer CHECK (frame_rate_den IS NULL OR frame_rate_den > 0),
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT media_object_file_unique UNIQUE (file_id),
  CONSTRAINT media_object_frame_rate_shape CHECK ((frame_rate_num IS NULL) = (frame_rate_den IS NULL))
);
CREATE INDEX media_object_project_idx ON media_object (project_id);

CREATE TABLE asset_revision_media (
  asset_revision_id text NOT NULL REFERENCES asset_revision (id) ON DELETE CASCADE,
  media_object_id text NOT NULL REFERENCES media_object (id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'reference' CHECK (role IN ('original', 'reference', 'proxy')),
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  PRIMARY KEY (asset_revision_id, media_object_id, role)
);
CREATE INDEX asset_revision_media_media_idx ON asset_revision_media (media_object_id);

ALTER TABLE shot ADD COLUMN episode_id text REFERENCES episode (id) ON DELETE SET NULL;
ALTER TABLE shot ADD COLUMN scene_id text REFERENCES scene (id) ON DELETE SET NULL;
ALTER TABLE shot ADD COLUMN lock_version integer NOT NULL DEFAULT 1 CHECK (lock_version > 0);
ALTER TABLE shot ADD COLUMN updated_by text REFERENCES app_user (id) ON DELETE SET NULL;

CREATE TABLE shot_revision (
  id text NOT NULL PRIMARY KEY,
  shot_id text NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  revision_no integer NOT NULL CHECK (revision_no > 0),
  snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  changed_fields jsonb NOT NULL DEFAULT '[]'::jsonb,
  change_summary text NOT NULL DEFAULT '',
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shot_revision_shot_no_unique UNIQUE (shot_id, revision_no)
);
CREATE INDEX shot_revision_shot_idx ON shot_revision (shot_id);

CREATE TABLE shot_source_span (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id text NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  revision_id text NOT NULL,
  paragraph_id text NOT NULL,
  start_offset integer NOT NULL CHECK (start_offset >= 0),
  end_offset integer NOT NULL,
  excerpt text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shot_source_span_range CHECK (end_offset > start_offset),
  CONSTRAINT shot_source_span_paragraph FOREIGN KEY (revision_id, paragraph_id) REFERENCES script_paragraph (revision_id, paragraph_id) ON DELETE CASCADE
);
CREATE INDEX shot_source_span_shot_idx ON shot_source_span (shot_id);
CREATE INDEX shot_source_span_paragraph_idx ON shot_source_span (revision_id, paragraph_id);

CREATE TABLE shot_binding (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id text NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('character', 'costume', 'scene', 'prop')),
  asset_revision_id text NOT NULL REFERENCES asset_revision (id) ON DELETE CASCADE,
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shot_binding_order_unique UNIQUE (shot_id, role, sort_order)
);
CREATE INDEX shot_binding_revision_idx ON shot_binding (asset_revision_id);
CREATE INDEX shot_binding_project_idx ON shot_binding (project_id);

CREATE FUNCTION content_immutable_guard() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'immutable: % rows cannot be modified', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER project_file_no_update BEFORE UPDATE ON project_file FOR EACH ROW EXECUTE FUNCTION content_immutable_guard();
CREATE TRIGGER script_revision_no_update BEFORE UPDATE ON script_revision FOR EACH ROW EXECUTE FUNCTION content_immutable_guard();
CREATE TRIGGER script_paragraph_no_update BEFORE UPDATE ON script_paragraph FOR EACH ROW EXECUTE FUNCTION content_immutable_guard();
CREATE TRIGGER shot_revision_no_update BEFORE UPDATE ON shot_revision FOR EACH ROW EXECUTE FUNCTION content_immutable_guard();
CREATE TRIGGER asset_revision_no_update BEFORE UPDATE ON asset_revision FOR EACH ROW EXECUTE FUNCTION content_immutable_guard();
CREATE TRIGGER media_object_no_update BEFORE UPDATE ON media_object FOR EACH ROW EXECUTE FUNCTION content_immutable_guard();

CREATE FUNCTION shot_identity_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.project_id <> OLD.project_id OR NEW.shot_no <> OLD.shot_no THEN
    RAISE EXCEPTION 'shot identity is stable: id, project_id and shot_no cannot change' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER shot_identity_stable BEFORE UPDATE ON shot FOR EACH ROW EXECUTE FUNCTION shot_identity_guard();
