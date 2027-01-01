-- Creative positioning / brief for each project (漫剧 / 真人短剧 / 企业宣传片 / 软件宣传片 etc.)
-- and interactive Agent question cards (ask_user_question -> user picks options -> answer recorded).
CREATE TABLE project_creative_brief (
  project_id text PRIMARY KEY REFERENCES project (id) ON DELETE CASCADE,
  brief_json text NOT NULL DEFAULT '{}',
  updated_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE agent_question_card (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  conversation_id text NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  turn_id text,
  title text NOT NULL,
  context_text text NOT NULL DEFAULT '',
  questions_json text NOT NULL DEFAULT '[]',
  brief_patch_json text NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered', 'skipped', 'cancelled')),
  answers_json text NOT NULL DEFAULT '{}',
  answered_by text REFERENCES app_user (id) ON DELETE SET NULL,
  answered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_question_card_conv_idx ON agent_question_card (conversation_id, created_at DESC);
CREATE INDEX agent_question_card_project_idx ON agent_question_card (project_id, status);
