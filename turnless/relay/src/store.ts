// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { TunnelRecord } from "./tunnel.ts";

/** A registered Mac: its ID is the SHA-256 of its Ed25519 public key (see signing.ts). */
export interface MacRecord {
  readonly macId: string;
  readonly publicKey: string;
  readonly createdAt: number;
  readonly tunnel: TunnelRecord | null;
  /** Relay-carried address: https://<relaySlug>-m.turnless.sh. */
  readonly relaySlug?: string | null;
  /**
   * The Durable Object this Mac's traffic is routed to. Set when the Mac first connects, so
   * the object is created near the Mac; null until then (the slug is used, as before).
   */
  readonly relayDoName?: string | null;
}

export interface RelayStore {
  getMac(macId: string): Promise<MacRecord | null>;
  /** Inserts the Mac unless it exists; returns the stored record either way. */
  registerMac(record: MacRecord): Promise<MacRecord>;
  setTunnel(macId: string, tunnel: TunnelRecord): Promise<void>;
  setRelaySlug(macId: string, slug: string): Promise<void>;
  setRelayDoName(macId: string, doName: string): Promise<void>;
  /** The Mac that holds this relay slug and the Durable Object its traffic goes to (one read). */
  macForRelaySlug(slug: string): Promise<{ macId: string; doName: string } | null>;
  /** Macs that already hold a tunnel (and so a DNS record). */
  countTunnels(): Promise<number>;
  /** Adds one to this counter for this window and returns the new count. */
  bump(key: string, window: number): Promise<number>;
  /**
   * Records a signed request's nonce. False if this Mac already used it, which makes the
   * request a replay. Forgets nonces whose window has passed.
   */
  useNonce(macId: string, nonce: string, expiresAt: number, now: number): Promise<boolean>;
  /**
   * Binds an APNs device token to the Mac that pushes to it. False if another Mac holds it
   * and has pushed to it within `idleMs`; an idle binding moves, so a phone can change Macs.
   */
  bindDevice(deviceToken: string, macId: string, now: number, idleMs: number): Promise<boolean>;
}

export const SCHEMA = `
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
);`;

type D1Row = Record<string, unknown>;
interface D1Like {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      first<T = D1Row>(): Promise<T | null>;
      run(): Promise<unknown>;
    };
  };
}

const toMac = (row: D1Row | null): MacRecord | null =>
  row === null
    ? null
    : {
        macId: String(row.mac_id),
        publicKey: String(row.public_key),
        createdAt: Number(row.created_at),
        tunnel: row.tunnel_json ? (JSON.parse(String(row.tunnel_json)) as TunnelRecord) : null,
        relaySlug: row.relay_slug ? String(row.relay_slug) : null,
        relayDoName: row.relay_do_name ? String(row.relay_do_name) : null,
      };

