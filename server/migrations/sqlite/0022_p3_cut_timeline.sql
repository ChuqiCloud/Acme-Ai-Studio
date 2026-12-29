-- P3-08 rough cut (SQLite mirror): append-only cut revisions, trimmed clips and subtitle cues.

CREATE TABLE cut_revision (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  revision_no INTEGER NOT NULL CHECK (revision_no > 0),
  parent_revision_id TEXT,
  note TEXT NOT NULL DEFAULT '',
  fps_num INTEGER NOT NULL CHECK (fps_num > 0),
  fps_den INTEGER NOT NULL CHECK (fps_den > 0),
  total_frames INTEGER NOT NULL CHECK (total_frames >= 0),
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT cut_revision_project_no_unique UNIQUE (project_id, revision_no)
) STRICT;
CREATE INDEX cut_revision_project_idx ON cut_revision (project_id, revision_no DESC);

CREATE TABLE cut_clip (
  id TEXT NOT NULL PRIMARY KEY,
  revision_id TEXT NOT NULL REFERENCES cut_revision (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id TEXT NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  candidate_id TEXT,
  shot_no INTEGER NOT NULL CHECK (shot_no > 0),
  title TEXT NOT NULL DEFAULT '',
  clip_order INTEGER NOT NULL CHECK (clip_order > 0),
  in_frame INTEGER NOT NULL CHECK (in_frame >= 0),
  out_frame INTEGER NOT NULL,
  hold_frames INTEGER NOT NULL DEFAULT 0 CHECK (hold_frames >= 0),
  duration_frames INTEGER NOT NULL CHECK (duration_frames > 0),
  target_in_frame INTEGER NOT NULL CHECK (target_in_frame >= 0),
  target_out_frame INTEGER NOT NULL,
  shortage_frames INTEGER NOT NULL DEFAULT 0 CHECK (shortage_frames >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT cut_clip_out_after_in CHECK (out_frame > in_frame),
  CONSTRAINT cut_clip_duration_shape CHECK (duration_frames = (out_frame - in_frame) + hold_frames),
  CONSTRAINT cut_clip_target_shape CHECK (target_out_frame = target_in_frame + duration_frames),
  CONSTRAINT cut_clip_order_unique UNIQUE (revision_id, clip_order)
) STRICT;
CREATE INDEX cut_clip_revision_idx ON cut_clip (revision_id, clip_order);
CREATE INDEX cut_clip_project_idx ON cut_clip (project_id);

CREATE TABLE cut_cue (
  id TEXT NOT NULL PRIMARY KEY,
  revision_id TEXT NOT NULL REFERENCES cut_revision (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  clip_id TEXT REFERENCES cut_clip (id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('clip', 'sequence')),
  start_frame INTEGER NOT NULL CHECK (start_frame >= 0),
  end_frame INTEGER NOT NULL,
  text TEXT NOT NULL CHECK (length(trim(text)) > 0),
  language TEXT NOT NULL DEFAULT 'zh' CHECK (length(trim(language)) > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT cut_cue_range CHECK (end_frame > start_frame),
  CONSTRAINT cut_cue_scope_clip CHECK ((scope = 'clip') = (clip_id IS NOT NULL))
) STRICT;
CREATE INDEX cut_cue_revision_idx ON cut_cue (revision_id, start_frame);

CREATE TRIGGER cut_revision_no_update BEFORE UPDATE ON cut_revision
BEGIN
  SELECT RAISE(ABORT, 'append-only: cut_revision rows cannot be modified');
END;
CREATE TRIGGER cut_revision_no_delete BEFORE DELETE ON cut_revision
WHEN EXISTS (SELECT 1 FROM project WHERE id = OLD.project_id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: cut_revision rows cannot be deleted');
END;
CREATE TRIGGER cut_revision_no_replace BEFORE INSERT ON cut_revision
WHEN EXISTS (SELECT 1 FROM cut_revision WHERE id = NEW.id OR (project_id = NEW.project_id AND revision_no = NEW.revision_no))
BEGIN
  SELECT RAISE(ABORT, 'append-only: cut_revision rows cannot be replaced');
END;

CREATE TRIGGER cut_clip_no_update BEFORE UPDATE ON cut_clip
BEGIN
  SELECT RAISE(ABORT, 'append-only: cut_clip rows cannot be modified');
END;
CREATE TRIGGER cut_clip_no_delete BEFORE DELETE ON cut_clip
WHEN EXISTS (SELECT 1 FROM cut_revision WHERE id = OLD.revision_id) AND EXISTS (SELECT 1 FROM project WHERE id = OLD.project_id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: cut_clip rows cannot be deleted');
END;
CREATE TRIGGER cut_clip_no_replace BEFORE INSERT ON cut_clip
WHEN EXISTS (SELECT 1 FROM cut_clip WHERE id = NEW.id OR (revision_id = NEW.revision_id AND clip_order = NEW.clip_order))
BEGIN
  SELECT RAISE(ABORT, 'append-only: cut_clip rows cannot be replaced');
END;

CREATE TRIGGER cut_cue_no_update BEFORE UPDATE ON cut_cue
BEGIN
  SELECT RAISE(ABORT, 'append-only: cut_cue rows cannot be modified');
END;
CREATE TRIGGER cut_cue_no_delete BEFORE DELETE ON cut_cue
WHEN EXISTS (SELECT 1 FROM cut_revision WHERE id = OLD.revision_id) AND EXISTS (SELECT 1 FROM project WHERE id = OLD.project_id)
  AND (OLD.clip_id IS NULL OR EXISTS (SELECT 1 FROM cut_clip WHERE id = OLD.clip_id))
BEGIN
  SELECT RAISE(ABORT, 'append-only: cut_cue rows cannot be deleted');
END;
CREATE TRIGGER cut_cue_no_replace BEFORE INSERT ON cut_cue
WHEN EXISTS (SELECT 1 FROM cut_cue WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: cut_cue rows cannot be replaced');
END;
