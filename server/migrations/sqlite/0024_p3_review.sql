-- P3-10 review (SQLite mirror): reviewer assignments, annotations, decisions and notifications.

CREATE TABLE review_assignment (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id TEXT NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  candidate_id TEXT NOT NULL REFERENCES image_candidate (id) ON DELETE CASCADE,
  candidate_version INTEGER NOT NULL CHECK (candidate_version > 0),
  assignee_user_id TEXT NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  assigned_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  note TEXT NOT NULL DEFAULT '',
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT review_assignment_shot_seq_unique UNIQUE (shot_id, sequence)
) STRICT;
CREATE INDEX review_assignment_shot_idx ON review_assignment (shot_id, sequence DESC);
CREATE INDEX review_assignment_project_idx ON review_assignment (project_id, created_at DESC, id DESC);
CREATE INDEX review_assignment_assignee_idx ON review_assignment (assignee_user_id, created_at DESC);

CREATE TABLE review_annotation (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  ord INTEGER NOT NULL CHECK (ord > 0),
  scope TEXT NOT NULL CHECK (scope IN ('candidate', 'cut')),
  shot_id TEXT REFERENCES shot (id) ON DELETE CASCADE,
  candidate_id TEXT REFERENCES image_candidate (id) ON DELETE CASCADE,
  candidate_version INTEGER,
  source_frame INTEGER,
  cut_revision_id TEXT REFERENCES cut_revision (id) ON DELETE CASCADE,
  cut_revision_no INTEGER,
  sequence_frame INTEGER,
  body TEXT NOT NULL CHECK (length(trim(body)) > 0 AND length(body) <= 2000),
  blocking INTEGER NOT NULL DEFAULT 0 CHECK (blocking IN (0, 1)),
  author_user_id TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT review_annotation_project_ord_unique UNIQUE (project_id, ord),
  CONSTRAINT review_annotation_anchor_shape CHECK (
    (scope = 'candidate' AND shot_id IS NOT NULL AND candidate_id IS NOT NULL AND candidate_version IS NOT NULL AND candidate_version > 0
      AND source_frame IS NOT NULL AND source_frame >= 0 AND cut_revision_id IS NULL AND cut_revision_no IS NULL AND sequence_frame IS NULL)
    OR
    (scope = 'cut' AND shot_id IS NULL AND candidate_id IS NULL AND candidate_version IS NULL AND source_frame IS NULL
      AND cut_revision_id IS NOT NULL AND cut_revision_no IS NOT NULL AND cut_revision_no > 0 AND sequence_frame IS NOT NULL AND sequence_frame >= 0)
  )
) STRICT;
CREATE INDEX review_annotation_project_idx ON review_annotation (project_id, ord DESC);
CREATE INDEX review_annotation_shot_idx ON review_annotation (shot_id, ord DESC);
CREATE INDEX review_annotation_revision_idx ON review_annotation (cut_revision_id, ord DESC);

CREATE TABLE review_decision (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id TEXT NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  candidate_id TEXT NOT NULL REFERENCES image_candidate (id) ON DELETE CASCADE,
  candidate_version INTEGER NOT NULL CHECK (candidate_version > 0),
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  reason TEXT NOT NULL DEFAULT '',
  adoption_id TEXT,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  decided_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT review_decision_shot_seq_unique UNIQUE (shot_id, sequence)
) STRICT;
CREATE INDEX review_decision_shot_idx ON review_decision (shot_id, sequence DESC);
CREATE INDEX review_decision_project_idx ON review_decision (project_id, created_at DESC, id DESC);

CREATE TABLE notification (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT REFERENCES project (id) ON DELETE CASCADE,
  recipient_user_id TEXT NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('review.assigned', 'review.annotated', 'review.decided', 'review.version_changed')),
  payload TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload) AND json_type(payload) = 'object'),
  actor_user_id TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX notification_recipient_idx ON notification (recipient_user_id, created_at DESC, id DESC);

