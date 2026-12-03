-- Migrate plain-text player_identities.display_name values into structured JSON KV objects:
-- e.g. "小明" -> {"default":"小明"}
-- Multi-group bots (such as QQ Official Bot) can then store per-group cards under "group:<groupOpenId>"
-- alongside the global nickname under "default".
UPDATE player_identities
SET display_name = json_object('default', TRIM(display_name))
WHERE display_name IS NOT NULL
  AND TRIM(display_name) <> ''
  AND (json_valid(display_name) = 0 OR json_type(display_name) <> 'object');
