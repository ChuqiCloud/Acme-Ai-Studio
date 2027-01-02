-- Context compaction state and model metadata cache (PostgreSQL).
-- conversation_message history is never rewritten or deleted by compaction; summaries are stored separately.

ALTER TABLE agent_planning_config ADD COLUMN context_window integer NOT NULL DEFAULT 0 CHECK (context_window >= 0);
ALTER TABLE agent_planning_config ADD COLUMN auto_compact_threshold integer NOT NULL DEFAULT 80 CHECK (auto_compact_threshold >= 10 AND auto_compact_threshold <= 95);
ALTER TABLE agent_planning_config ADD COLUMN auto_compact_enabled integer NOT NULL DEFAULT 1 CHECK (auto_compact_enabled IN (0, 1));

ALTER TABLE conversation ADD COLUMN context_summary text NOT NULL DEFAULT '';
ALTER TABLE conversation ADD COLUMN context_summary_upto_seq integer NOT NULL DEFAULT 0 CHECK (context_summary_upto_seq >= 0);
ALTER TABLE conversation ADD COLUMN context_compaction_count integer NOT NULL DEFAULT 0 CHECK (context_compaction_count >= 0);

CREATE TABLE model_metadata_cache (
  model_id text NOT NULL PRIMARY KEY CHECK (length(btrim(model_id)) > 0),
  provider text NOT NULL DEFAULT '',
  context_window integer NOT NULL CHECK (context_window >= 1024),
  max_output_tokens integer NOT NULL CHECK (max_output_tokens >= 256),
  input_modalities jsonb NOT NULL DEFAULT '["text"]'::jsonb,
  reasoning integer NOT NULL DEFAULT 0 CHECK (reasoning IN (0, 1)),
  tool_call integer NOT NULL DEFAULT 1 CHECK (tool_call IN (0, 1)),
  source text NOT NULL DEFAULT 'models.dev',
  fetched_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX model_metadata_cache_fetched_idx ON model_metadata_cache (fetched_at DESC);

CREATE TABLE conversation_context_compaction (
  id text NOT NULL PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  turn_id text REFERENCES conversation_turn (id) ON DELETE SET NULL,
  trigger_kind text NOT NULL CHECK (trigger_kind IN ('auto', 'agent_tool', 'manual')),
  mode text NOT NULL DEFAULT 'all',
  from_seq integer NOT NULL DEFAULT 0 CHECK (from_seq >= 0),
  to_seq integer NOT NULL DEFAULT 0 CHECK (to_seq >= 0),
  before_chars integer NOT NULL DEFAULT 0 CHECK (before_chars >= 0),
  after_chars integer NOT NULL DEFAULT 0 CHECK (after_chars >= 0),
  summary text NOT NULL DEFAULT '',
  model_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversation_context_compaction_conv_idx ON conversation_context_compaction (conversation_id, created_at DESC);
