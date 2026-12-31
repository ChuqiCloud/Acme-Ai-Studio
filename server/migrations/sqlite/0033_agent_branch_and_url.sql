-- 0033: conversation branch supersede markers (for retry / edit-and-resend) + OpenAI base URL self-heal.

ALTER TABLE conversation_turn ADD COLUMN superseded_at TEXT;
ALTER TABLE conversation_turn ADD COLUMN retry_of_turn_id TEXT;
CREATE INDEX conversation_turn_active_idx ON conversation_turn (conversation_id, superseded_at);

-- Pi's OpenAI client appends /chat/completions directly to base_url; a bare https origin (without /v1)
-- hits the vendor web console HTML (200 text/html) while /models discovery masked the missing /v1.
UPDATE provider_channel
SET base_url = rtrim(base_url, '/') || '/v1',
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE protocol IN ('openai_compatible', 'deepseek')
  AND (
    (base_url LIKE 'https://%' AND instr(substr(rtrim(base_url, '/'), 9), '/') = 0)
    OR (base_url LIKE 'http://%' AND instr(substr(rtrim(base_url, '/'), 8), '/') = 0)
  );
