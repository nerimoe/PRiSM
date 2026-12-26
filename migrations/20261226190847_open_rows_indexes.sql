-- Two reads that run all day looked at a shop's whole history to find the few rows still open:
-- its sessions to count the active ones, and its occupancies to list those not ended. Both tables
-- only grow, so each read cost more every week. These indexes hold the open rows alone.
CREATE INDEX IF NOT EXISTS idx_sessions_shop_active ON sessions(shop_id, player_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS resource_occupancies_shop_open ON resource_occupancies(shop_id, resource_id) WHERE ended_at IS NULL;
