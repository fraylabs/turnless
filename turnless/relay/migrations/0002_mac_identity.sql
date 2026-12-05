-- Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
-- Relay protocol v2: a Mac is known by the SHA-256 of its public key (mac_id), not by
-- its environment ID. Replaces the v1 tables, which held 0 Macs when this was written.
-- Run once against the deployed database before deploying this Worker:
--   wrangler d1 execute turnless-relay --remote --command "SELECT COUNT(*) FROM macs"   (expect 0)
--   wrangler d1 execute turnless-relay --remote --file migrations/0002_mac_identity.sql
DROP TABLE IF EXISTS macs;
DROP TABLE IF EXISTS push_counts;
CREATE TABLE IF NOT EXISTS macs (
  mac_id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  tunnel_json TEXT,
  relay_slug TEXT UNIQUE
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
