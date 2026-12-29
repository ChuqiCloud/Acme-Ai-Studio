-- P3-07 professional mode (SQLite mirror): shot-linked generations and append-only adoption pointer.

CREATE TABLE shot_generation (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id TEXT NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  generation_id TEXT NOT NULL REFERENCES image_generation (id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT shot_generation_generation_unique UNIQUE (generation_id),
  CONSTRAINT shot_generation_shot_seq_unique UNIQUE (shot_id, sequence)
) STRICT;
CREATE INDEX shot_generation_shot_idx ON shot_generation (shot_id, sequence DESC);

CREATE TABLE shot_adoption (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id TEXT NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  generation_id TEXT NOT NULL REFERENCES image_generation (id) ON DELETE CASCADE,
  candidate_id TEXT NOT NULL REFERENCES image_candidate (id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  previous_adoption_id TEXT,
  note TEXT NOT NULL DEFAULT '',
  adopted_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT shot_adoption_shot_seq_unique UNIQUE (shot_id, sequence)
) STRICT;
CREATE INDEX shot_adoption_shot_idx ON shot_adoption (shot_id, sequence DESC);
CREATE INDEX shot_adoption_project_idx ON shot_adoption (project_id, created_at DESC, id DESC);

CREATE TRIGGER shot_generation_no_delete BEFORE DELETE ON shot_generation
WHEN EXISTS (SELECT 1 FROM shot WHERE id = OLD.shot_id) AND EXISTS (SELECT 1 FROM project WHERE id = OLD.project_id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: shot_generation rows cannot be deleted');
END;
CREATE TRIGGER shot_generation_no_update BEFORE UPDATE ON shot_generation
BEGIN
  SELECT RAISE(ABORT, 'append-only: shot_generation rows cannot be modified');
END;
CREATE TRIGGER shot_generation_no_replace BEFORE INSERT ON shot_generation
WHEN EXISTS (SELECT 1 FROM shot_generation WHERE id = NEW.id OR generation_id = NEW.generation_id OR (shot_id = NEW.shot_id AND sequence = NEW.sequence))
BEGIN
  SELECT RAISE(ABORT, 'append-only: shot_generation rows cannot be replaced');
END;

CREATE TRIGGER shot_adoption_no_delete BEFORE DELETE ON shot_adoption
WHEN EXISTS (SELECT 1 FROM shot WHERE id = OLD.shot_id) AND EXISTS (SELECT 1 FROM project WHERE id = OLD.project_id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: shot_adoption rows cannot be deleted');
END;
CREATE TRIGGER shot_adoption_no_update BEFORE UPDATE ON shot_adoption
BEGIN
  SELECT RAISE(ABORT, 'append-only: shot_adoption rows cannot be modified');
END;
CREATE TRIGGER shot_adoption_no_replace BEFORE INSERT ON shot_adoption
WHEN EXISTS (SELECT 1 FROM shot_adoption WHERE id = NEW.id OR (shot_id = NEW.shot_id AND sequence = NEW.sequence))
BEGIN
  SELECT RAISE(ABORT, 'append-only: shot_adoption rows cannot be replaced');
END;