CREATE TABLE notification_read (
  notification_id TEXT NOT NULL PRIMARY KEY REFERENCES notification (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  read_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE TRIGGER review_assignment_no_update BEFORE UPDATE ON review_assignment
BEGIN
  SELECT RAISE(ABORT, 'append-only: review_assignment rows cannot be modified');
END;
CREATE TRIGGER review_assignment_no_delete BEFORE DELETE ON review_assignment
WHEN EXISTS (SELECT 1 FROM shot WHERE id = OLD.shot_id) AND EXISTS (SELECT 1 FROM project WHERE id = OLD.project_id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: review_assignment rows cannot be deleted');
END;
CREATE TRIGGER review_assignment_no_replace BEFORE INSERT ON review_assignment
WHEN EXISTS (SELECT 1 FROM review_assignment WHERE id = NEW.id OR (shot_id = NEW.shot_id AND sequence = NEW.sequence))
BEGIN
  SELECT RAISE(ABORT, 'append-only: review_assignment rows cannot be replaced');
END;

CREATE TRIGGER review_annotation_no_update BEFORE UPDATE ON review_annotation
BEGIN
  SELECT RAISE(ABORT, 'append-only: review_annotation rows cannot be modified');
END;
CREATE TRIGGER review_annotation_no_delete BEFORE DELETE ON review_annotation
WHEN EXISTS (SELECT 1 FROM project WHERE id = OLD.project_id)
 AND (OLD.shot_id IS NULL OR EXISTS (SELECT 1 FROM shot WHERE id = OLD.shot_id))
 AND (OLD.cut_revision_id IS NULL OR EXISTS (SELECT 1 FROM cut_revision WHERE id = OLD.cut_revision_id))
BEGIN
  SELECT RAISE(ABORT, 'append-only: review_annotation rows cannot be deleted');
END;
CREATE TRIGGER review_annotation_no_replace BEFORE INSERT ON review_annotation
WHEN EXISTS (SELECT 1 FROM review_annotation WHERE id = NEW.id OR (project_id = NEW.project_id AND ord = NEW.ord))
BEGIN
  SELECT RAISE(ABORT, 'append-only: review_annotation rows cannot be replaced');
END;

CREATE TRIGGER review_decision_no_update BEFORE UPDATE ON review_decision
BEGIN
  SELECT RAISE(ABORT, 'append-only: review_decision rows cannot be modified');
END;
CREATE TRIGGER review_decision_no_delete BEFORE DELETE ON review_decision
WHEN EXISTS (SELECT 1 FROM shot WHERE id = OLD.shot_id) AND EXISTS (SELECT 1 FROM project WHERE id = OLD.project_id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: review_decision rows cannot be deleted');
END;
CREATE TRIGGER review_decision_no_replace BEFORE INSERT ON review_decision
WHEN EXISTS (SELECT 1 FROM review_decision WHERE id = NEW.id OR (shot_id = NEW.shot_id AND sequence = NEW.sequence))
BEGIN
  SELECT RAISE(ABORT, 'append-only: review_decision rows cannot be replaced');
END;

CREATE TRIGGER notification_no_update BEFORE UPDATE ON notification
BEGIN
  SELECT RAISE(ABORT, 'append-only: notification rows cannot be modified');
END;
CREATE TRIGGER notification_no_delete BEFORE DELETE ON notification
WHEN (OLD.project_id IS NULL OR EXISTS (SELECT 1 FROM project WHERE id = OLD.project_id))
 AND EXISTS (SELECT 1 FROM app_user WHERE id = OLD.recipient_user_id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: notification rows cannot be deleted');
END;
CREATE TRIGGER notification_no_replace BEFORE INSERT ON notification
WHEN EXISTS (SELECT 1 FROM notification WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: notification rows cannot be replaced');
END;

CREATE TRIGGER notification_read_no_update BEFORE UPDATE ON notification_read
BEGIN
  SELECT RAISE(ABORT, 'append-only: notification_read rows cannot be modified');
END;
CREATE TRIGGER notification_read_no_delete BEFORE DELETE ON notification_read
WHEN EXISTS (SELECT 1 FROM notification WHERE id = OLD.notification_id) AND EXISTS (SELECT 1 FROM app_user WHERE id = OLD.user_id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: notification_read rows cannot be deleted');
END;
CREATE TRIGGER notification_read_no_replace BEFORE INSERT ON notification_read
WHEN EXISTS (SELECT 1 FROM notification_read WHERE notification_id = NEW.notification_id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: notification_read rows cannot be replaced');
END;
