-- P3-03 asset library governance (SQLite mirror). Append-only tables; the latest row per revision is effective.

CREATE TABLE asset_revision_license (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES asset (id) ON DELETE CASCADE,
  asset_revision_id TEXT NOT NULL REFERENCES asset_revision (id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  scope TEXT NOT NULL CHECK (scope IN ('internal_only', 'external_allowed')),
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  reason TEXT NOT NULL DEFAULT '',
  actor_user_id TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT asset_revision_license_seq_unique UNIQUE (asset_revision_id, sequence)
) STRICT;
CREATE INDEX asset_revision_license_project_idx ON asset_revision_license (project_id, asset_revision_id, sequence);

CREATE TABLE asset_finalization (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES asset (id) ON DELETE CASCADE,
  asset_revision_id TEXT NOT NULL REFERENCES asset_revision (id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation > 0),
  note TEXT NOT NULL DEFAULT '',
  actor_user_id TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT asset_finalization_generation_unique UNIQUE (asset_id, generation)
) STRICT;
CREATE INDEX asset_finalization_asset_idx ON asset_finalization (asset_id, generation);

CREATE TRIGGER asset_revision_license_no_delete BEFORE DELETE ON asset_revision_license
WHEN EXISTS (SELECT 1 FROM asset WHERE id = OLD.asset_id) AND EXISTS (SELECT 1 FROM asset_revision WHERE id = OLD.asset_revision_id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: asset_revision_license rows cannot be deleted');
END;
CREATE TRIGGER asset_revision_license_no_update BEFORE UPDATE ON asset_revision_license
BEGIN
  SELECT RAISE(ABORT, 'append-only: asset_revision_license rows cannot be modified');
END;
CREATE TRIGGER asset_revision_license_no_replace BEFORE INSERT ON asset_revision_license
WHEN EXISTS (
  SELECT 1 FROM asset_revision_license WHERE id = NEW.id OR (asset_revision_id = NEW.asset_revision_id AND sequence = NEW.sequence)
)
BEGIN
  SELECT RAISE(ABORT, 'append-only: asset_revision_license rows cannot be replaced');
END;

CREATE TRIGGER asset_finalization_no_delete BEFORE DELETE ON asset_finalization
WHEN EXISTS (SELECT 1 FROM asset WHERE id = OLD.asset_id) AND EXISTS (SELECT 1 FROM asset_revision WHERE id = OLD.asset_revision_id)
BEGIN
  SELECT RAISE(ABORT, 'append-only: asset_finalization rows cannot be deleted');
END;
CREATE TRIGGER asset_finalization_no_update BEFORE UPDATE ON asset_finalization
BEGIN
  SELECT RAISE(ABORT, 'append-only: asset_finalization rows cannot be modified');
END;
CREATE TRIGGER asset_finalization_no_replace BEFORE INSERT ON asset_finalization
WHEN EXISTS (
  SELECT 1 FROM asset_finalization WHERE id = NEW.id OR (asset_id = NEW.asset_id AND generation = NEW.generation)
)
BEGIN
  SELECT RAISE(ABORT, 'append-only: asset_finalization rows cannot be replaced');
END;
