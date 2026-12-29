-- P3-04 image generation: text-to-image and image-to-image adapter requests, candidates and
-- immutable recovered files. A generation freezes its operation, prompt, parameters, ordered
-- references and resolved route. Each candidate is a separate appended row; a failed candidate
-- never touches the referenced original media object.

CREATE TABLE image_generation (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  operation text NOT NULL CHECK (operation IN ('image.generate', 'image.reference')),
  prompt text NOT NULL CHECK (length(btrim(prompt)) > 0),
  negative_prompt text NOT NULL DEFAULT '',
  params jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(params) = 'object'),
  reference_ids jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(reference_ids) = 'array'),
  base_media_object_id text REFERENCES media_object (id) ON DELETE SET NULL,
  candidate_count integer NOT NULL CHECK (candidate_count >= 1 AND candidate_count <= 8),
  route_id text NOT NULL,
  channel_id text NOT NULL,
  model_id text NOT NULL,
  model_version text NOT NULL,
  region text NOT NULL,
  zone text NOT NULL CHECK (zone IN ('internal', 'external')),
  request_hash text NOT NULL CHECK (length(request_hash) = 64),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'succeeded', 'partial', 'failed')),
  error_code text,
  error_message text,
  actor_user_id text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  completed_at timestamptz
);
CREATE INDEX image_generation_project_idx ON image_generation (project_id, created_at DESC, id DESC);

CREATE TABLE image_candidate (
  id text NOT NULL PRIMARY KEY,
  generation_id text NOT NULL REFERENCES image_generation (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  candidate_index integer NOT NULL CHECK (candidate_index >= 0),
  job_id text REFERENCES job (id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed')),
  media_object_id text REFERENCES media_object (id) ON DELETE SET NULL,
  file_id text REFERENCES project_file (id) ON DELETE SET NULL,
  checksum text CHECK (checksum IS NULL OR length(checksum) = 64),
  content_type text,
  byte_size integer CHECK (byte_size IS NULL OR byte_size >= 0),
  width integer CHECK (width IS NULL OR width > 0),
  height integer CHECK (height IS NULL OR height > 0),
  error_code text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CONSTRAINT image_candidate_gen_index_unique UNIQUE (generation_id, candidate_index),
  CONSTRAINT image_candidate_ready_shape CHECK ((status = 'ready') = (media_object_id IS NOT NULL))
);
CREATE INDEX image_candidate_project_idx ON image_candidate (project_id, generation_id);
CREATE UNIQUE INDEX image_candidate_job_unique ON image_candidate (job_id) WHERE job_id IS NOT NULL;

CREATE FUNCTION image_generation_identity_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.operation IS DISTINCT FROM OLD.operation
     OR NEW.prompt IS DISTINCT FROM OLD.prompt
     OR NEW.negative_prompt IS DISTINCT FROM OLD.negative_prompt
     OR NEW.params IS DISTINCT FROM OLD.params
     OR NEW.reference_ids IS DISTINCT FROM OLD.reference_ids
     OR NEW.base_media_object_id IS DISTINCT FROM OLD.base_media_object_id
     OR NEW.candidate_count IS DISTINCT FROM OLD.candidate_count
     OR NEW.route_id IS DISTINCT FROM OLD.route_id
     OR NEW.channel_id IS DISTINCT FROM OLD.channel_id
     OR NEW.model_id IS DISTINCT FROM OLD.model_id
     OR NEW.model_version IS DISTINCT FROM OLD.model_version
     OR NEW.region IS DISTINCT FROM OLD.region
     OR NEW.zone IS DISTINCT FROM OLD.zone
     OR NEW.request_hash IS DISTINCT FROM OLD.request_hash THEN
    RAISE EXCEPTION 'immutable: an image generation request cannot be rewritten' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER image_generation_identity_guard BEFORE UPDATE ON image_generation FOR EACH ROW EXECUTE FUNCTION image_generation_identity_guard();

CREATE FUNCTION image_candidate_terminal_guard() RETURNS trigger AS $$
BEGIN
  IF OLD.status = 'ready' AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.media_object_id IS DISTINCT FROM OLD.media_object_id OR NEW.file_id IS DISTINCT FROM OLD.file_id OR NEW.checksum IS DISTINCT FROM OLD.checksum) THEN
    RAISE EXCEPTION 'immutable: a ready image candidate cannot change' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER image_candidate_terminal_guard BEFORE UPDATE ON image_candidate FOR EACH ROW EXECUTE FUNCTION image_candidate_terminal_guard();
