-- P2-02 plan schemas (SQLite mirror). Same tables, checks and append-only guarantees.

CREATE TABLE plan_locked_span (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  revision_id TEXT NOT NULL,
  paragraph_id TEXT NOT NULL,
  start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
  end_offset INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('dialogue', 'ad_copy', 'fact')),
  excerpt TEXT NOT NULL CHECK (length(trim(excerpt)) > 0),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT plan_locked_span_range CHECK (end_offset > start_offset),
  CONSTRAINT plan_locked_span_paragraph FOREIGN KEY (revision_id, paragraph_id)
    REFERENCES script_paragraph (revision_id, paragraph_id) ON DELETE CASCADE,
  CONSTRAINT plan_locked_span_unique UNIQUE (revision_id, paragraph_id, start_offset, end_offset, kind)
) STRICT;
CREATE INDEX plan_locked_span_project_idx ON plan_locked_span (project_id);
CREATE INDEX plan_locked_span_revision_idx ON plan_locked_span (revision_id);

CREATE TABLE plan_locked_fact (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  label TEXT NOT NULL CHECK (length(trim(label)) > 0),
  value TEXT NOT NULL CHECK (length(trim(value)) > 0),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  source TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT plan_locked_fact_unique UNIQUE (project_id, label, content_hash)
) STRICT;
CREATE INDEX plan_locked_fact_project_idx ON plan_locked_fact (project_id);

CREATE TABLE agent_draft_attempt (
  id TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT REFERENCES conversation (id) ON DELETE SET NULL,
  turn_id TEXT REFERENCES conversation_turn (id) ON DELETE SET NULL,
  project_id TEXT REFERENCES project (id) ON DELETE SET NULL,
  actor_user_id TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  tool_name TEXT NOT NULL CHECK (length(trim(tool_name)) > 0),
  kind TEXT NOT NULL CHECK (kind IN ('script_revision', 'shots', 'production_plan', 'skill_plan', 'shot_inputs')),
  schema_version TEXT NOT NULL CHECK (length(trim(schema_version)) > 0),
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'invalid_json', 'schema_invalid', 'locked_content_modified')),
  raw_draft TEXT NOT NULL DEFAULT '' CHECK (length(raw_draft) <= 40000),
  issues TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(issues) AND json_type(issues) = 'array'),
  repair_hints TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(repair_hints) AND json_type(repair_hints) = 'array'),
  plan_id TEXT REFERENCES conversation_plan (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX agent_draft_attempt_conversation_idx ON agent_draft_attempt (conversation_id, created_at);
CREATE INDEX agent_draft_attempt_project_idx ON agent_draft_attempt (project_id, created_at);

CREATE TRIGGER plan_locked_span_no_update BEFORE UPDATE ON plan_locked_span
BEGIN
  SELECT RAISE(ABORT, 'append-only: plan_locked_span rows cannot be modified');
END;
CREATE TRIGGER plan_locked_span_no_delete BEFORE DELETE ON plan_locked_span
BEGIN
  SELECT RAISE(ABORT, 'append-only: plan_locked_span rows cannot be deleted');
END;
CREATE TRIGGER plan_locked_fact_no_update BEFORE UPDATE ON plan_locked_fact
BEGIN
  SELECT RAISE(ABORT, 'append-only: plan_locked_fact rows cannot be modified');
END;
CREATE TRIGGER plan_locked_fact_no_delete BEFORE DELETE ON plan_locked_fact
BEGIN
  SELECT RAISE(ABORT, 'append-only: plan_locked_fact rows cannot be deleted');
END;
CREATE TRIGGER agent_draft_attempt_no_update BEFORE UPDATE ON agent_draft_attempt
BEGIN
  SELECT RAISE(ABORT, 'append-only: agent_draft_attempt rows cannot be modified');
END;
CREATE TRIGGER agent_draft_attempt_no_delete BEFORE DELETE ON agent_draft_attempt
BEGIN
  SELECT RAISE(ABORT, 'append-only: agent_draft_attempt rows cannot be deleted');
END;
