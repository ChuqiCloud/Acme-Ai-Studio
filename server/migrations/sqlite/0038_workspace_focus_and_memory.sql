-- Live workspace focus shared between creative workspaces and Agent conversations (SQLite mirror),
-- plus project-level long-term memory.
ALTER TABLE conversation ADD COLUMN workspace_focus_json TEXT;
ALTER TABLE conversation_turn ADD COLUMN workspace_focus_json TEXT;

CREATE TABLE project_memory (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('worldview', 'character', 'plot', 'visual', 'production', 'preference')),
  key TEXT NOT NULL CHECK (length(trim(key)) > 0),
  content TEXT NOT NULL CHECK (length(trim(content)) > 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'inferred', 'confirmed')),
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  source TEXT NOT NULL DEFAULT 'user' CHECK (source IN ('user', 'agent', 'import')),
  created_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  updated_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT project_memory_key_unique UNIQUE (project_id, category, key)
) STRICT;
CREATE INDEX project_memory_project_idx ON project_memory (project_id, category, status, updated_at DESC);
