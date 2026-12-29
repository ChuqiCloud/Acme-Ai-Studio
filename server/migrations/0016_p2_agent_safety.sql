-- P2-09 Agent safety: an instance switch, a tool/usage metric counter and a retention window for
-- that telemetry, kept beside the existing planning config so one administrator action covers them.
--
-- The switch is separate from the cost allowances: allowances decide whether paid planning may
-- spend, the switch decides whether the Agent is available at all. Disabling it leaves history,
-- plans and audit rows exactly as they are; it only refuses new turns.
ALTER TABLE agent_planning_config ADD COLUMN agent_enabled integer NOT NULL DEFAULT 1 CHECK (agent_enabled IN (0, 1));
-- Retention applies to telemetry (agent_usage_metric), never to the audit trail: agent_tool_audit is
-- append-only and stays that way, because an audit row that can be deleted is not an audit row.
ALTER TABLE agent_planning_config ADD COLUMN telemetry_retention_days integer NOT NULL DEFAULT 90 CHECK (telemetry_retention_days >= 1);
-- How much of a tool call an audit row may keep: codes_only stores the result code and the operator,
-- which is the default so a prompt body or a draft excerpt is never copied into the audit table.
ALTER TABLE agent_planning_config ADD COLUMN audit_detail_mode text NOT NULL DEFAULT 'codes_only' CHECK (audit_detail_mode IN ('codes_only', 'keys_and_codes'));

CREATE TABLE agent_usage_metric (
  id text NOT NULL PRIMARY KEY,
  project_id text REFERENCES project (id) ON DELETE SET NULL,
  conversation_id text REFERENCES conversation (id) ON DELETE SET NULL,
  turn_id text REFERENCES conversation_turn (id) ON DELETE SET NULL,
  actor_user_id text REFERENCES app_user (id) ON DELETE SET NULL,
  metric text NOT NULL CHECK (metric IN ('tool_call', 'tool_blocked', 'turn_started', 'turn_completed', 'turn_failed', 'turn_cancelled')),
  tool_name text,
  result_code text,
  model_id text,
  zone text CHECK (zone IS NULL OR zone IN ('internal', 'external')),
  tokens_in integer NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out integer NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  cost_minor integer NOT NULL DEFAULT 0 CHECK (cost_minor >= 0),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_usage_metric_project_idx ON agent_usage_metric (project_id, occurred_at);
CREATE INDEX agent_usage_metric_conversation_idx ON agent_usage_metric (conversation_id, occurred_at);
CREATE INDEX agent_usage_metric_metric_idx ON agent_usage_metric (occurred_at, metric);

CREATE FUNCTION agent_usage_metric_no_update() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % is not allowed on agent_usage_metric', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER agent_usage_metric_stable BEFORE UPDATE ON agent_usage_metric FOR EACH ROW EXECUTE FUNCTION agent_usage_metric_no_update();
CREATE TRIGGER agent_usage_metric_no_truncate BEFORE TRUNCATE ON agent_usage_metric FOR EACH STATEMENT EXECUTE FUNCTION agent_usage_metric_no_update();
