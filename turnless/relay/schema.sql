-- Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
CREATE TABLE IF NOT EXISTS macs (
  mac_id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  tunnel_json TEXT,
  relay_slug TEXT UNIQUE,
  relay_do_name TEXT
);
CREATE TABLE IF NOT EXISTS rate_counts (
  key TEXT NOT NULL,
  window INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key, window)
);
CREATE TABLE IF NOT EXISTS nonces (
  mac_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (mac_id, nonce)
);
CREATE TABLE IF NOT EXISTS devices (
  device_token TEXT PRIMARY KEY,
  mac_id TEXT NOT NULL,
  last_push_at INTEGER NOT NULL
);
