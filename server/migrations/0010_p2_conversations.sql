-- P2-01 Agent conversations: project-scoped conversations, turns, persisted messages, an
-- append-only cursor-ordered event log, plan revisions and read-only tool audit (PostgreSQL).
-- Architecture 08: a conversation belongs to a project and is addressed by an unpredictable ID
-- under the project ACL. Every request reloads the actor and project permissions from the
-- database; events are read by monotonically increasing sequence (cursor) so a reconnect never
-- re-runs inference or re-submits a turn. Planning usage is tracked per conversation/turn and
-- is listed separately from production quotes and ledger entries.

CREATE TABLE agent_planning_config (
  id text NOT NULL PRIMARY KEY CHECK (id = 'default'),
  channel_id text REFERENCES provider_channel (id) ON DELETE SET NULL,
  model_id text,
  model_version text,
  region text,
  operation text NOT NULL DEFAULT 'text.chat' CHECK (length(btrim(operation)) > 0),
  conversation_cost_limit_minor integer NOT NULL DEFAULT 0 CHECK (conversation_cost_limit_minor >= 0),
  turn_cost_limit_minor integer NOT NULL DEFAULT 0 CHECK (turn_cost_limit_minor >= 0),
  max_context_chars integer NOT NULL DEFAULT 24000 CHECK (max_context_chars > 0),
  max_tool_calls_per_turn integer NOT NULL DEFAULT 8 CHECK (max_tool_calls_per_turn >= 0),
  max_output_tokens integer NOT NULL DEFAULT 2048 CHECK (max_output_tokens > 0),
  turn_timeout_ms integer NOT NULL DEFAULT 60000 CHECK (turn_timeout_ms > 0),
  updated_by text REFERENCES app_user (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE conversation (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  episode_id text REFERENCES episode (id) ON DELETE SET NULL,
  title text NOT NULL DEFAULT '' CHECK (length(title) <= 200),
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  context_version integer NOT NULL DEFAULT 1 CHECK (context_version > 0),
  last_plan_id text,
  next_event_seq integer NOT NULL DEFAULT 0 CHECK (next_event_seq >= 0),
  planning_cost_minor integer NOT NULL DEFAULT 0 CHECK (planning_cost_minor >= 0),
  planning_tokens_in integer NOT NULL DEFAULT 0 CHECK (planning_tokens_in >= 0),
  planning_tokens_out integer NOT NULL DEFAULT 0 CHECK (planning_tokens_out >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversation_project_idx ON conversation (project_id, created_at);
CREATE INDEX conversation_creator_idx ON conversation (created_by);

CREATE TABLE conversation_turn (
  id text NOT NULL PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  actor_user_id text REFERENCES app_user (id) ON DELETE SET NULL,
  client_message_id text NOT NULL CHECK (length(btrim(client_message_id)) > 0),
  text text NOT NULL CHECK (length(text) > 0),
  context_version integer NOT NULL DEFAULT 1,
  previous_plan_id text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  model_id text,
  model_version text,
  channel_id text,
  route_id text,
  region text,
  zone text CHECK (zone IS NULL OR zone IN ('internal', 'external')),
  skill_id text NOT NULL DEFAULT 'agent.chat',
  operation text NOT NULL DEFAULT 'text.chat',
  rate_version text,
  tokens_in integer NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out integer NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  tokens_cache_read integer NOT NULL DEFAULT 0 CHECK (tokens_cache_read >= 0),
  tokens_cache_write integer NOT NULL DEFAULT 0 CHECK (tokens_cache_write >= 0),
  planning_cost_minor integer NOT NULL DEFAULT 0 CHECK (planning_cost_minor >= 0),
  currency text NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  error_code text,
  error_message text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT conversation_turn_client_message_unique UNIQUE (conversation_id, client_message_id)
);
CREATE INDEX conversation_turn_conversation_idx ON conversation_turn (conversation_id, created_at);
CREATE INDEX conversation_turn_status_idx ON conversation_turn (status);

CREATE TABLE conversation_message (
  id text NOT NULL PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  turn_id text REFERENCES conversation_turn (id) ON DELETE SET NULL,
  seq integer NOT NULL CHECK (seq > 0),
  role text NOT NULL CHECK (role IN ('user', 'assistant', 'tool', 'system')),
  content text NOT NULL DEFAULT '',
  content_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(content_json) = 'object'),
  stop_reason text,
  tokens_input integer,
  tokens_output integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT conversation_message_seq_unique UNIQUE (conversation_id, seq)
);
CREATE INDEX conversation_message_turn_idx ON conversation_message (turn_id);

CREATE TABLE conversation_event (
  id text NOT NULL PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  turn_id text REFERENCES conversation_turn (id) ON DELETE SET NULL,
  seq integer NOT NULL CHECK (seq > 0),
  type text NOT NULL CHECK (length(btrim(type)) > 0),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT conversation_event_seq_unique UNIQUE (conversation_id, seq)
);
CREATE INDEX conversation_event_turn_idx ON conversation_event (turn_id, seq);

CREATE TABLE conversation_plan (
  id text NOT NULL PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  turn_id text REFERENCES conversation_turn (id) ON DELETE SET NULL,
  version integer NOT NULL CHECK (version > 0),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'superseded', 'accepted')),
  scope jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(scope) = 'object'),
  content jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(content) = 'object'),
  digest text NOT NULL CHECK (length(digest) >= 8),
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT conversation_plan_version_unique UNIQUE (conversation_id, version)
);
CREATE INDEX conversation_plan_project_idx ON conversation_plan (project_id, version);

