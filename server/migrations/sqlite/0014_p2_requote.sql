-- P2-06 re-quote on change (SQLite, node:sqlite).
-- Same contract as the PostgreSQL migration: the frozen selection a quote was priced from lives
-- in an append-only quote_selection row, and a superseding quote is recorded on the old row.

ALTER TABLE quote ADD COLUMN superseded_by_quote_id TEXT REFERENCES quote (id) ON DELETE SET NULL;
ALTER TABLE quote ADD COLUMN superseded_at TEXT;

CREATE TABLE quote_selection (
  quote_id TEXT NOT NULL PRIMARY KEY REFERENCES quote (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  package_ids TEXT NOT NULL CHECK (json_valid(package_ids) AND json_type(package_ids) = 'array'),
  versions TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(versions) AND json_type(versions) = 'object'),
  shot_ids TEXT CHECK (shot_ids IS NULL OR (json_valid(shot_ids) AND json_type(shot_ids) = 'array')),
  scope_mode TEXT NOT NULL DEFAULT 'project' CHECK (scope_mode IN ('project', 'shots')),
  scope_shot_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(scope_shot_ids) AND json_type(scope_shot_ids) = 'array'),
  scope_version INTEGER NOT NULL DEFAULT 0 CHECK (scope_version >= 0),
  external_inputs TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(external_inputs) AND json_type(external_inputs) = 'object'),
  script_revision_id TEXT,
  reserve_buffer_bps INTEGER NOT NULL DEFAULT 0 CHECK (reserve_buffer_bps >= 0),
  max_nodes INTEGER NOT NULL CHECK (max_nodes >= 1),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT quote_selection_project_unique UNIQUE (quote_id, project_id),
  CONSTRAINT quote_selection_quote_project FOREIGN KEY (quote_id, project_id) REFERENCES quote (id, project_id) ON DELETE CASCADE
);
CREATE INDEX quote_selection_project_idx ON quote_selection (project_id);

CREATE TRIGGER quote_selection_no_update BEFORE UPDATE ON quote_selection
BEGIN
  SELECT RAISE(ABORT, 'immutable: quote_selection rows cannot be modified');
END;
CREATE TRIGGER quote_selection_no_delete BEFORE DELETE ON quote_selection
BEGIN
  SELECT RAISE(ABORT, 'immutable: quote_selection rows cannot be deleted');
END;
CREATE TRIGGER quote_selection_no_replace BEFORE INSERT ON quote_selection
WHEN EXISTS (SELECT 1 FROM quote_selection WHERE quote_id = NEW.quote_id)
BEGIN
  SELECT RAISE(ABORT, 'immutable: a quote selection cannot be re-inserted');
END;
