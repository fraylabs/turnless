// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - plain SQLite check of the relay migration.
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";

import { migrationSql, ROLLBACK_SQL, v1Rows } from "../migrations/0002_preserve_v1.ts";
import { macIdFromPublicKey } from "../src/signing.ts";
import { d1Store } from "../src/store.ts";

/** The deployed v1 schema (turnless/relay/schema.sql at 91fa466). */
const V1_SCHEMA = `
CREATE TABLE IF NOT EXISTS macs (
  environment_id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  tunnel_json TEXT,
  relay_slug TEXT UNIQUE
);
CREATE TABLE IF NOT EXISTS push_counts (
  environment_id TEXT NOT NULL,
  window INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (environment_id, window)
);`;

const publicKey = () =>
  NodeCrypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  }).publicKey;

function v1Database(rows: Array<{ environmentId: string; publicKey: string }>) {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(V1_SCHEMA);
  for (const row of rows)
    db.prepare("INSERT INTO macs (environment_id, public_key, created_at) VALUES (?, ?, ?)").run(
      row.environmentId,
      row.publicKey,
      1_791_000_000_000,
    );
  db.prepare("INSERT INTO push_counts VALUES (?, 1, 3)").run(rows[0]?.environmentId ?? "x");
  return db;
}
const tables = (db: NodeSqlite.DatabaseSync) =>
  (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{
      name: string;
    }>
  ).map((row) => row.name);

/** d1Store over node:sqlite, so the v2 Worker's own reads run against the result. */
const asD1 = (db: NodeSqlite.DatabaseSync) => ({
  prepare: (sql: string) => ({
    bind: (...values: unknown[]) => ({
      first: async () => (db.prepare(sql).get(...(values as never[])) as never) ?? null,
      run: async () => db.prepare(sql).run(...(values as never[])),
    }),
  }),
});

describe("0002_preserve_v1", () => {
  it("keeps each v1 Mac under its Mac ID, and the v2 store finds it", async () => {
    const userFixture = {
      environmentId: "00000000-0000-4000-8000-000000000001",
      publicKey: publicKey(),
    };
    const db = v1Database([userFixture]);
    const rows = v1Rows([{ results: db.prepare("SELECT * FROM macs").all(), success: true }]);
    const { sql, macIds } = await migrationSql(rows);
    const macId = await macIdFromPublicKey(userFixture.publicKey);
    expect(macIds).toEqual([{ environmentId: userFixture.environmentId, macId }]);

    db.exec(sql);
    expect(tables(db)).toEqual(["devices", "macs", "macs_v1", "nonces", "rate_counts"]);
    const mac = await d1Store(asD1(db)).getMac(macId);
    expect(mac).toMatchObject({
      macId,
      publicKey: userFixture.publicKey,
      tunnel: null,
      relaySlug: null,
    });
    // The v1 rows stay, untouched, for rollback.
    expect(db.prepare("SELECT COUNT(*) AS n FROM macs_v1").get()).toEqual({ n: 1 });
  });

  it("changes nothing when the live table no longer matches", async () => {
    const userFixture = {
      environmentId: "00000000-0000-4000-8000-000000000001",
      publicKey: publicKey(),
    };
    const { sql } = await migrationSql(
      v1Rows(v1Database([userFixture]).prepare("SELECT * FROM macs").all()),
    );
    // Live: one more Mac registered since the snapshot.
    const live = v1Database([
      userFixture,
      { environmentId: "another-mac-0001", publicKey: publicKey() },
    ]);
    expect(() => live.exec(sql)).toThrow(/CHECK constraint failed/);
    expect(tables(live)).toEqual(["migration_0002_guard", "macs", "push_counts"].sort());
    expect(live.prepare("SELECT COUNT(*) AS n FROM macs").get()).toEqual({ n: 2 });
    // Same count but a different key also stops it.
    const swapped = v1Database([{ ...userFixture, publicKey: publicKey() }]);
    expect(() => swapped.exec(sql)).toThrow(/CHECK constraint failed/);
    expect(
      (swapped.prepare("SELECT public_key FROM macs").get() as { public_key: string }).public_key,
    ).not.toBe(userFixture.publicKey);
  });

  it("rolls back to the v1 tables", async () => {
    const userFixture = {
      environmentId: "00000000-0000-4000-8000-000000000001",
      publicKey: publicKey(),
    };
    const db = v1Database([userFixture]);
    db.exec((await migrationSql(v1Rows(db.prepare("SELECT * FROM macs").all()))).sql);
    db.exec(ROLLBACK_SQL);
    expect(tables(db)).toEqual(["macs", "push_counts"]);
    expect(db.prepare("SELECT environment_id, public_key FROM macs").all()).toEqual([
      { environment_id: userFixture.environmentId, public_key: userFixture.publicKey },
    ]);
  });

  it("refuses input that isn't the v1 macs table", () => {
    expect(() => v1Rows([{ mac_id: "x", public_key: "y" }])).toThrow(/environment_id/);
    expect(() => v1Rows({})).toThrow(/array/);
  });
});
