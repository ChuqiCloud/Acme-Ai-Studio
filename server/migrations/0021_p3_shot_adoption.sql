-- P3-07 professional mode: shot-linked generations and append-only adoption pointer (PostgreSQL).
-- A generation may be linked to one shot (shot_generation); adopting a ready candidate appends a
-- new row to shot_adoption. The latest row per shot is the edit pointer; adopting only moves the
-- pointer and never rewrites a candidate, an earlier adoption or the cut history.

CREATE TABLE shot_generation (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id text NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  generation_id text NOT NULL REFERENCES image_generation (id) ON DELETE CASCADE,
  sequence integer NOT NULL CHECK (sequence > 0),
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shot_generation_generation_unique UNIQUE (generation_id),
  CONSTRAINT shot_generation_shot_seq_unique UNIQUE (shot_id, sequence)
);
CREATE INDEX shot_generation_shot_idx ON shot_generation (shot_id, sequence DESC);

CREATE TABLE shot_adoption (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id text NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  generation_id text NOT NULL REFERENCES image_generation (id) ON DELETE CASCADE,
  candidate_id text NOT NULL REFERENCES image_candidate (id) ON DELETE CASCADE,
  sequence integer NOT NULL CHECK (sequence > 0),
  previous_adoption_id text,
  note text NOT NULL DEFAULT '',
  adopted_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shot_adoption_shot_seq_unique UNIQUE (shot_id, sequence)
);
CREATE INDEX shot_adoption_shot_idx ON shot_adoption (shot_id, sequence DESC);
CREATE INDEX shot_adoption_project_idx ON shot_adoption (project_id, created_at DESC, id DESC);

CREATE FUNCTION shot_adoption_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % is not allowed on shot adoption rows', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION shot_adoption_no_delete() RETURNS trigger AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'append-only: DELETE is not allowed on shot adoption rows' USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER shot_generation_no_update BEFORE UPDATE ON shot_generation FOR EACH ROW EXECUTE FUNCTION shot_adoption_append_only();
CREATE TRIGGER shot_generation_no_delete BEFORE DELETE ON shot_generation FOR EACH ROW EXECUTE FUNCTION shot_adoption_no_delete();
CREATE TRIGGER shot_generation_no_truncate BEFORE TRUNCATE ON shot_generation FOR EACH STATEMENT EXECUTE FUNCTION shot_adoption_append_only();
CREATE TRIGGER shot_adoption_no_update BEFORE UPDATE ON shot_adoption FOR EACH ROW EXECUTE FUNCTION shot_adoption_append_only();
CREATE TRIGGER shot_adoption_no_delete BEFORE DELETE ON shot_adoption FOR EACH ROW EXECUTE FUNCTION shot_adoption_no_delete();
CREATE TRIGGER shot_adoption_no_truncate BEFORE TRUNCATE ON shot_adoption FOR EACH STATEMENT EXECUTE FUNCTION shot_adoption_append_only();
