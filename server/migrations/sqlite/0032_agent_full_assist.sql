ALTER TABLE agent_planning_config ADD COLUMN auto_approve_paid INTEGER NOT NULL DEFAULT 0 CHECK (auto_approve_paid IN (0, 1));

CREATE TABLE agent_action_request (
  id TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  turn_id TEXT REFERENCES conversation_turn (id) ON DELETE SET NULL,
  requested_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  tool_name TEXT NOT NULL CHECK (length(trim(tool_name)) > 0),
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  args_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(args_json) AND json_type(args_json) = 'object'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'executing', 'executed', 'failed', 'cancelled')),
  result_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(result_json) AND json_type(result_json) = 'object'),
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX agent_action_request_conv_idx ON agent_action_request (conversation_id, created_at DESC);
CREATE INDEX agent_action_request_proj_idx ON agent_action_request (project_id, status);
