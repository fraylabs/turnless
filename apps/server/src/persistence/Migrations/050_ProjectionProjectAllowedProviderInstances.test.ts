import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

layer("050_ProjectionProjectAllowedProviderInstances", (it) => {
  it.effect("adds the nullable allowed provider instance IDs JSON", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 49 });
      yield* runMigrations({ toMigrationInclusive: 50 });

      const columns = yield* sql<{ readonly name: string; readonly notnull: number }>`
        PRAGMA table_info(projection_projects)
      `;
      const allowedProviderInstanceIds = columns.find(
        (column) => column.name === "allowed_provider_instance_ids_json",
      );

      assert.equal(allowedProviderInstanceIds?.name, "allowed_provider_instance_ids_json");
      assert.equal(allowedProviderInstanceIds?.notnull, 0);
    }),
  );
});
