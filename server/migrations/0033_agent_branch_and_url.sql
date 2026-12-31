-- 0033: conversation branch supersede markers (for retry / edit-and-resend) + OpenAI base URL self-heal.

ALTER TABLE conversation_turn ADD COLUMN superseded_at timestamptz;
ALTER TABLE conversation_turn ADD COLUMN retry_of_turn_id text;
CREATE INDEX conversation_turn_active_idx ON conversation_turn (conversation_id, superseded_at);

UPDATE provider_channel
SET base_url = regexp_replace(base_url, '/+$', '') || '/v1',
    updated_at = now()
WHERE protocol IN ('openai_compatible', 'deepseek')
  AND (base_url ~ '^https://[^/]+/?$' OR base_url ~ '^http://[^/]+/?$');
