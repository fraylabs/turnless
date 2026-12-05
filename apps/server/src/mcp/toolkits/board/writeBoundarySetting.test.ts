// @effect-diagnostics nodeBuiltinImport:off - isolated settings fixture
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { afterEach, describe } from "vite-plus/test";

import { ProjectBoardService, type ProjectBoardScope } from "../../ProjectBoardService.ts";
import { writeBoundarySetting } from "./writeBoundarySetting.ts";

const roots: string[] = [];
const previousRoot = process.env.TURNLESS_EXPERIMENT_ROOT;
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
  if (previousRoot === undefined) delete process.env.TURNLESS_EXPERIMENT_ROOT;
  else process.env.TURNLESS_EXPERIMENT_ROOT = previousRoot;
});

const fixture = (administrators: string[]) => {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "boundary-set-")));
  roots.push(root);
  process.env.TURNLESS_EXPERIMENT_ROOT = root;
  const board = {
    admins: () => Effect.succeed({ administrators }),
  } as unknown as ProjectBoardService["Service"];
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R | ProjectBoardService>) =>
    Effect.provideService(effect, ProjectBoardService, board);
  const scope = (invokingThreadId: string) =>
    ({ projectId: "project", invokingThreadId, threads: [] }) as unknown as ProjectBoardScope;
  return { root, provide, scope };
};

describe("write-boundary.set", () => {
  it.effect("only roster administrators may change the app setting", () =>
    Effect.gen(function* () {
      const f = fixture(["admin"]);
      const denied = yield* f
        .provide(
          writeBoundarySetting(f.scope("worker"), {
            command: "write-boundary.set",
            key: "turn-off",
            enabled: false,
          }),
        )
        .pipe(Effect.flip);
      expect(denied.code).toBe("permission_denied");
      expect(NodeFS.existsSync(NodePath.join(f.root, "write-boundaries.json"))).toBe(false);

      const result = yield* f.provide(
        writeBoundarySetting(f.scope("admin"), {
          command: "write-boundary.set",
          key: "turn-off",
          enabled: false,
        }),
      );
      expect(result).toEqual({ enabled: false, appliesOnNextSession: true });
      const stored = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(
        NodeFS.readFileSync(NodePath.join(f.root, "write-boundaries.json"), "utf8"),
      );
      expect(stored).toMatchObject({ enabled: false });
    }),
  );
});
