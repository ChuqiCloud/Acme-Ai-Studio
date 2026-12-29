-- P3-10 review: reviewer assignments, annotations anchored to the exact candidate version (or a
-- cut revision and sequence frame), append-only review decisions and in-app notifications.
-- A decision records the candidate, its version and the adoption pointer it was made against, so
-- a later pointer move is detectable and the reviewer is asked to re-compare instead of
-- silently overwriting a newer conclusion.

CREATE TABLE review_assignment (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id text NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  candidate_id text NOT NULL REFERENCES image_candidate (id) ON DELETE CASCADE,
  candidate_version integer NOT NULL CHECK (candidate_version > 0),
  assignee_user_id text NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  assigned_by text REFERENCES app_user (id) ON DELETE SET NULL,
  note text NOT NULL DEFAULT '',
  sequence integer NOT NULL CHECK (sequence > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT review_assignment_shot_seq_unique UNIQUE (shot_id, sequence)
);
CREATE INDEX review_assignment_shot_idx ON review_assignment (shot_id, sequence DESC);
CREATE INDEX review_assignment_project_idx ON review_assignment (project_id, created_at DESC, id DESC);
CREATE INDEX review_assignment_assignee_idx ON review_assignment (assignee_user_id, created_at DESC);

CREATE TABLE review_annotation (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  ord integer NOT NULL CHECK (ord > 0),
  scope text NOT NULL CHECK (scope IN ('candidate', 'cut')),
  shot_id text REFERENCES shot (id) ON DELETE CASCADE,
  candidate_id text REFERENCES image_candidate (id) ON DELETE CASCADE,
  candidate_version integer,
  source_frame integer,
  cut_revision_id text REFERENCES cut_revision (id) ON DELETE CASCADE,
  cut_revision_no integer,
  sequence_frame integer,
  body text NOT NULL CHECK (length(btrim(body)) > 0 AND length(body) <= 2000),
  blocking boolean NOT NULL DEFAULT false,
  author_user_id text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT review_annotation_project_ord_unique UNIQUE (project_id, ord),
  CONSTRAINT review_annotation_anchor_shape CHECK (
    (scope = 'candidate' AND shot_id IS NOT NULL AND candidate_id IS NOT NULL AND candidate_version IS NOT NULL AND candidate_version > 0
      AND source_frame IS NOT NULL AND source_frame >= 0 AND cut_revision_id IS NULL AND cut_revision_no IS NULL AND sequence_frame IS NULL)
    OR
    (scope = 'cut' AND shot_id IS NULL AND candidate_id IS NULL AND candidate_version IS NULL AND source_frame IS NULL
      AND cut_revision_id IS NOT NULL AND cut_revision_no IS NOT NULL AND cut_revision_no > 0 AND sequence_frame IS NOT NULL AND sequence_frame >= 0)
  )
);
CREATE INDEX review_annotation_project_idx ON review_annotation (project_id, ord DESC);
CREATE INDEX review_annotation_shot_idx ON review_annotation (shot_id, ord DESC);
CREATE INDEX review_annotation_revision_idx ON review_annotation (cut_revision_id, ord DESC);

CREATE TABLE review_decision (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  shot_id text NOT NULL REFERENCES shot (id) ON DELETE CASCADE,
  candidate_id text NOT NULL REFERENCES image_candidate (id) ON DELETE CASCADE,
  candidate_version integer NOT NULL CHECK (candidate_version > 0),
  decision text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  reason text NOT NULL DEFAULT '',
  adoption_id text,
  sequence integer NOT NULL CHECK (sequence > 0),
  decided_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT review_decision_shot_seq_unique UNIQUE (shot_id, sequence)
);
CREATE INDEX review_decision_shot_idx ON review_decision (shot_id, sequence DESC);
CREATE INDEX review_decision_project_idx ON review_decision (project_id, created_at DESC, id DESC);

CREATE TABLE notification (
  id text NOT NULL PRIMARY KEY,
  project_id text REFERENCES project (id) ON DELETE CASCADE,
  recipient_user_id text NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('review.assigned', 'review.annotated', 'review.decided', 'review.version_changed')),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  actor_user_id text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notification_recipient_idx ON notification (recipient_user_id, created_at DESC, id DESC);

CREATE TABLE notification_read (
  notification_id text NOT NULL PRIMARY KEY REFERENCES notification (id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION review_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % rows cannot be modified', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION review_no_delete() RETURNS trigger AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'append-only: DELETE is not allowed on % rows', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER review_assignment_no_update BEFORE UPDATE ON review_assignment FOR EACH ROW EXECUTE FUNCTION review_append_only();
CREATE TRIGGER review_assignment_no_delete BEFORE DELETE ON review_assignment FOR EACH ROW EXECUTE FUNCTION review_no_delete();
CREATE TRIGGER review_assignment_no_truncate BEFORE TRUNCATE ON review_assignment FOR EACH STATEMENT EXECUTE FUNCTION review_append_only();
CREATE TRIGGER review_annotation_no_update BEFORE UPDATE ON review_annotation FOR EACH ROW EXECUTE FUNCTION review_append_only();
CREATE TRIGGER review_annotation_no_delete BEFORE DELETE ON review_annotation FOR EACH ROW EXECUTE FUNCTION review_no_delete();
CREATE TRIGGER review_annotation_no_truncate BEFORE TRUNCATE ON review_annotation FOR EACH STATEMENT EXECUTE FUNCTION review_append_only();
CREATE TRIGGER review_decision_no_update BEFORE UPDATE ON review_decision FOR EACH ROW EXECUTE FUNCTION review_append_only();
CREATE TRIGGER review_decision_no_delete BEFORE DELETE ON review_decision FOR EACH ROW EXECUTE FUNCTION review_no_delete();
CREATE TRIGGER review_decision_no_truncate BEFORE TRUNCATE ON review_decision FOR EACH STATEMENT EXECUTE FUNCTION review_append_only();
CREATE TRIGGER notification_no_update BEFORE UPDATE ON notification FOR EACH ROW EXECUTE FUNCTION review_append_only();
CREATE TRIGGER notification_no_delete BEFORE DELETE ON notification FOR EACH ROW EXECUTE FUNCTION review_no_delete();
CREATE TRIGGER notification_no_truncate BEFORE TRUNCATE ON notification FOR EACH STATEMENT EXECUTE FUNCTION review_append_only();
CREATE TRIGGER notification_read_no_update BEFORE UPDATE ON notification_read FOR EACH ROW EXECUTE FUNCTION review_append_only();
CREATE TRIGGER notification_read_no_delete BEFORE DELETE ON notification_read FOR EACH ROW EXECUTE FUNCTION review_no_delete();
CREATE TRIGGER notification_read_no_truncate BEFORE TRUNCATE ON notification_read FOR EACH STATEMENT EXECUTE FUNCTION review_append_only();
