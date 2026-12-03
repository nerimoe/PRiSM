-- Replace single-string player_identities.display_name with a flat scoped JSON map (`names_json`),
-- e.g. {"default":"全局昵称","group:<groupOpenId>":"群名片","guild:<guildId>":"服务器昵称"},
-- so all context/scope names on an identity live flat at the same level.
ALTER TABLE player_identities ADD COLUMN names_json TEXT;
UPDATE player_identities
SET names_json = json_object('default', TRIM(display_name))
WHERE display_name IS NOT NULL AND TRIM(display_name) <> '' AND names_json IS NULL;
ALTER TABLE player_identities DROP COLUMN display_name;

-- Atomic cross-isolate webhook event deduplication table for stateless bot adapters (e.g. QQ Official Bot).
CREATE TABLE IF NOT EXISTS bot_webhook_dedup (
  bot_id TEXT NOT NULL,
  event_key TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (bot_id, event_key)
);

CREATE INDEX IF NOT EXISTS idx_bot_webhook_dedup_expires ON bot_webhook_dedup(bot_id, expires_at);
