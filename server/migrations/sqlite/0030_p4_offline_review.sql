-- P4-04 mobile offline drafts: idempotent review writes and candidate-version guards (SQLite mirror).

ALTER TABLE review_annotation ADD COLUMN client_annotation_id TEXT CHECK (
  client_annotation_id IS NULL OR (length(trim(client_annotation_id)) > 0 AND length(client_annotation_id) <= 200)
);
CREATE UNIQUE INDEX review_annotation_client_id_unique
  ON review_annotation (project_id, author_user_id, client_annotation_id)
  WHERE client_annotation_id IS NOT NULL;

ALTER TABLE review_decision ADD COLUMN client_decision_id TEXT CHECK (
  client_decision_id IS NULL OR (length(trim(client_decision_id)) > 0 AND length(client_decision_id) <= 200)
);
CREATE UNIQUE INDEX review_decision_client_id_unique
  ON review_decision (project_id, decided_by, client_decision_id)
  WHERE client_decision_id IS NOT NULL;
