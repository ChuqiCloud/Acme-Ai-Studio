-- P2-02 plan schemas: locked source text (dialogue / ad copy / confirmed facts) and an
-- append-only log of every draft the planner produced, including preserved invalid drafts.
--
-- Locks are server-owned: the excerpt and its hash are derived from the stored script paragraph,
-- never from model output. A draft that rewrites a locked excerpt is rejected with a diff.
-- Invalid drafts never become conversation_plan rows; they are preserved here with repair hints so
-- a valid earlier draft is never superseded by a broken one.

CREATE TABLE plan_locked_span (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  revision_id text NOT NULL,
  paragraph_id text NOT NULL,
  start_offset integer NOT NULL CHECK (start_offset >= 0),
  end_offset integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('dialogue', 'ad_copy', 'fact')),
  excerpt text NOT NULL CHECK (length(btrim(excerpt)) > 0),
  content_hash text NOT NULL CHECK (length(content_hash) = 64),
  note text NOT NULL DEFAULT '',
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plan_locked_span_range CHECK (end_offset > start_offset),
  CONSTRAINT plan_locked_span_paragraph FOREIGN KEY (revision_id, paragraph_id)
    REFERENCES script_paragraph (revision_id, paragraph_id) ON DELETE CASCADE,
  CONSTRAINT plan_locked_span_unique UNIQUE (revision_id, paragraph_id, start_offset, end_offset, kind)
);
CREATE INDEX plan_locked_span_project_idx ON plan_locked_span (project_id);
CREATE INDEX plan_locked_span_revision_idx ON plan_locked_span (revision_id);

CREATE TABLE plan_locked_fact (
  id text NOT NULL PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  label text NOT NULL CHECK (length(btrim(label)) > 0),
  value text NOT NULL CHECK (length(btrim(value)) > 0),
  content_hash text NOT NULL CHECK (length(content_hash) = 64),
  source text NOT NULL DEFAULT '',
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plan_locked_fact_unique UNIQUE (project_id, label, content_hash)
);
CREATE INDEX plan_locked_fact_project_idx ON plan_locked_fact (project_id);

CREATE TABLE agent_draft_attempt (
  id text NOT NULL PRIMARY KEY,
  conversation_id text REFERENCES conversation (id) ON DELETE SET NULL,
  turn_id text REFERENCES conversation_turn (id) ON DELETE SET NULL,
  project_id text REFERENCES project (id) ON DELETE SET NULL,
  actor_user_id text REFERENCES app_user (id) ON DELETE SET NULL,
  tool_name text NOT NULL CHECK (length(btrim(tool_name)) > 0),
  kind text NOT NULL CHECK (kind IN ('script_revision', 'shots', 'production_plan', 'skill_plan', 'shot_inputs')),
  schema_version text NOT NULL CHECK (length(btrim(schema_version)) > 0),
  outcome text NOT NULL CHECK (outcome IN ('accepted', 'invalid_json', 'schema_invalid', 'locked_content_modified')),
  raw_draft text NOT NULL DEFAULT '' CHECK (length(raw_draft) <= 40000),
  issues jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(issues) = 'array'),
  repair_hints jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(repair_hints) = 'array'),
  plan_id text REFERENCES conversation_plan (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_draft_attempt_conversation_idx ON agent_draft_attempt (conversation_id, created_at);
CREATE INDEX agent_draft_attempt_project_idx ON agent_draft_attempt (project_id, created_at);

-- Locks are immutable: changing a lock must add a new row (a different range or fact version).
CREATE FUNCTION p2_plan_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % is not allowed on %', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER plan_locked_span_no_update BEFORE UPDATE ON plan_locked_span FOR EACH ROW EXECUTE FUNCTION p2_plan_append_only();
CREATE TRIGGER plan_locked_span_no_delete BEFORE DELETE ON plan_locked_span FOR EACH ROW EXECUTE FUNCTION p2_plan_append_only();
CREATE TRIGGER plan_locked_span_no_truncate BEFORE TRUNCATE ON plan_locked_span FOR EACH STATEMENT EXECUTE FUNCTION p2_plan_append_only();
CREATE TRIGGER plan_locked_fact_no_update BEFORE UPDATE ON plan_locked_fact FOR EACH ROW EXECUTE FUNCTION p2_plan_append_only();
CREATE TRIGGER plan_locked_fact_no_delete BEFORE DELETE ON plan_locked_fact FOR EACH ROW EXECUTE FUNCTION p2_plan_append_only();
CREATE TRIGGER plan_locked_fact_no_truncate BEFORE TRUNCATE ON plan_locked_fact FOR EACH STATEMENT EXECUTE FUNCTION p2_plan_append_only();
CREATE TRIGGER agent_draft_attempt_no_update BEFORE UPDATE ON agent_draft_attempt FOR EACH ROW EXECUTE FUNCTION p2_plan_append_only();
CREATE TRIGGER agent_draft_attempt_no_delete BEFORE DELETE ON agent_draft_attempt FOR EACH ROW EXECUTE FUNCTION p2_plan_append_only();
CREATE TRIGGER agent_draft_attempt_no_truncate BEFORE TRUNCATE ON agent_draft_attempt FOR EACH STATEMENT EXECUTE FUNCTION p2_plan_append_only();
