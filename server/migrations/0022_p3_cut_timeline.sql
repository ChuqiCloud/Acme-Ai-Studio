-- P3-08 rough cut: append-only cut revisions with trimmed clips and subtitle cues.
-- A revision is a full immutable snapshot of the timeline: clip order (independent of shot_no),
-- head/tail trims in integer frames at a rational fps, explicit shortage resolution (hold or
-- shorten) and subtitle cues bound either to a clip (relative frames, follows the clip) or to
-- the sequence (absolute frames). SRT milliseconds are derived only at export time.

CREATE TABLE cut_revision (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  revision_no integer NOT NULL CHECK (revision_no > 0),
  parent_revision_id text,
  note text NOT NULL DEFAULT '',
  fps_num integer NOT NULL CHECK (fps_num > 0),
  fps_den integer NOT NULL CHECK (fps_den > 0),
  total_frames integer NOT NULL CHECK (total_frames >= 0),
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cut_revision_project_no_unique UNIQUE (project_id, revision_no)
);
CREATE INDEX cut_revision_project_idx ON cut_revision (project_id, revision_no DESC);

CREATE TABLE cut_clip (
  id text NOT NULL PRIMARY KEY,
  revision_id text NOT NULL REFERENCES cut_revision (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id text NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  candidate_id text,
  shot_no integer NOT NULL CHECK (shot_no > 0),
  title text NOT NULL DEFAULT '',
  clip_order integer NOT NULL CHECK (clip_order > 0),
  in_frame integer NOT NULL CHECK (in_frame >= 0),
  out_frame integer NOT NULL,
  hold_frames integer NOT NULL DEFAULT 0 CHECK (hold_frames >= 0),
  duration_frames integer NOT NULL CHECK (duration_frames > 0),
  target_in_frame integer NOT NULL CHECK (target_in_frame >= 0),
  target_out_frame integer NOT NULL,
  shortage_frames integer NOT NULL DEFAULT 0 CHECK (shortage_frames >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cut_clip_out_after_in CHECK (out_frame > in_frame),
  CONSTRAINT cut_clip_duration_shape CHECK (duration_frames = (out_frame - in_frame) + hold_frames),
  CONSTRAINT cut_clip_target_shape CHECK (target_out_frame = target_in_frame + duration_frames),
  CONSTRAINT cut_clip_order_unique UNIQUE (revision_id, clip_order)
);
CREATE INDEX cut_clip_revision_idx ON cut_clip (revision_id, clip_order);
CREATE INDEX cut_clip_project_idx ON cut_clip (project_id);

CREATE TABLE cut_cue (
  id text NOT NULL PRIMARY KEY,
  revision_id text NOT NULL REFERENCES cut_revision (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  clip_id text REFERENCES cut_clip (id) ON DELETE CASCADE,
  scope text NOT NULL CHECK (scope IN ('clip', 'sequence')),
  start_frame integer NOT NULL CHECK (start_frame >= 0),
  end_frame integer NOT NULL,
  text text NOT NULL CHECK (length(btrim(text)) > 0),
  language text NOT NULL DEFAULT 'zh' CHECK (length(btrim(language)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cut_cue_range CHECK (end_frame > start_frame),
  CONSTRAINT cut_cue_scope_clip CHECK ((scope = 'clip') = (clip_id IS NOT NULL))
);
CREATE INDEX cut_cue_revision_idx ON cut_cue (revision_id, start_frame);

CREATE FUNCTION cut_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % rows cannot be modified', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION cut_no_delete() RETURNS trigger AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'append-only: DELETE is not allowed on cut rows' USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER cut_revision_no_update BEFORE UPDATE ON cut_revision FOR EACH ROW EXECUTE FUNCTION cut_append_only();
CREATE TRIGGER cut_revision_no_delete BEFORE DELETE ON cut_revision FOR EACH ROW EXECUTE FUNCTION cut_no_delete();
CREATE TRIGGER cut_revision_no_truncate BEFORE TRUNCATE ON cut_revision FOR EACH STATEMENT EXECUTE FUNCTION cut_append_only();
CREATE TRIGGER cut_clip_no_update BEFORE UPDATE ON cut_clip FOR EACH ROW EXECUTE FUNCTION cut_append_only();
CREATE TRIGGER cut_clip_no_delete BEFORE DELETE ON cut_clip FOR EACH ROW EXECUTE FUNCTION cut_no_delete();
CREATE TRIGGER cut_clip_no_truncate BEFORE TRUNCATE ON cut_clip FOR EACH STATEMENT EXECUTE FUNCTION cut_append_only();
CREATE TRIGGER cut_cue_no_update BEFORE UPDATE ON cut_cue FOR EACH ROW EXECUTE FUNCTION cut_append_only();
CREATE TRIGGER cut_cue_no_delete BEFORE DELETE ON cut_cue FOR EACH ROW EXECUTE FUNCTION cut_no_delete();
CREATE TRIGGER cut_cue_no_truncate BEFORE TRUNCATE ON cut_cue FOR EACH STATEMENT EXECUTE FUNCTION cut_append_only();