export function d1Store(db: D1Like): RelayStore {
  return {
    async getMac(macId) {
      return toMac(await db.prepare("SELECT * FROM macs WHERE mac_id = ?").bind(macId).first());
    },
    async registerMac(record) {
      await db
        .prepare(
          "INSERT INTO macs (mac_id, public_key, created_at) VALUES (?, ?, ?) ON CONFLICT(mac_id) DO NOTHING",
        )
        .bind(record.macId, record.publicKey, record.createdAt)
        .run();
      return (await this.getMac(record.macId))!;
    },
    async setTunnel(macId, tunnel) {
      await db
        .prepare("UPDATE macs SET tunnel_json = ? WHERE mac_id = ?")
        .bind(JSON.stringify(tunnel), macId)
        .run();
    },
    async setRelaySlug(macId, slug) {
      await db.prepare("UPDATE macs SET relay_slug = ? WHERE mac_id = ?").bind(slug, macId).run();
    },
    async setRelayDoName(macId, doName) {
      await db
        .prepare("UPDATE macs SET relay_do_name = ? WHERE mac_id = ?")
        .bind(doName, macId)
        .run();
    },
    async macForRelaySlug(slug) {
      const row = await db
        .prepare("SELECT mac_id, relay_do_name FROM macs WHERE relay_slug = ?")
        .bind(slug)
        .first<{ mac_id: string; relay_do_name: string | null }>();
      return row
        ? { macId: String(row.mac_id), doName: row.relay_do_name ? String(row.relay_do_name) : slug }
        : null;
    },
    async countTunnels() {
      const row = await db
        .prepare("SELECT COUNT(*) AS count FROM macs WHERE tunnel_json IS NOT NULL")
        .bind()
        .first<{ count: number }>();
      return Number(row?.count ?? 0);
    },
    async bump(key, window) {
      const row = await db
        .prepare(
          "INSERT INTO rate_counts (key, window, count) VALUES (?, ?, 1) ON CONFLICT(key, window) DO UPDATE SET count = count + 1 RETURNING count",
        )
        .bind(key, window)
        .first<{ count: number }>();
      return Number(row?.count ?? 1);
    },
    async useNonce(macId, nonce, expiresAt, now) {
      await db
        .prepare("DELETE FROM nonces WHERE mac_id = ? AND expires_at < ?")
        .bind(macId, now)
        .run();
      const row = await db
        .prepare(
          "INSERT INTO nonces (mac_id, nonce, expires_at) VALUES (?, ?, ?) ON CONFLICT(mac_id, nonce) DO NOTHING RETURNING nonce",
        )
        .bind(macId, nonce, expiresAt)
        .first();
      return row !== null;
    },
    async bindDevice(deviceToken, macId, now, idleMs) {
      const row = await db
        .prepare(
          "INSERT INTO devices (device_token, mac_id, last_push_at) VALUES (?, ?, ?) ON CONFLICT(device_token) DO UPDATE SET mac_id = excluded.mac_id, last_push_at = excluded.last_push_at WHERE devices.mac_id = excluded.mac_id OR devices.last_push_at < ? RETURNING mac_id",
        )
        .bind(deviceToken, macId, now, now - idleMs)
        .first();
      return row !== null;
    },
  };
}

export function memoryStore(): RelayStore {
  const macs = new Map<string, MacRecord>();
  const counts = new Map<string, number>();
  const nonces = new Map<string, number>();
  const devices = new Map<string, { macId: string; lastPushAt: number }>();
  return {
    async getMac(macId) {
      return macs.get(macId) ?? null;
    },
    async registerMac(record) {
      if (!macs.has(record.macId)) macs.set(record.macId, record);
      return macs.get(record.macId)!;
    },
    async setTunnel(macId, tunnel) {
      const existing = macs.get(macId);
      if (existing) macs.set(macId, { ...existing, tunnel });
    },
    async setRelaySlug(macId, slug) {
      const existing = macs.get(macId);
      if (existing) macs.set(macId, { ...existing, relaySlug: slug });
    },
    async setRelayDoName(macId, doName) {
      const existing = macs.get(macId);
      if (existing) macs.set(macId, { ...existing, relayDoName: doName });
    },
    async macForRelaySlug(slug) {
      const mac = [...macs.values()].find((candidate) => candidate.relaySlug === slug);
      return mac ? { macId: mac.macId, doName: mac.relayDoName ?? slug } : null;
    },
    async countTunnels() {
      return [...macs.values()].filter((mac) => mac.tunnel !== null).length;
    },
    async bump(key, window) {
      const id = `${key}\u0000${window}`;
      const next = (counts.get(id) ?? 0) + 1;
      counts.set(id, next);
      return next;
    },
    async useNonce(macId, nonce, expiresAt, now) {
      for (const [id, expires] of nonces)
        if (id.startsWith(`${macId}\u0000`) && expires < now) nonces.delete(id);
      const id = `${macId}\u0000${nonce}`;
      if (nonces.has(id)) return false;
      nonces.set(id, expiresAt);
      return true;
    },
    async bindDevice(deviceToken, macId, now, idleMs) {
      const current = devices.get(deviceToken);
      if (current && current.macId !== macId && current.lastPushAt >= now - idleMs) return false;
      devices.set(deviceToken, { macId, lastPushAt: now });
      return true;
    },
  };
}
