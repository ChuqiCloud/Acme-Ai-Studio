-- P2-01 Agent conversations (SQLite mirror). Same tables, checks and append-only guarantees.

CREATE TABLE agent_planning_config (
  id TEXT NOT NULL PRIMARY KEY CHECK (id = 'default'),
  channel_id TEXT REFERENCES provider_channel (id) ON DELETE SET NULL,
  model_id TEXT,
  model_version TEXT,
  region TEXT,
  operation TEXT NOT NULL DEFAULT 'text.chat' CHECK (length(trim(operation)) > 0),
  conversation_cost_limit_minor INTEGER NOT NULL DEFAULT 0 CHECK (conversation_cost_limit_minor >= 0),
  turn_cost_limit_minor INTEGER NOT NULL DEFAULT 0 CHECK (turn_cost_limit_minor >= 0),
  max_context_chars INTEGER NOT NULL DEFAULT 24000 CHECK (max_context_chars > 0),
  max_tool_calls_per_turn INTEGER NOT NULL DEFAULT 8 CHECK (max_tool_calls_per_turn >= 0),
  max_output_tokens INTEGER NOT NULL DEFAULT 2048 CHECK (max_output_tokens > 0),
  turn_timeout_ms INTEGER NOT NULL DEFAULT 60000 CHECK (turn_timeout_ms > 0),
  updated_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE TABLE conversation (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  episode_id TEXT REFERENCES episode (id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT '' CHECK (length(title) <= 200),
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  context_version INTEGER NOT NULL DEFAULT 1 CHECK (context_version > 0),
  last_plan_id TEXT,
  next_event_seq INTEGER NOT NULL DEFAULT 0 CHECK (next_event_seq >= 0),
  planning_cost_minor INTEGER NOT NULL DEFAULT 0 CHECK (planning_cost_minor >= 0),
  planning_tokens_in INTEGER NOT NULL DEFAULT 0 CHECK (planning_tokens_in >= 0),
  planning_tokens_out INTEGER NOT NULL DEFAULT 0 CHECK (planning_tokens_out >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX conversation_project_idx ON conversation (project_id, created_at);
CREATE INDEX conversation_creator_idx ON conversation (created_by);

CREATE TABLE conversation_turn (
  id TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  actor_user_id TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  client_message_id TEXT NOT NULL CHECK (length(trim(client_message_id)) > 0),
  text TEXT NOT NULL CHECK (length(text) > 0),
  context_version INTEGER NOT NULL DEFAULT 1,
  previous_plan_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  model_id TEXT,
  model_version TEXT,
  channel_id TEXT,
  route_id TEXT,
  region TEXT,
  zone TEXT CHECK (zone IS NULL OR zone IN ('internal', 'external')),
  skill_id TEXT NOT NULL DEFAULT 'agent.chat',
  operation TEXT NOT NULL DEFAULT 'text.chat',
  rate_version TEXT,
  tokens_in INTEGER NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out INTEGER NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  tokens_cache_read INTEGER NOT NULL DEFAULT 0 CHECK (tokens_cache_read >= 0),
  tokens_cache_write INTEGER NOT NULL DEFAULT 0 CHECK (tokens_cache_write >= 0),
  planning_cost_minor INTEGER NOT NULL DEFAULT 0 CHECK (planning_cost_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  error_code TEXT,
  error_message TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT conversation_turn_client_message_unique UNIQUE (conversation_id, client_message_id)
) STRICT;
CREATE INDEX conversation_turn_conversation_idx ON conversation_turn (conversation_id, created_at);
CREATE INDEX conversation_turn_status_idx ON conversation_turn (status);

CREATE TABLE conversation_message (
  id TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  turn_id TEXT REFERENCES conversation_turn (id) ON DELETE SET NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool', 'system')),
  content TEXT NOT NULL DEFAULT '',
  content_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(content_json) AND json_type(content_json) = 'object'),
  stop_reason TEXT,
  tokens_input INTEGER,
  tokens_output INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT conversation_message_seq_unique UNIQUE (conversation_id, seq)
) STRICT;
CREATE INDEX conversation_message_turn_idx ON conversation_message (turn_id);

CREATE TABLE conversation_event (
  id TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  turn_id TEXT REFERENCES conversation_turn (id) ON DELETE SET NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  type TEXT NOT NULL CHECK (length(trim(type)) > 0),
  payload TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload) AND json_type(payload) = 'object'),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT conversation_event_seq_unique UNIQUE (conversation_id, seq)
) STRICT;
CREATE INDEX conversation_event_turn_idx ON conversation_event (turn_id, seq);

CREATE TABLE conversation_plan (
  id TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  turn_id TEXT REFERENCES conversation_turn (id) ON DELETE SET NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'superseded', 'accepted')),
  scope TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(scope) AND json_type(scope) = 'object'),
  content TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(content) AND json_type(content) = 'object'),
  digest TEXT NOT NULL CHECK (length(digest) >= 8),
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT conversation_plan_version_unique UNIQUE (conversation_id, version)
) STRICT;
CREATE INDEX conversation_plan_project_idx ON conversation_plan (project_id, version);

