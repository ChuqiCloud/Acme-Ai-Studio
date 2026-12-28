-- P2-04 frozen quotes (PostgreSQL).
-- Same contract as the SQLite mirror: quote/quote_item gain nullable owner columns so a graph
-- quote can only be built server-side, and two append-only tables freeze the compiled nodes and
-- their input edges (route, output ordinal, licence, per-step ceiling, graph version).

ALTER TABLE quote ADD COLUMN skill_plan_digest text;
ALTER TABLE quote ADD COLUMN skill_compile_version text;
ALTER TABLE quote ADD COLUMN actor_user_id text REFERENCES app_user (id) ON DELETE SET NULL;
ALTER TABLE quote ADD COLUMN permission_version integer CHECK (permission_version IS NULL OR permission_version >= 1);
ALTER TABLE quote ADD COLUMN egress_policy text CHECK (egress_policy IS NULL OR egress_policy IN ('external_allowed', 'internal_only'));
ALTER TABLE quote ADD COLUMN budget_limit_at_quote integer CHECK (budget_limit_at_quote IS NULL OR budget_limit_at_quote >= 0);
ALTER TABLE quote ADD COLUMN committed_at_quote integer CHECK (committed_at_quote IS NULL OR committed_at_quote >= 0);
ALTER TABLE quote ADD COLUMN quoted_at timestamptz;

ALTER TABLE quote_item ADD COLUMN node_key text;
ALTER TABLE quote_item ADD COLUMN skill_release_id text;
ALTER TABLE quote_item ADD COLUMN skill_version text;
ALTER TABLE quote_item ADD COLUMN output_slot text;
ALTER TABLE quote_item ADD COLUMN output_index integer CHECK (output_index IS NULL OR output_index >= 0);
ALTER TABLE quote_item ADD COLUMN variant text;
ALTER TABLE quote_item ADD COLUMN rate_unit text;
ALTER TABLE quote_item ADD COLUMN minimum_charge integer CHECK (minimum_charge IS NULL OR minimum_charge >= 0);
ALTER TABLE quote_item ADD COLUMN channel_id text;
ALTER TABLE quote_item ADD COLUMN region text;
ALTER TABLE quote_item ADD COLUMN model_id text;
ALTER TABLE quote_item ADD COLUMN model_version text;

CREATE INDEX quote_item_quote_node_idx ON quote_item (quote_id, node_key);

CREATE TABLE quote_node (
  quote_id text NOT NULL REFERENCES quote (id) ON DELETE CASCADE,
  node_key text NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  skill_package_id text NOT NULL,
  skill_id text NOT NULL,
  skill_release_id text NOT NULL,
  skill_version text NOT NULL,
  content_hash text NOT NULL,
  output_slot text NOT NULL,
  output_index integer NOT NULL CHECK (output_index >= 0),
  shot_id text,
  reuse_key text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('batch', 'shot')),
  units integer NOT NULL CHECK (units > 0),
  depends_on jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(depends_on) = 'array'),
  permissions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(permissions) = 'array'),
  limits jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(limits) = 'object'),
  max_step_amount integer NOT NULL CHECK (max_step_amount >= 0),
  PRIMARY KEY (quote_id, node_key),
  CONSTRAINT quote_node_output_unique UNIQUE (quote_id, node_key, output_index)
);
CREATE INDEX quote_node_project_idx ON quote_node (project_id);

CREATE TABLE quote_input (
  quote_id text NOT NULL,
  node_key text NOT NULL,
  slot text NOT NULL,
  source text NOT NULL CHECK (source IN ('skill', 'asset', 'project')),
  from_key text NOT NULL,
  output_index integer NOT NULL CHECK (output_index >= 0),
  license_state text NOT NULL CHECK (license_state IN ('project', 'asset', 'produced')),
  asset_revision_id text,
  content_hash text,
  PRIMARY KEY (quote_id, node_key, slot, from_key),
  CONSTRAINT quote_input_node FOREIGN KEY (quote_id, node_key) REFERENCES quote_node (quote_id, node_key) ON DELETE CASCADE,
  CONSTRAINT quote_input_shape CHECK ((source = 'asset') = (asset_revision_id IS NOT NULL))
);
CREATE INDEX quote_input_quote_idx ON quote_input (quote_id);

CREATE FUNCTION quote_graph_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % is not allowed on %', TG_OP, TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER quote_node_no_update BEFORE UPDATE ON quote_node FOR EACH ROW EXECUTE FUNCTION quote_graph_append_only();
CREATE TRIGGER quote_node_no_delete BEFORE DELETE ON quote_node FOR EACH ROW EXECUTE FUNCTION quote_graph_append_only();
CREATE TRIGGER quote_node_no_truncate BEFORE TRUNCATE ON quote_node FOR EACH STATEMENT EXECUTE FUNCTION quote_graph_append_only();
CREATE TRIGGER quote_input_no_update BEFORE UPDATE ON quote_input FOR EACH ROW EXECUTE FUNCTION quote_graph_append_only();
CREATE TRIGGER quote_input_no_delete BEFORE DELETE ON quote_input FOR EACH ROW EXECUTE FUNCTION quote_graph_append_only();
CREATE TRIGGER quote_input_no_truncate BEFORE TRUNCATE ON quote_input FOR EACH STATEMENT EXECUTE FUNCTION quote_graph_append_only();

CREATE FUNCTION quote_graph_identity_guard() RETURNS trigger AS $$
BEGIN
  IF OLD.skill_plan_digest IS NOT NULL AND (
    NEW.skill_plan_digest IS DISTINCT FROM OLD.skill_plan_digest
    OR NEW.digest IS DISTINCT FROM OLD.digest
    OR NEW.total_amount IS DISTINCT FROM OLD.total_amount
    OR NEW.reserve_ceiling IS DISTINCT FROM OLD.reserve_ceiling
    OR NEW.rate_version IS DISTINCT FROM OLD.rate_version
    OR NEW.policy_version IS DISTINCT FROM OLD.policy_version
    OR NEW.skill_compile_version IS DISTINCT FROM OLD.skill_compile_version
  ) THEN
    RAISE EXCEPTION 'immutable: a frozen quote cannot change its digest, prices or bound versions' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER quote_graph_identity_stable BEFORE UPDATE ON quote FOR EACH ROW EXECUTE FUNCTION quote_graph_identity_guard();
