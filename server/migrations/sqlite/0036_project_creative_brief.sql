-- Creative positioning / brief for each project + interactive Agent question cards (SQLite mirror).
CREATE TABLE project_creative_brief (
  project_id TEXT PRIMARY KEY REFERENCES project (id) ON DELETE CASCADE,
  brief_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(brief_json)),
  updated_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE TABLE agent_question_card (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  turn_id TEXT,
  title TEXT NOT NULL,
  context_text TEXT NOT NULL DEFAULT '',
  questions_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(questions_json)),
  brief_patch_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(brief_patch_json)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered', 'skipped', 'cancelled')),
  answers_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(answers_json)),
  answered_by TEXT REFERENCES app_user (id) ON DELETE SET NULL,
  answered_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX agent_question_card_conv_idx ON agent_question_card (conversation_id, created_at DESC);
CREATE INDEX agent_question_card_project_idx ON agent_question_card (project_id, status);
