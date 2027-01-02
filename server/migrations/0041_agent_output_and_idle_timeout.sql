-- Agent runtime limits (PostgreSQL): raise default output token budget and idle-aware turn timeout.
ALTER TABLE agent_planning_config ALTER COLUMN max_output_tokens SET DEFAULT 32768;
ALTER TABLE agent_planning_config ALTER COLUMN turn_timeout_ms SET DEFAULT 1800000;

-- Only lift rows still carrying the old defaults (2048 initial / 8192 auto-configured; 60000 initial / 300000 auto-configured).
-- Explicitly customized limits (e.g. 512 output tokens, 5000 ms timeout in tests/admin configs) are left untouched.
UPDATE agent_planning_config SET max_output_tokens = 32768 WHERE max_output_tokens IN (2048, 8192);
UPDATE agent_planning_config SET turn_timeout_ms = 1800000 WHERE turn_timeout_ms IN (60000, 300000);
