-- P1-06 project egress policy and route classification (PostgreSQL).
-- Projects carry an egress policy (external_allowed or internal_only) and a monotonically
-- increasing policy_version; every change appends an immutable project_policy_revision row.
-- Route classification is explicit per concrete route (route_id + channel_id + region) and
-- is derived only from a registered provider_channel.zone: internal or external. Quote items
-- reference the classification row (quote_item.route_classification_id), so unclassified or
-- unknown routes cannot be persisted on a quote for an internal-only project, and every
-- external or unclassified route is blocked server-side for internal-only projects.

ALTER TABLE project
  ADD COLUMN egress_policy text NOT NULL DEFAULT 'external_allowed'
  CHECK (egress_policy IN ('external_allowed', 'internal_only'));
ALTER TABLE project
  ADD COLUMN policy_version integer NOT NULL DEFAULT 1
  CHECK (policy_version >= 1);

CREATE TABLE project_policy_revision (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  policy_version integer NOT NULL CHECK (policy_version >= 1),
  egress_policy text NOT NULL CHECK (egress_policy IN ('external_allowed', 'internal_only')),
  actor_user_id text REFERENCES app_user (id) ON DELETE SET NULL,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_policy_revision_version_unique UNIQUE (project_id, policy_version)
);
CREATE INDEX project_policy_revision_project_idx ON project_policy_revision (project_id, policy_version);

CREATE TABLE route_classification (
  id text NOT NULL PRIMARY KEY,
  route_id text NOT NULL CHECK (length(btrim(route_id)) > 0),
  channel_id text NOT NULL REFERENCES provider_channel (id) ON DELETE RESTRICT,
  region text NOT NULL CHECK (length(btrim(region)) > 0),
  zone text NOT NULL CHECK (zone IN ('internal', 'external')),
  source text NOT NULL DEFAULT 'channel_zone' CHECK (source IN ('channel_zone')),
  classified_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT route_classification_key_unique UNIQUE (route_id, channel_id, region)
);
CREATE INDEX route_classification_route_idx ON route_classification (route_id);
CREATE INDEX route_classification_zone_idx ON route_classification (zone);

ALTER TABLE quote_item
  ADD COLUMN route_classification_id text REFERENCES route_classification (id) ON DELETE RESTRICT;

CREATE FUNCTION project_policy_revision_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % is not allowed on project_policy_revision', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER project_policy_revision_no_update
  BEFORE UPDATE ON project_policy_revision
  FOR EACH ROW EXECUTE FUNCTION project_policy_revision_append_only();
CREATE TRIGGER project_policy_revision_no_delete
  BEFORE DELETE ON project_policy_revision
  FOR EACH ROW EXECUTE FUNCTION project_policy_revision_append_only();
CREATE TRIGGER project_policy_revision_no_truncate
  BEFORE TRUNCATE ON project_policy_revision
  FOR EACH STATEMENT EXECUTE FUNCTION project_policy_revision_append_only();

CREATE FUNCTION route_classification_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'immutable: % cannot modify a route classification row; register a new route', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER route_classification_no_update
  BEFORE UPDATE ON route_classification
  FOR EACH ROW EXECUTE FUNCTION route_classification_immutable();
CREATE TRIGGER route_classification_no_delete
  BEFORE DELETE ON route_classification
  FOR EACH ROW EXECUTE FUNCTION route_classification_immutable();
CREATE TRIGGER route_classification_no_truncate
  BEFORE TRUNCATE ON route_classification
  FOR EACH STATEMENT EXECUTE FUNCTION route_classification_immutable();


ALTER TABLE quote
  ADD COLUMN policy_version integer NOT NULL DEFAULT 1 CHECK (policy_version >= 1);

CREATE FUNCTION quote_item_route_classified() RETURNS trigger AS $$
DECLARE cls_zone text;
BEGIN
  IF NEW.route_classification_id IS NULL THEN
    RAISE EXCEPTION 'unclassified: quote_item requires route_classification_id' USING ERRCODE = 'restrict_violation';
  END IF;
  SELECT zone INTO cls_zone FROM route_classification WHERE id = NEW.route_classification_id;
  IF NEW.zone IN ('internal', 'external') AND (cls_zone IS NULL OR cls_zone <> NEW.zone) THEN
    RAISE EXCEPTION 'route mismatch: quote_item zone must match the route classification' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER quote_item_route_classified_check
  BEFORE INSERT OR UPDATE ON quote_item
  FOR EACH ROW EXECUTE FUNCTION quote_item_route_classified();

-- Backfill one baseline revision for projects that already exist.
INSERT INTO project_policy_revision (project_id, policy_version, egress_policy, actor_user_id, note, created_at)
  SELECT id, policy_version, egress_policy, NULL, 'migration baseline', created_at FROM project;