CREATE TABLE agent_tool_audit (
  id text NOT NULL PRIMARY KEY,
  conversation_id text REFERENCES conversation (id) ON DELETE SET NULL,
  turn_id text REFERENCES conversation_turn (id) ON DELETE SET NULL,
  project_id text REFERENCES project (id) ON DELETE SET NULL,
  actor_user_id text REFERENCES app_user (id) ON DELETE SET NULL,
  tool_name text NOT NULL CHECK (length(btrim(tool_name)) > 0),
  object_id text,
  object_version text,
  route_id text,
  result_code text NOT NULL CHECK (length(btrim(result_code)) > 0),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_tool_audit_conversation_idx ON agent_tool_audit (conversation_id, created_at);
CREATE INDEX agent_tool_audit_project_idx ON agent_tool_audit (project_id, created_at);

CREATE TABLE agent_planning_config_audit (
  id text NOT NULL PRIMARY KEY,
  actor_user_id text REFERENCES app_user (id) ON DELETE SET NULL,
  action text NOT NULL CHECK (action IN ('created', 'updated')),
  before jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(before) = 'object'),
  after jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(after) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_planning_config_audit_created_idx ON agent_planning_config_audit (created_at);

CREATE FUNCTION conversation_event_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % is not allowed on %', TG_OP, TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER conversation_event_no_update BEFORE UPDATE ON conversation_event FOR EACH ROW EXECUTE FUNCTION conversation_event_append_only();
CREATE TRIGGER conversation_event_no_delete BEFORE DELETE ON conversation_event FOR EACH ROW EXECUTE FUNCTION conversation_event_append_only();
CREATE TRIGGER conversation_event_no_truncate BEFORE TRUNCATE ON conversation_event FOR EACH STATEMENT EXECUTE FUNCTION conversation_event_append_only();

CREATE FUNCTION agent_tool_audit_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % is not allowed on %', TG_OP, TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER agent_tool_audit_no_update BEFORE UPDATE ON agent_tool_audit FOR EACH ROW EXECUTE FUNCTION agent_tool_audit_append_only();
CREATE TRIGGER agent_tool_audit_no_delete BEFORE DELETE ON agent_tool_audit FOR EACH ROW EXECUTE FUNCTION agent_tool_audit_append_only();
CREATE TRIGGER agent_tool_audit_no_truncate BEFORE TRUNCATE ON agent_tool_audit FOR EACH STATEMENT EXECUTE FUNCTION agent_tool_audit_append_only();

CREATE FUNCTION conversation_plan_content_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.conversation_id <> OLD.conversation_id OR NEW.version <> OLD.version
     OR NEW.digest <> OLD.digest OR NEW.content::text <> OLD.content::text OR NEW.scope::text <> OLD.scope::text THEN
    RAISE EXCEPTION 'immutable: conversation_plan content cannot be modified; create a new version' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER conversation_plan_content_stable BEFORE UPDATE ON conversation_plan FOR EACH ROW EXECUTE FUNCTION conversation_plan_content_guard();

CREATE TRIGGER agent_planning_config_audit_no_update BEFORE UPDATE ON agent_planning_config_audit FOR EACH ROW EXECUTE FUNCTION agent_tool_audit_append_only();
CREATE TRIGGER agent_planning_config_audit_no_delete BEFORE DELETE ON agent_planning_config_audit FOR EACH ROW EXECUTE FUNCTION agent_tool_audit_append_only();
CREATE TRIGGER agent_planning_config_audit_no_truncate BEFORE TRUNCATE ON agent_planning_config_audit FOR EACH STATEMENT EXECUTE FUNCTION agent_tool_audit_append_only();
