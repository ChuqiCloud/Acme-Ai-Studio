-- 0034: chat attachments on turns + project workspace directory binding.
ALTER TABLE conversation_turn ADD COLUMN attachments_json jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE project ADD COLUMN workspace_root text;

-- Self-heal non-Volcengine TokenFree/gateway channels that were auto-guessed as ark_video (/api/v3 -> 403)
-- while running TokenFree h3-* video models. Real Volcengine domains (volces.com / /api/v3) stay ark_video.
UPDATE provider_channel
SET protocol = 'xai_video', updated_at = now()
WHERE protocol = 'ark_video'
  AND lower(base_url) NOT LIKE '%volces.com%'
  AND lower(base_url) NOT LIKE '%/api/v3%'
  AND EXISTS (
    SELECT 1 FROM route_capability rc
    WHERE rc.channel_id = provider_channel.id
      AND (lower(rc.model_id) LIKE 'h3-%' OR lower(rc.model_id) LIKE '%hailuo%')
  );

-- Retire text.chat rows accidentally enabled on H3 / Seedance video-only models.
UPDATE route_capability
SET status = 'retired', updated_at = now()
WHERE operation = 'text.chat'
  AND (lower(model_id) LIKE 'h3-%' OR lower(model_id) LIKE 'h3[_]%' ESCAPE '\' OR lower(model_id) LIKE '%seedance%');
