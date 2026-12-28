-- P2-04 frozen quotes (SQLite, node:sqlite).
-- A frozen quote binds the compiled skill graph: the combination versions, every node's route,
-- output ordinal, input licence and per-step ceiling, plus one row per input edge.
-- quote / quote_item gain nullable owner columns so a graph quote can never be built by a client:
-- the route and the price are resolved on the server from the rate card, and the resolved skill
-- plan keeps its own digest, which the confirm step re-checks.

ALTER TABLE quote ADD COLUMN skill_plan_digest TEXT;
ALTER TABLE quote ADD COLUMN skill_compile_version TEXT;
ALTER TABLE quote ADD COLUMN actor_user_id TEXT REFERENCES app_user (id) ON DELETE SET NULL;
ALTER TABLE quote ADD COLUMN permission_version INTEGER CHECK (permission_version IS NULL OR permission_version >= 1);
ALTER TABLE quote ADD COLUMN egress_policy TEXT CHECK (egress_policy IS NULL OR egress_policy IN ('external_allowed', 'internal_only'));
ALTER TABLE quote ADD COLUMN budget_limit_at_quote INTEGER CHECK (budget_limit_at_quote IS NULL OR budget_limit_at_quote >= 0);
ALTER TABLE quote ADD COLUMN committed_at_quote INTEGER CHECK (committed_at_quote IS NULL OR committed_at_quote >= 0);
ALTER TABLE quote ADD COLUMN quoted_at TEXT;

ALTER TABLE quote_item ADD COLUMN node_key TEXT;
ALTER TABLE quote_item ADD COLUMN skill_release_id TEXT;
ALTER TABLE quote_item ADD COLUMN skill_version TEXT;
ALTER TABLE quote_item ADD COLUMN output_slot TEXT;
ALTER TABLE quote_item ADD COLUMN output_index INTEGER CHECK (output_index IS NULL OR output_index >= 0);
ALTER TABLE quote_item ADD COLUMN variant TEXT;
ALTER TABLE quote_item ADD COLUMN rate_unit TEXT;
ALTER TABLE quote_item ADD COLUMN minimum_charge INTEGER CHECK (minimum_charge IS NULL OR minimum_charge >= 0);
ALTER TABLE quote_item ADD COLUMN channel_id TEXT;
ALTER TABLE quote_item ADD COLUMN region TEXT;
ALTER TABLE quote_item ADD COLUMN model_id TEXT;
ALTER TABLE quote_item ADD COLUMN model_version TEXT;

CREATE INDEX quote_item_quote_node_idx ON quote_item (quote_id, node_key);

-- Frozen nodes: one row per compiled node, append-only. The ordinal is the dispatch order the
-- compiler produced, so a worker can verify it quotes the same graph version.
CREATE TABLE quote_node (
  quote_id TEXT NOT NULL REFERENCES quote (id) ON DELETE CASCADE,
  node_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  skill_package_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  skill_release_id TEXT NOT NULL,
  skill_version TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  output_slot TEXT NOT NULL,
  output_index INTEGER NOT NULL CHECK (output_index >= 0),
  shot_id TEXT,
  reuse_key TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('batch', 'shot')),
  units INTEGER NOT NULL CHECK (units > 0),
  depends_on TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(depends_on) AND json_type(depends_on) = 'array'),
  permissions TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(permissions) AND json_type(permissions) = 'array'),
  limits TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(limits) AND json_type(limits) = 'object'),
  max_step_amount INTEGER NOT NULL CHECK (max_step_amount >= 0),
  primary key (quote_id, node_key),
  CONSTRAINT quote_node_output_unique UNIQUE (quote_id, node_key, output_index)
) STRICT;
CREATE INDEX quote_node_project_idx ON quote_node (project_id);

-- Frozen input edges: which output feeds which node, by source kind. A future product is frozen
-- as (step, output index) rather than as a file, so the batch can bind it only in that slot.
CREATE TABLE quote_input (
  quote_id TEXT NOT NULL,
  node_key TEXT NOT NULL,
  slot TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('skill', 'asset', 'project')),
  from_key TEXT NOT NULL,
  output_index INTEGER NOT NULL CHECK (output_index >= 0),
  license_state TEXT NOT NULL CHECK (license_state IN ('project', 'asset', 'produced')),
  asset_revision_id TEXT,
  content_hash TEXT,
  primary key (quote_id, node_key, slot, from_key),
  CONSTRAINT quote_input_node FOREIGN KEY (quote_id, node_key) REFERENCES quote_node (quote_id, node_key) ON DELETE CASCADE,
  CONSTRAINT quote_input_shape CHECK (
    (source = 'asset') = (asset_revision_id IS NOT NULL)
  )
) STRICT;
CREATE INDEX quote_input_quote_idx ON quote_input (quote_id);

CREATE TRIGGER quote_node_no_update BEFORE UPDATE ON quote_node
BEGIN
  SELECT RAISE(ABORT, 'append-only: UPDATE is not allowed on quote_node');
END;
CREATE TRIGGER quote_node_no_delete BEFORE DELETE ON quote_node
BEGIN
  SELECT RAISE(ABORT, 'append-only: DELETE is not allowed on quote_node');
END;
CREATE TRIGGER quote_node_no_replace BEFORE INSERT ON quote_node
WHEN EXISTS (SELECT 1 FROM quote_node WHERE quote_id = NEW.quote_id AND node_key = NEW.node_key)
BEGIN
  SELECT RAISE(ABORT, 'append-only: quote_node rows cannot be replaced');
END;

CREATE TRIGGER quote_input_no_update BEFORE UPDATE ON quote_input
BEGIN
  SELECT RAISE(ABORT, 'append-only: UPDATE is not allowed on quote_input');
END;
CREATE TRIGGER quote_input_no_delete BEFORE DELETE ON quote_input
BEGIN
  SELECT RAISE(ABORT, 'append-only: DELETE is not allowed on quote_input');
END;
CREATE TRIGGER quote_input_no_replace BEFORE INSERT ON quote_input
WHEN EXISTS (
  SELECT 1 FROM quote_input
  WHERE quote_id = NEW.quote_id AND node_key = NEW.node_key AND slot = NEW.slot AND from_key = NEW.from_key
)
BEGIN
  SELECT RAISE(ABORT, 'append-only: quote_input rows cannot be replaced');
END;

-- A graph quote is immutable in the parts that decide money and authority.
CREATE TRIGGER quote_graph_identity_stable BEFORE UPDATE ON quote
WHEN OLD.skill_plan_digest IS NOT NULL AND (
  NEW.skill_plan_digest IS NOT OLD.skill_plan_digest
  OR NEW.digest IS NOT OLD.digest
  OR NEW.total_amount IS NOT OLD.total_amount
  OR NEW.reserve_ceiling IS NOT OLD.reserve_ceiling
  OR NEW.rate_version IS NOT OLD.rate_version
  OR NEW.policy_version IS NOT OLD.policy_version
  OR NEW.skill_compile_version IS NOT OLD.skill_compile_version
)
BEGIN
  SELECT RAISE(ABORT, 'immutable: a frozen quote cannot change its digest, prices or bound versions');
END;
