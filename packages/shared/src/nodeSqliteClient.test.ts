// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as Context from "effect/Context";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Tracer from "effect/Tracer";

import * as SqliteClient from "./nodeSqliteClient.ts";

const layer = it.layer(SqliteClient.layerMemory());

layer("NodeSqliteClient", (it) => {
  it.effect("runs prepared queries and returns positional values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`CREATE TABLE entries(id INTEGER PRIMARY KEY, name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries(name) VALUES (${"alpha"}), (${"beta"})`;

      const rows = yield* sql<{ readonly id: number; readonly name: string }>`
      SELECT id, name FROM entries ORDER BY id
    `;
      assert.equal(rows.length, 2);
      assert.equal(rows[0]?.name, "alpha");
      assert.equal(rows[1]?.name, "beta");

      const values = yield* sql`SELECT id, name FROM entries ORDER BY id`.values;
      assert.equal(values.length, 2);
      assert.equal(values[0]?.[1], "alpha");
      assert.equal(values[1]?.[1], "beta");

      const unpreparedValues = yield* sql`SELECT id, name FROM entries ORDER BY id`
        .valuesUnprepared;
      assert.deepEqual(unpreparedValues, values);
    }),
  );

  it.effect("returns a typed failure when an unprepared statement cannot be prepared", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const error = yield* Effect.flip(sql.unsafe("SELECT FROM").unprepared);

      assert.equal(error._tag, "SqlError");
      assert.equal(error.reason.operation, "prepare");
    }),
  );
});

it.effect("returns a typed failure when the database cannot be opened", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      Layer.build(SqliteClient.layer({ filename: "\0" })).pipe(Effect.scoped),
    );

    assert.equal(error._tag, "SqlError");
    assert.equal(error.reason.operation, "open");
  }),
);

it.effect("original file acquisition remains tied to its inode and owning scope", () =>
  Effect.gen(function* () {
    const folder = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sqlite-identity-")),
    );
    const filename = NodePath.join(folder, "native.sqlite");
    new NodeSqlite.DatabaseSync(filename).close();
    NodeFS.chmodSync(filename, 0o600);
    const scope = yield* Scope.make();
    try {
      const context = yield* Layer.buildWithScope(SqliteClient.layer({ filename }), scope);
      const sql = Context.get(context, SqlClient.SqlClient);
      const original = SqliteClient.getNodeSqliteFileIdentity(sql);
      assert.ok(original);
      assert.equal(SqliteClient.getNodeSqliteFileIdentity(new Proxy(sql, {})), null);
      NodeFS.renameSync(filename, `${filename}.retained`);
      new NodeSqlite.DatabaseSync(filename).close();
      NodeFS.chmodSync(filename, 0o600);
      assert.equal(SqliteClient.getNodeSqliteFileIdentity(sql), null);
      // Repinning a replacement cannot make the original open client own it.
      const replacement = yield* Layer.buildWithScope(SqliteClient.layer({ filename }), scope);
      assert.notEqual(
        SqliteClient.getNodeSqliteFileIdentity(Context.get(replacement, SqlClient.SqlClient))
          ?.inode,
        original.inode,
      );
      NodeFS.rmSync(filename);
      NodeFS.renameSync(`${filename}.retained`, filename);
      assert.deepEqual(SqliteClient.getNodeSqliteFileIdentity(sql), original);
      yield* Scope.close(scope, Exit.void);
      assert.equal(SqliteClient.getNodeSqliteFileIdentity(sql), null);
    } finally {
      yield* Scope.close(scope, Exit.void);
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  }),
);

// Issue #14: a synchronous statement that holds the event loop names itself.
it.effect("records a slow statement with its SQL start, row count and time", () =>
  Effect.gen(function* () {
    const spans: Array<Tracer.Span> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const run = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE n(i INTEGER)`;
      // A recursive count that holds the loop well past the threshold.
      const rows = yield* sql<{ readonly c: number }>`
        WITH RECURSIVE r(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM r WHERE i < 3000000)
        SELECT count(*) AS c FROM r
      `;
      assert.equal(rows[0]?.c, 3000000);
      const values = yield* sql`
        WITH RECURSIVE r(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM r WHERE i < 3000000)
        SELECT count(*) FROM r
      `.values;
      assert.equal(values[0]?.[0], 3000000);
      yield* sql`SELECT 1`;
    }).pipe(
      Effect.provide(SqliteClient.layerMemory({ slowStatementMs: 50 })),
      Effect.withTracer(tracer),
    );
    yield* run;
    const slow = spans.filter((span) => span.name === "turnless.slow-sql");
    assert.equal(slow.length, 2);
    for (const span of slow) {
      const statement = String(span.attributes.get("sql.statement"));
      assert.ok(statement.startsWith("WITH RECURSIVE r(i) AS (SELECT 1 UNION ALL"), statement);
      assert.ok(statement.length <= 120);
      assert.equal(span.attributes.get("sql.rows"), 1);
      assert.ok(Number(span.attributes.get("durationMs")) >= 50);
    }
    // The fast statement leaves no record.
    assert.ok(
      !slow.some((span) => String(span.attributes.get("sql.statement")).startsWith("SELECT 1")),
    );
  }),
);

it("cuts a statement to its first 120 chars on one line", () => {
  const text = SqliteClient.slowStatementText(`SELECT\n   a,\n  b FROM t ${"x".repeat(200)}`);
  assert.ok(text.startsWith("SELECT a, b FROM t x"));
  assert.equal(text.length, 120);
});
