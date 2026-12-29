-- P2-09 Agent safety (SQLite mirror of migrations/0016_p2_agent_safety.sql).
-- The instance switch is separate from the cost allowances: allowances decide whether paid planning
-- may spend, the switch decides whether the Agent is available at all. Disabling it keeps history,
-- plans and audit rows untouched and only refuses new turns.
ALTER TABLE agent_planning_config ADD COLUMN agent_enabled INTEGER NOT NULL DEFAULT 1 CHECK (agent_enabled IN (0, 1));
-- Retention applies to telemetry (agent_usage_metric), never to the audit trail: agent_tool_audit is
-- append-only and stays that way, because an audit row that can be deleted is not an audit row.
ALTER TABLE agent_planning_config ADD COLUMN telemetry_retention_days INTEGER NOT NULL DEFAULT 90 CHECK (telemetry_retention_days >= 1);
-- codes_only keeps the operator and the result code, so a prompt body or a draft excerpt is never
-- copied into the audit table by default.
ALTER TABLE agent_planning_config ADD COLUMN audit_detail_mode TEXT NOT NULL DEFAULT 'codes_only' CHECK (audit_detail_mode IN ('codes_only', 'keys_and_codes'));

CREATE TABLE agent_usage_metric (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT REFERENCES project (id) ON DELETE SET NULL,
  conversation_id TEXT REFERENCES conversation (id) ON DELETE SET NULL,
  turn_id TEXT REFERENCES conversation_turn (id) ON DELETE SET NULL,
  actor_user_id TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  metric TEXT NOT NULL CHECK (metric IN ('tool_call', 'tool_blocked', 'turn_started', 'turn_completed', 'turn_failed', 'turn_cancelled')),
  tool_name TEXT,
  result_code TEXT,
  model_id TEXT,
  zone TEXT CHECK (zone IS NULL OR zone IN ('internal', 'external')),
  tokens_in INTEGER NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out INTEGER NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  cost_minor INTEGER NOT NULL DEFAULT 0 CHECK (cost_minor >= 0),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX agent_usage_metric_project_idx ON agent_usage_metric (project_id, occurred_at);
CREATE INDEX agent_usage_metric_conversation_idx ON agent_usage_metric (conversation_id, occurred_at);
CREATE INDEX agent_usage_metric_metric_idx ON agent_usage_metric (occurred_at, metric);

CREATE TRIGGER agent_usage_metric_no_update
  BEFORE UPDATE ON agent_usage_metric
BEGIN
  SELECT RAISE(ABORT, 'append-only: agent_usage_metric rows cannot be modified');
END;
