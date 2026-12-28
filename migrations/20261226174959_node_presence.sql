-- What each edge node's relay last knew of its connection, one row per relay channel.
-- The relay writes it only when it changes, so listings read it instead of asking every relay.
CREATE TABLE IF NOT EXISTS node_presence (
  channel TEXT PRIMARY KEY,
  shop_id TEXT NOT NULL,
  online INTEGER NOT NULL DEFAULT 0 CHECK (online IN (0, 1)),
  e2ee INTEGER NOT NULL DEFAULT 0 CHECK (e2ee IN (0, 1)),
  version TEXT,
  model TEXT,
  program TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS node_presence_shop ON node_presence(shop_id);
