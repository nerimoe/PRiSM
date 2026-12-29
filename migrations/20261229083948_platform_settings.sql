-- Settings of the platform itself, belonging to no shop: who keeps the lines
-- to Mijia and Home Assistant (`lines.host`).
CREATE TABLE IF NOT EXISTS platform_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
