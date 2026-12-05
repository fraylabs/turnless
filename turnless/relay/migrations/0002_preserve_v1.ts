// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/**
 * Relay protocol v2 migration that keeps the Macs v1 already registered.
 *
 * v1 knew a Mac by its environment ID; v2 knows it by the SHA-256 of its public key (the
 * Mac ID). Every v1 row holds a public key its Mac proved it owned when it registered, and
 * the v2 connector signs with that same key, so each row's Mac ID is computable here and
 * the row carries over unchanged otherwise.
 *
 * Usage (prints SQL to stdout and each row's Mac ID to stderr; changes nothing itself):
 *   wrangler d1 execute turnless-relay --remote --json --command "SELECT * FROM macs" > v1.json
 *   node migrations/0002_preserve_v1.ts v1.json > 0002-generated.sql
 *   node migrations/0002_preserve_v1.ts --rollback > 0002-rollback.sql
 *   wrangler d1 execute turnless-relay --remote --file 0002-generated.sql
 *
 * The generated SQL first checks the live table still holds exactly these rows (same
 * count, same environment IDs and keys) and stops before changing anything if not. It
 * keeps the v1 table as macs_v1 for rollback.
 */
// @effect-diagnostics nodeBuiltinImport:off - a one-off deploy script, not Effect code.
import * as NodeFS from "node:fs";

import { macIdFromPublicKey } from "../src/signing.ts";
import { SCHEMA } from "../src/store.ts";

const quote = (value: unknown): string =>
  value === null || value === undefined ? "NULL" : `'${String(value).replaceAll("'", "''")}'`;

/** v1 rows from `wrangler d1 execute --json` output, or a plain array of rows. */
export interface V1Row {
  readonly environment_id: string;
  readonly public_key: string;
  readonly created_at?: unknown;
  readonly tunnel_json?: string | null;
  readonly relay_slug?: string | null;
}

export function v1Rows(json: unknown): V1Row[] {
  const parsed = typeof json === "string" ? (JSON.parse(json) as unknown) : json;
  const rows =
    Array.isArray(parsed) && (parsed[0] as { results?: unknown })?.results
      ? (parsed[0] as { results: unknown }).results
      : parsed;
  if (!Array.isArray(rows)) throw new Error("Expected an array of v1 macs rows.");
  for (const row of rows as Array<Partial<V1Row> | null>) {
    if (typeof row?.environment_id !== "string" || typeof row?.public_key !== "string")
      throw new Error("A row lacks environment_id or public_key: is this the v1 macs table?");
  }
  return rows as V1Row[];
}

export async function migrationSql(
  rows: ReadonlyArray<V1Row>,
): Promise<{ sql: string; macIds: Array<{ environmentId: string; macId: string }> }> {
  const macs = [];
  for (const row of rows) macs.push({ row, macId: await macIdFromPublicKey(row.public_key) });
  const ids = new Set(macs.map((mac) => mac.macId));
  if (ids.size !== macs.length) throw new Error("Two v1 rows share a public key.");

  const matches = [
    `(SELECT COUNT(*) FROM macs) = ${rows.length}`,
    ...rows.map(
      (row) =>
        `EXISTS (SELECT 1 FROM macs WHERE environment_id = ${quote(row.environment_id)} AND public_key = ${quote(row.public_key)})`,
    ),
  ].join("\n  AND ");
  const inserts = macs.map(
    ({ row, macId }) =>
      `INSERT INTO macs (mac_id, public_key, created_at, tunnel_json, relay_slug) VALUES (${quote(macId)}, ${quote(row.public_key)}, ${Number(row.created_at) || 0}, ${quote(row.tunnel_json)}, ${quote(row.relay_slug)});`,
  );
  return {
    macIds: macs.map(({ row, macId }) => ({ environmentId: row.environment_id, macId })),
    sql: [
      `-- Relay v2 migration generated from ${rows.length} v1 row(s); keeps them under their Mac IDs.`,
      "-- Guard: stops here, changing nothing, unless the live v1 table holds exactly these rows.",
      "CREATE TABLE IF NOT EXISTS migration_0002_guard (ok INTEGER NOT NULL CHECK (ok = 1));",
      `INSERT INTO migration_0002_guard SELECT (\n  ${matches}\n);`,
      "DROP TABLE migration_0002_guard;",
      "ALTER TABLE macs RENAME TO macs_v1;",
      "DROP TABLE IF EXISTS push_counts;",
      SCHEMA.trim(),
      ...inserts,
      "",
    ].join("\n"),
  };
}

/** Back to v1: the v1 Worker reads macs_v1 renamed back; v2-only tables go. */
export const ROLLBACK_SQL = [
  "-- Relay v2 -> v1 rollback for 0002_preserve_v1 (deploy the v1 Worker after this).",
  "DROP TABLE IF EXISTS macs;",
  "DROP TABLE IF EXISTS rate_counts;",
  "DROP TABLE IF EXISTS nonces;",
  "DROP TABLE IF EXISTS devices;",
  "ALTER TABLE macs_v1 RENAME TO macs;",
  "CREATE TABLE IF NOT EXISTS push_counts (\n  environment_id TEXT NOT NULL,\n  window INTEGER NOT NULL,\n  count INTEGER NOT NULL,\n  PRIMARY KEY (environment_id, window)\n);",
  "",
].join("\n");

if (import.meta.main) {
  const arg = process.argv[2];
  if (arg === "--rollback") {
    process.stdout.write(ROLLBACK_SQL);
  } else if (!arg) {
    process.stderr.write("usage: node 0002_preserve_v1.ts <v1-rows.json> | --rollback\n");
    process.exit(2);
  } else {
    const { sql, macIds } = await migrationSql(v1Rows(NodeFS.readFileSync(arg, "utf8")));
    process.stdout.write(sql);
    for (const { environmentId, macId } of macIds)
      process.stderr.write(`environment ${environmentId} -> Mac ID ${macId}\n`);
  }
}