CREATE TABLE agent_tool_audit (
  id TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT REFERENCES conversation (id) ON DELETE SET NULL,
  turn_id TEXT REFERENCES conversation_turn (id) ON DELETE SET NULL,
  project_id TEXT REFERENCES project (id) ON DELETE SET NULL,
  actor_user_id TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  tool_name TEXT NOT NULL CHECK (length(trim(tool_name)) > 0),
  object_id TEXT,
  object_version TEXT,
  route_id TEXT,
  result_code TEXT NOT NULL CHECK (length(trim(result_code)) > 0),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  detail TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail) AND json_type(detail) = 'object'),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX agent_tool_audit_conversation_idx ON agent_tool_audit (conversation_id, created_at);
CREATE INDEX agent_tool_audit_project_idx ON agent_tool_audit (project_id, created_at);

CREATE TABLE agent_planning_config_audit (
  id TEXT NOT NULL PRIMARY KEY,
  actor_user_id TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  action TEXT NOT NULL CHECK (action IN ('created', 'updated')),
  before TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(before) AND json_type(before) = 'object'),
  after TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(after) AND json_type(after) = 'object'),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX agent_planning_config_audit_created_idx ON agent_planning_config_audit (created_at);

CREATE TRIGGER conversation_event_no_update BEFORE UPDATE ON conversation_event
BEGIN
  SELECT RAISE(ABORT, 'append-only: conversation_event rows cannot be modified');
END;
CREATE TRIGGER conversation_event_no_delete BEFORE DELETE ON conversation_event
BEGIN
  SELECT RAISE(ABORT, 'append-only: conversation_event rows cannot be deleted');
END;
CREATE TRIGGER agent_tool_audit_no_update BEFORE UPDATE ON agent_tool_audit
BEGIN
  SELECT RAISE(ABORT, 'append-only: agent_tool_audit rows cannot be modified');
END;
CREATE TRIGGER agent_tool_audit_no_delete BEFORE DELETE ON agent_tool_audit
BEGIN
  SELECT RAISE(ABORT, 'append-only: agent_tool_audit rows cannot be deleted');
END;

CREATE TRIGGER conversation_plan_content_stable BEFORE UPDATE ON conversation_plan
WHEN NEW.id <> OLD.id OR NEW.conversation_id <> OLD.conversation_id OR NEW.version <> OLD.version
  OR NEW.digest <> OLD.digest OR NEW.content <> OLD.content OR NEW.scope <> OLD.scope
BEGIN
  SELECT RAISE(ABORT, 'immutable: conversation_plan content cannot be modified; create a new version');
END;

CREATE TRIGGER agent_planning_config_audit_no_update BEFORE UPDATE ON agent_planning_config_audit
BEGIN
  SELECT RAISE(ABORT, 'append-only: agent_planning_config_audit rows cannot be modified');
END;
CREATE TRIGGER agent_planning_config_audit_no_delete BEFORE DELETE ON agent_planning_config_audit
BEGIN
  SELECT RAISE(ABORT, 'append-only: agent_planning_config_audit rows cannot be deleted');
END;
