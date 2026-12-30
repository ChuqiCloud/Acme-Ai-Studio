-- P4-04 mobile offline drafts: idempotent review writes and candidate-version guards.
-- A phone composes an annotation or decision offline, then submits when connectivity returns.
-- The client supplies a key (client_annotation_id / client_decision_id) generated once when the
-- draft was created; retries with the same key return the original row instead of duplicating it.
-- Rows without a client key (web, existing API callers) stay NULL and are unconstrained.

ALTER TABLE review_annotation ADD COLUMN client_annotation_id text;
ALTER TABLE review_annotation ADD CONSTRAINT review_annotation_client_id_shape CHECK (
  client_annotation_id IS NULL OR (length(trim(client_annotation_id)) > 0 AND length(client_annotation_id) <= 200)
);
CREATE UNIQUE INDEX review_annotation_client_id_unique
  ON review_annotation (project_id, author_user_id, client_annotation_id)
  WHERE client_annotation_id IS NOT NULL;

ALTER TABLE review_decision ADD COLUMN client_decision_id text;
ALTER TABLE review_decision ADD CONSTRAINT review_decision_client_id_shape CHECK (
  client_decision_id IS NULL OR (length(trim(client_decision_id)) > 0 AND length(client_decision_id) <= 200)
);
CREATE UNIQUE INDEX review_decision_client_id_unique
  ON review_decision (project_id, decided_by, client_decision_id)
  WHERE client_decision_id IS NOT NULL;
