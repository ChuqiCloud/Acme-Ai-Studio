-- P2-07 batch dispatch and progress (PostgreSQL).
-- A confirmed quote becomes a batch: one row per frozen node with its own state machine, and the
-- dependency edges copied from the frozen graph, so a worker can schedule in dependency order, keep
-- a successful node's output when a sibling fails, and cancel only what has not been submitted.
--
-- Invariants enforced by the schema:
-- - one batch per quote (a confirmed quote is dispatched once; replays read the same batch).
-- - a terminal successful node never moves again, so a produced candidate cannot be withdrawn by a
--   later cancellation or a retried sibling (trigger, both drivers).
-- - dependencies point at nodes of the same batch, so a batch is a closed graph.
CREATE TABLE batch (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  quote_id text NOT NULL REFERENCES quote (id) ON DELETE CASCADE,
  reservation_id text REFERENCES budget_reservation (id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'partial', 'failed', 'cancelled')),
  total_nodes integer NOT NULL DEFAULT 0 CHECK (total_nodes >= 0),
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CONSTRAINT batch_quote_unique UNIQUE (quote_id),
  CONSTRAINT batch_quote_project FOREIGN KEY (quote_id, project_id) REFERENCES quote (id, project_id) ON DELETE CASCADE
);
CREATE INDEX batch_project_idx ON batch (project_id);
CREATE TABLE batch_node (
  batch_id text NOT NULL REFERENCES batch (id) ON DELETE CASCADE,
  node_key text NOT NULL,
  project_id text NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  skill_package_id text NOT NULL,
  skill_release_id text NOT NULL,
  skill_version text NOT NULL,
  shot_id text,
  output_slot text NOT NULL,
  output_index integer NOT NULL CHECK (output_index >= 0),
  max_step_amount integer NOT NULL CHECK (max_step_amount >= 0),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready', 'submitting', 'succeeded', 'failed', 'blocked', 'cancelled')),
  job_id text REFERENCES job (id) ON DELETE SET NULL,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  result_ref text,
  result_checksum text,
  error_code text,
  blocked_reason text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (batch_id, node_key),
  CONSTRAINT batch_node_job_unique UNIQUE (job_id),
  CONSTRAINT batch_node_output_unique UNIQUE (batch_id, output_slot, output_index, shot_id)
);
CREATE INDEX batch_node_project_idx ON batch_node (project_id, state);
CREATE INDEX batch_node_batch_state_idx ON batch_node (batch_id, state, ordinal);
CREATE TABLE batch_node_dependency (
  batch_id text NOT NULL,
  node_key text NOT NULL,
  depends_on text NOT NULL,
  PRIMARY KEY (batch_id, node_key, depends_on),
  CONSTRAINT batch_dependency_node FOREIGN KEY (batch_id, node_key) REFERENCES batch_node (batch_id, node_key) ON DELETE CASCADE,
  CONSTRAINT batch_dependency_parent FOREIGN KEY (batch_id, depends_on) REFERENCES batch_node (batch_id, node_key) ON DELETE CASCADE,
  CONSTRAINT batch_dependency_no_self CHECK (node_key <> depends_on)
);
CREATE INDEX batch_dependency_parent_idx ON batch_node_dependency (batch_id, depends_on);
CREATE FUNCTION batch_node_terminal_guard() RETURNS trigger AS $$
BEGIN
  -- A produced candidate is kept: once a node succeeded its row is final, so a later failure of a
  -- sibling, a retry or a cancellation can never erase the output that was already paid for.
  IF OLD.state = 'succeeded' AND NEW.state IS DISTINCT FROM OLD.state THEN
    RAISE EXCEPTION 'immutable: a succeeded batch node cannot change state' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.state IN ('cancelled', 'blocked') AND NEW.state IS DISTINCT FROM OLD.state THEN
    RAISE EXCEPTION 'immutable: a settled batch node cannot change state' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER batch_node_no_reopen BEFORE UPDATE ON batch_node FOR EACH ROW EXECUTE FUNCTION batch_node_terminal_guard();