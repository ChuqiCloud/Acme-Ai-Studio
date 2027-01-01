-- Soft-hide records for generation tasks and confirmation cards without touching append-only
-- billing, audit or ledger tables. Users can hide/clear old or cancelled task cards from chat
-- while preserving accounting evidence and foreign-key integrity.
CREATE TABLE generation_dismissal (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('action', 'image_generation', 'job')),
  target_id TEXT NOT NULL CHECK (length(trim(target_id)) > 0),
  dismissed_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT generation_dismissal_unique UNIQUE (project_id, kind, target_id)
) STRICT;
CREATE INDEX generation_dismissal_project_idx ON generation_dismissal (project_id, kind);
