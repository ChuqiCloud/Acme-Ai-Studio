-- P1-06 project egress policy and route classification (SQLite mirror).
-- STRICT tables; timestamps are ISO-8601 UTC TEXT. SQLite ALTER TABLE ADD COLUMN supports
-- inline CHECK clauses; foreign keys are validated while migrating (PRAGMA foreign_key_check).

ALTER TABLE project ADD COLUMN egress_policy TEXT NOT NULL DEFAULT 'external_allowed'
  CHECK (egress_policy IN ('external_allowed', 'internal_only'));
ALTER TABLE project ADD COLUMN policy_version INTEGER NOT NULL DEFAULT 1
  CHECK (policy_version >= 1);

CREATE TABLE project_policy_revision (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  policy_version INTEGER NOT NULL CHECK (policy_version >= 1),
  egress_policy TEXT NOT NULL CHECK (egress_policy IN ('external_allowed', 'internal_only')),
  actor_user_id TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT project_policy_revision_version_unique UNIQUE (project_id, policy_version)
) STRICT;
CREATE INDEX project_policy_revision_project_idx ON project_policy_revision (project_id, policy_version);

CREATE TABLE route_classification (
  id TEXT NOT NULL PRIMARY KEY,
  route_id TEXT NOT NULL CHECK (length(trim(route_id)) > 0),
  channel_id TEXT NOT NULL REFERENCES provider_channel (id) ON DELETE RESTRICT,
  region TEXT NOT NULL CHECK (length(trim(region)) > 0),
  zone TEXT NOT NULL CHECK (zone IN ('internal', 'external')),
  source TEXT NOT NULL DEFAULT 'channel_zone' CHECK (source IN ('channel_zone')),
  classified_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT route_classification_key_unique UNIQUE (route_id, channel_id, region)
) STRICT;
CREATE INDEX route_classification_route_idx ON route_classification (route_id);
CREATE INDEX route_classification_zone_idx ON route_classification (zone);

ALTER TABLE quote_item
  ADD COLUMN route_classification_id TEXT REFERENCES route_classification (id) ON DELETE RESTRICT;

CREATE TRIGGER project_policy_revision_no_update BEFORE UPDATE ON project_policy_revision
BEGIN
  SELECT RAISE(ABORT, 'append-only: UPDATE is not allowed on project_policy_revision');
END;
CREATE TRIGGER project_policy_revision_no_delete BEFORE DELETE ON project_policy_revision
BEGIN
  SELECT RAISE(ABORT, 'append-only: DELETE is not allowed on project_policy_revision');
END;
CREATE TRIGGER project_policy_revision_no_replace BEFORE INSERT ON project_policy_revision
WHEN EXISTS (
  SELECT 1 FROM project_policy_revision
  WHERE id = NEW.id OR (project_id = NEW.project_id AND policy_version = NEW.policy_version)
)
BEGIN
  SELECT RAISE(ABORT, 'append-only: project_policy_revision rows cannot be replaced');
END;

CREATE TRIGGER route_classification_no_update BEFORE UPDATE ON route_classification
BEGIN
  SELECT RAISE(ABORT, 'immutable: route_classification rows cannot be modified');
END;
CREATE TRIGGER route_classification_no_delete BEFORE DELETE ON route_classification
BEGIN
  SELECT RAISE(ABORT, 'immutable: route_classification rows cannot be deleted');
END;
CREATE TRIGGER route_classification_no_replace BEFORE INSERT ON route_classification
WHEN EXISTS (
  SELECT 1 FROM route_classification
  WHERE id = NEW.id OR (route_id = NEW.route_id AND channel_id = NEW.channel_id AND region = NEW.region)
)
BEGIN
  SELECT RAISE(ABORT, 'immutable: route_classification rows cannot be replaced');
END;


ALTER TABLE quote ADD COLUMN policy_version INTEGER NOT NULL DEFAULT 1 CHECK (policy_version >= 1);

CREATE TRIGGER quote_item_route_classified_insert BEFORE INSERT ON quote_item
WHEN NEW.route_classification_id IS NULL
  OR (NEW.zone IN ('internal', 'external') AND (SELECT zone FROM route_classification WHERE id = NEW.route_classification_id) IS NOT NEW.zone)
BEGIN
  SELECT RAISE(ABORT, 'route: quote_item requires a matching route_classification');
END;
CREATE TRIGGER quote_item_route_classified_update BEFORE UPDATE ON quote_item
WHEN NEW.route_classification_id IS NULL
  OR (NEW.zone IN ('internal', 'external') AND (SELECT zone FROM route_classification WHERE id = NEW.route_classification_id) IS NOT NEW.zone)
BEGIN
  SELECT RAISE(ABORT, 'route: quote_item requires a matching route_classification');
END;

-- Backfill one baseline revision for projects that already exist.
INSERT INTO project_policy_revision (project_id, policy_version, egress_policy, actor_user_id, note, created_at)
  SELECT id, policy_version, egress_policy, NULL, 'migration baseline', created_at FROM project;
