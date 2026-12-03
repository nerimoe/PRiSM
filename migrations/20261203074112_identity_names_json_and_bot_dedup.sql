-- Replace single-string player_identities.display_name with a flat scoped JSON map (`names_json`),
-- e.g. {"default":"全局昵称","group:<groupOpenId>":"群名片","guild:<guildId>":"服务器昵称"},
-- so all context/scope names on an identity live flat at the same level.
ALTER TABLE player_identities ADD COLUMN names_json TEXT;
UPDATE player_identities
SET names_json = json_object('default', TRIM(display_name))
WHERE display_name IS NOT NULL AND TRIM(display_name) <> '' AND names_json IS NULL;
ALTER TABLE player_identities DROP COLUMN display_name;

-- Backfill existing front-desk cashier profiles with a special `cashier` identity so
-- dynamic `defaultName` resolution references their front-desk name uniformly without special cases.
INSERT OR IGNORE INTO player_identities (shop_id, player_id, provider, subject, created_at, names_json)
SELECT cp.shop_id, cp.player_id, 'cashier', cp.player_id, cp.created_at,
       CASE WHEN p.display_name IS NOT NULL AND TRIM(p.display_name) <> ''
            THEN json_object('default', TRIM(p.display_name))
            ELSE NULL END
FROM cashier_profiles cp
JOIN players p ON p.shop_id = cp.shop_id AND p.id = cp.player_id;

-- Drop the redundant static `players.display_name` column now that all names live on `player_identities.names_json`.
ALTER TABLE players DROP COLUMN display_name;

-- Atomic cross-isolate webhook event deduplication table for stateless bot adapters (e.g. QQ Official Bot).
CREATE TABLE IF NOT EXISTS bot_webhook_dedup (
  bot_id TEXT NOT NULL,
  event_key TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (bot_id, event_key)
);

CREATE INDEX IF NOT EXISTS idx_bot_webhook_dedup_expires ON bot_webhook_dedup(bot_id, expires_at);
