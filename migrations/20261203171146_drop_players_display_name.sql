-- Remove the redundant static `players.display_name` column.
-- All player display names are now resolved dynamically by reference from
-- `player_identities.names_json` (including front-desk `cashier` profiles)
-- according to the shop's `player.display_name_rule`, falling back to PRiSM ID.

-- Safety backfill: ensure every existing front-desk cashier profile has its
-- `cashier` identity populated before dropping `players.display_name`.
INSERT OR IGNORE INTO player_identities (shop_id, player_id, provider, subject, created_at, names_json)
SELECT cp.shop_id, cp.player_id, 'cashier', cp.player_id, cp.created_at,
       CASE WHEN p.display_name IS NOT NULL AND TRIM(p.display_name) <> ''
            THEN json_object('default', TRIM(p.display_name))
            ELSE NULL END
FROM cashier_profiles cp
JOIN players p ON p.shop_id = cp.shop_id AND p.id = cp.player_id;

ALTER TABLE players DROP COLUMN display_name;
