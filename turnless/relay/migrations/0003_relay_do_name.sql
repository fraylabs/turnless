-- Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
-- Relay: each Mac's Durable Object is named when the Mac first connects (not by its slug),
-- so the object can be created near the Mac. The public slug and address don't change.
-- Run once against the deployed database before deploying this Worker:
--   wrangler d1 execute turnless-relay --remote --file migrations/0003_relay_do_name.sql
ALTER TABLE macs ADD COLUMN relay_do_name TEXT;
