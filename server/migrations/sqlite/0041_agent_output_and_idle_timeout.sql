-- Agent runtime limits (SQLite): raise default output token budget and idle-aware turn timeout.
-- NOTE: SQLite does not support ALTER COLUMN SET DEFAULT; existing rows are lifted here and new
-- rows are written explicitly by updatePlanningConfig with DEFAULT_PLANNING_LIMITS (32768 / 1800000).
-- Only rows still carrying the old defaults (2048 / 8192 tokens; 60000 / 300000 ms) are lifted;
-- explicitly customized limits (e.g. 512 tokens or 5000 ms) are never touched.

UPDATE agent_planning_config SET max_output_tokens = 32768 WHERE max_output_tokens IN (2048, 8192);
UPDATE agent_planning_config SET turn_timeout_ms = 1800000 WHERE turn_timeout_ms IN (60000, 300000);
