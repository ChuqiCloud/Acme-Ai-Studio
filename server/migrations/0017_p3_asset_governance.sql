-- P3-03 asset library governance: licence scope/status and final look revision (PostgreSQL).
-- Asset revisions stay immutable; every licence decision and every "final" promotion appends a new
-- row. The latest licence row per revision is the effective one; a revision without any licence
-- row defaults to external_allowed/active so existing projects keep their behaviour.

CREATE TABLE asset_revision_license (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  asset_id text NOT NULL REFERENCES asset (id) ON DELETE CASCADE,
  asset_revision_id text NOT NULL REFERENCES asset_revision (id) ON DELETE CASCADE,
  sequence integer NOT NULL CHECK (sequence > 0),
  scope text NOT NULL CHECK (scope IN ('internal_only', 'external_allowed')),
  status text NOT NULL CHECK (status IN ('active', 'revoked')),
  reason text NOT NULL DEFAULT '',
  actor_user_id text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT asset_revision_license_seq_unique UNIQUE (asset_revision_id, sequence)
);
CREATE INDEX asset_revision_license_project_idx ON asset_revision_license (project_id, asset_revision_id, sequence);

CREATE TABLE asset_finalization (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  asset_id text NOT NULL REFERENCES asset (id) ON DELETE CASCADE,
  asset_revision_id text NOT NULL REFERENCES asset_revision (id) ON DELETE CASCADE,
  generation integer NOT NULL CHECK (generation > 0),
  note text NOT NULL DEFAULT '',
  actor_user_id text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT asset_finalization_generation_unique UNIQUE (asset_id, generation)
);
CREATE INDEX asset_finalization_asset_idx ON asset_finalization (asset_id, generation DESC);

CREATE FUNCTION asset_governance_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % is not allowed on asset governance rows', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION asset_governance_no_delete() RETURNS trigger AS $$
BEGIN
  -- This trigger runs at depth 1 for a direct DELETE; an ON DELETE CASCADE from asset /
  -- asset_revision reaches it from inside the RI trigger, so depth is 2 or more. Direct deletes
  -- are refused, cascaded ones pass and the clean project still deletes.
  IF pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'append-only: DELETE is not allowed on asset governance rows' USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER asset_revision_license_no_update BEFORE UPDATE ON asset_revision_license FOR EACH ROW EXECUTE FUNCTION asset_governance_append_only();
CREATE TRIGGER asset_revision_license_no_delete BEFORE DELETE ON asset_revision_license FOR EACH ROW EXECUTE FUNCTION asset_governance_no_delete();
CREATE TRIGGER asset_revision_license_no_truncate BEFORE TRUNCATE ON asset_revision_license FOR EACH STATEMENT EXECUTE FUNCTION asset_governance_append_only();
CREATE TRIGGER asset_finalization_no_update BEFORE UPDATE ON asset_finalization FOR EACH ROW EXECUTE FUNCTION asset_governance_append_only();
CREATE TRIGGER asset_finalization_no_delete BEFORE DELETE ON asset_finalization FOR EACH ROW EXECUTE FUNCTION asset_governance_no_delete();
CREATE TRIGGER asset_finalization_no_truncate BEFORE TRUNCATE ON asset_finalization FOR EACH STATEMENT EXECUTE FUNCTION asset_governance_append_only();
