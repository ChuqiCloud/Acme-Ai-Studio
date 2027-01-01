-- Live workspace focus shared between creative workspaces and Agent conversations,
-- plus project-level long-term memory (worldview, characters, plot, visual style, production decisions, user preferences).
ALTER TABLE conversation ADD COLUMN workspace_focus_json text;
ALTER TABLE conversation_turn ADD COLUMN workspace_focus_json text;

CREATE TABLE project_memory (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  category text NOT NULL CHECK (category IN ('worldview', 'character', 'plot', 'visual', 'production', 'preference')),
  key text NOT NULL,
  content text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'inferred', 'confirmed')),
  locked boolean NOT NULL DEFAULT false,
  source text NOT NULL DEFAULT 'user' CHECK (source IN ('user', 'agent', 'import')),
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  updated_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_memory_key_unique UNIQUE (project_id, category, key)
);
CREATE INDEX project_memory_project_idx ON project_memory (project_id, category, status, updated_at DESC);
