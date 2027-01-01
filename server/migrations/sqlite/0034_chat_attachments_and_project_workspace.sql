-- 0034: chat attachments on turns + project workspace directory binding.
ALTER TABLE conversation_turn ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attachments_json) AND json_type(attachments_json) = 'array');
ALTER TABLE project ADD COLUMN workspace_root TEXT;

UPDATE provider_channel
SET protocol = 'xai_video', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE protocol = 'ark_video'
  AND lower(base_url) NOT LIKE '%volces.com%'
  AND lower(base_url) NOT LIKE '%/api/v3%'
  AND EXISTS (
    SELECT 1 FROM route_capability rc
    WHERE rc.channel_id = provider_channel.id
      AND (lower(rc.model_id) LIKE 'h3-%' OR lower(rc.model_id) LIKE '%hailuo%')
  );

UPDATE route_capability
SET status = 'retired', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE operation = 'text.chat'
  AND (lower(model_id) LIKE 'h3-%' OR lower(model_id) LIKE '%seedance%');
