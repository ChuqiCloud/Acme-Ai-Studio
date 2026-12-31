ALTER TABLE agent_planning_config ADD COLUMN auto_approve_paid integer NOT NULL DEFAULT 0 CHECK (auto_approve_paid IN (0, 1));

CREATE TABLE agent_action_request (
  id text NOT NULL PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  turn_id text REFERENCES conversation_turn (id) ON DELETE SET NULL,
  requested_by text REFERENCES app_user (id) ON DELETE SET NULL,
  tool_name text NOT NULL CHECK (length(btrim(tool_name)) > 0),
  title text NOT NULL DEFAULT '',
  summary text NOT NULL DEFAULT '',
  args_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'executing', 'executed', 'failed', 'cancelled')),
  result_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_action_request_conv_idx ON agent_action_request (conversation_id, created_at DESC);
CREATE INDEX agent_action_request_proj_idx ON agent_action_request (project_id, status);
