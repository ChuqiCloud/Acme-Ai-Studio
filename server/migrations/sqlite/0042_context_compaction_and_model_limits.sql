-- Context compaction state and model metadata cache (SQLite mirror).
ALTER TABLE agent_planning_config ADD COLUMN context_window INTEGER NOT NULL DEFAULT 0 CHECK (context_window >= 0);
ALTER TABLE agent_planning_config ADD COLUMN auto_compact_threshold INTEGER NOT NULL DEFAULT 80 CHECK (auto_compact_threshold >= 10 AND auto_compact_threshold <= 95);
ALTER TABLE agent_planning_config ADD COLUMN auto_compact_enabled INTEGER NOT NULL DEFAULT 1 CHECK (auto_compact_enabled IN (0, 1));

ALTER TABLE conversation ADD COLUMN context_summary TEXT NOT NULL DEFAULT '';
ALTER TABLE conversation ADD COLUMN context_summary_upto_seq INTEGER NOT NULL DEFAULT 0 CHECK (context_summary_upto_seq >= 0);
ALTER TABLE conversation ADD COLUMN context_compaction_count INTEGER NOT NULL DEFAULT 0 CHECK (context_compaction_count >= 0);

CREATE TABLE model_metadata_cache (
  model_id TEXT NOT NULL PRIMARY KEY CHECK (length(trim(model_id)) > 0),
  provider TEXT NOT NULL DEFAULT '',
  context_window INTEGER NOT NULL CHECK (context_window >= 1024),
  max_output_tokens INTEGER NOT NULL CHECK (max_output_tokens >= 256),
  input_modalities TEXT NOT NULL DEFAULT '["text"]' CHECK (json_valid(input_modalities) AND json_type(input_modalities) = 'array'),
  reasoning INTEGER NOT NULL DEFAULT 0 CHECK (reasoning IN (0, 1)),
  tool_call INTEGER NOT NULL DEFAULT 1 CHECK (tool_call IN (0, 1)),
  source TEXT NOT NULL DEFAULT 'models.dev',
  fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX model_metadata_cache_fetched_idx ON model_metadata_cache (fetched_at DESC);

CREATE TABLE conversation_context_compaction (
  id TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  turn_id TEXT REFERENCES conversation_turn (id) ON DELETE SET NULL,
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('auto', 'agent_tool', 'manual')),
  mode TEXT NOT NULL DEFAULT 'all',
  from_seq INTEGER NOT NULL DEFAULT 0 CHECK (from_seq >= 0),
  to_seq INTEGER NOT NULL DEFAULT 0 CHECK (to_seq >= 0),
  before_chars INTEGER NOT NULL DEFAULT 0 CHECK (before_chars >= 0),
  after_chars INTEGER NOT NULL DEFAULT 0 CHECK (after_chars >= 0),
  summary TEXT NOT NULL DEFAULT '',
  model_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX conversation_context_compaction_conv_idx ON conversation_context_compaction (conversation_id, created_at DESC);
