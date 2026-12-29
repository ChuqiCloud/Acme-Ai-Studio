-- P2-07 batch dispatch and progress (SQLite, node:sqlite). Same contract as the PostgreSQL
-- migration: one batch per confirmed quote, one state-machine row per frozen node, and the
-- dependency edges copied from the frozen graph. A succeeded node is final (trigger).
CREATE TABLE batch (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  quote_id TEXT NOT NULL REFERENCES quote (id) ON DELETE CASCADE,
  reservation_id TEXT REFERENCES budget_reservation (id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'partial', 'failed', 'cancelled')),
  total_nodes INTEGER NOT NULL DEFAULT 0 CHECK (total_nodes >= 0),
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  completed_at TEXT,
  CONSTRAINT batch_quote_unique UNIQUE (quote_id),
  CONSTRAINT batch_quote_project FOREIGN KEY (quote_id, project_id) REFERENCES quote (id, project_id) ON DELETE CASCADE
);
CREATE INDEX batch_project_idx ON batch (project_id);
CREATE TABLE batch_node (
  batch_id TEXT NOT NULL REFERENCES batch (id) ON DELETE CASCADE,
  node_key TEXT NOT NULL,
  project_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  skill_package_id TEXT NOT NULL,
  skill_release_id TEXT NOT NULL,
  skill_version TEXT NOT NULL,
  shot_id TEXT,
  output_slot TEXT NOT NULL,
  output_index INTEGER NOT NULL CHECK (output_index >= 0),
  max_step_amount INTEGER NOT NULL CHECK (max_step_amount >= 0),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready', 'submitting', 'succeeded', 'failed', 'blocked', 'cancelled')),
  job_id TEXT REFERENCES job (id) ON DELETE SET NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  result_ref TEXT,
  result_checksum TEXT,
  error_code TEXT,
  blocked_reason TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (batch_id, node_key),
  CONSTRAINT batch_node_job_unique UNIQUE (job_id),
  CONSTRAINT batch_node_output_unique UNIQUE (batch_id, output_slot, output_index, shot_id)
);
CREATE INDEX batch_node_project_idx ON batch_node (project_id, state);
CREATE INDEX batch_node_batch_state_idx ON batch_node (batch_id, state, ordinal);
CREATE TABLE batch_node_dependency (
  batch_id TEXT NOT NULL,
  node_key TEXT NOT NULL,
  depends_on TEXT NOT NULL,
  PRIMARY KEY (batch_id, node_key, depends_on),
  CONSTRAINT batch_dependency_node FOREIGN KEY (batch_id, node_key) REFERENCES batch_node (batch_id, node_key) ON DELETE CASCADE,
  CONSTRAINT batch_dependency_parent FOREIGN KEY (batch_id, depends_on) REFERENCES batch_node (batch_id, node_key) ON DELETE CASCADE,
  CONSTRAINT batch_dependency_no_self CHECK (node_key <> depends_on)
);
CREATE INDEX batch_dependency_parent_idx ON batch_node_dependency (batch_id, depends_on);
CREATE TRIGGER batch_node_no_reopen BEFORE UPDATE ON batch_node
WHEN OLD.state IN ('succeeded', 'cancelled', 'blocked') AND NEW.state IS NOT OLD.state
BEGIN
  SELECT RAISE(ABORT, 'immutable: a settled batch node cannot change state');
END;