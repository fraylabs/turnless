// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { it, assert } from "@effect/vitest";
import {
  NO_SKILL_ROLE,
  prepareSkillRole,
  readRoleGuidanceShown,
  roleGuidanceForTurn,
  roleGuidanceShown,
} from "./skillRoleDelivery.ts";

async function writableTestTree(path: string, readOnly = false): Promise<void> {
  const info = await NodeFSP.lstat(path);
  if (info.isSymbolicLink()) return;
  await NodeFSP.chmod(
    path,
    info.isDirectory() ? (readOnly ? 0o500 : 0o700) : readOnly ? 0o400 : 0o600,
  );
  if (info.isDirectory())
    for (const entry of await NodeFSP.readdir(path))
      await writableTestTree(NodePath.join(path, entry), readOnly);
}
const temporaryDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* fs.makeTempDirectoryScoped();
  yield* Effect.addFinalizer(() => Effect.promise(() => writableTestTree(path)));
  return path;
});

const file = (path: string, content: Uint8Array) => ({
  path,
  base64: Buffer.from(content).toString("base64"),
  sha256: NodeCrypto.createHash("sha256").update(content).digest("hex"),
});
const main = file("SKILL.md", Buffer.from("Read references/guide.md before acting.\n"));
const copy = {
  id: "review",
  name: "Review",
  source: "review",
  instructions: Buffer.from(main.base64, "base64").toString(),
  sha256: main.sha256,
  files: [
    main,
    file("references/guide.md", Buffer.from("Check all changes.\n")),
    file("assets/sample.bin", new Uint8Array([0, 255, 1])),
  ],
};
const inventory = {
  copies: [copy],
  roles: [{ id: "reviewer", name: "Reviewer", skillIds: [copy.id] }],
  threads: { assigned: "reviewer" },
};

it.layer(NodeServices.layer)("skill role delivery", (it) => {
  it.effect(
    "provides full pinned folders only to the assigned thread, without executing scripts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* temporaryDirectory;
          assert.equal(
            yield* prepareSkillRole({
              inventory,
              threadId: "other",
              provider: "codex",
              attachmentsDir: root,
            }),
            undefined,
          );
          assert.deepEqual(yield* fs.readDirectory(root), []);
          for (const provider of ["codex", "claudeAgent"]) {
            const context = yield* prepareSkillRole({
              inventory,
              threadId: "assigned",
              provider,
              attachmentsDir: root,
            });
            assert.include(context!, "Turnless role: Reviewer");
            assert.include(context!, main.sha256);
          }
          for (const folder of yield* fs.readDirectory(root)) {
            assert.equal(
              yield* fs.readFileString(path.join(root, folder, "references/guide.md")),
              "Check all changes.\n",
            );
            assert.deepEqual(
              Array.from(yield* fs.readFile(path.join(root, folder, "assets/sample.bin"))),
              [0, 255, 1],
            );
          }
        }),
      ),
  );
  it.effect("rejects tampered pins and traversal before writing any files", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* temporaryDirectory;
        for (const bad of [
          { ...copy, files: [{ ...main, sha256: "0".repeat(64) }] },
          { ...copy, files: [main, file("../escape", Buffer.from("bad"))] },
        ]) {
          yield* prepareSkillRole({
            inventory: { ...inventory, copies: [bad] },
            threadId: "assigned",
            provider: "codex",
            attachmentsDir: root,
          }).pipe(Effect.flip);
          assert.deepEqual(yield* fs.readDirectory(root), []);
        }
      }),
    ),
  );
  it.effect("fails explicitly for an assigned unsupported harness", () =>
    Effect.gen(function* () {
      const error = yield* prepareSkillRole({
        inventory,
        threadId: "assigned",
        provider: "grok",
        attachmentsDir: "/unused",
      }).pipe(Effect.flip);
      assert.include(String(error), "Codex and Claude");
    }),
  );
});

it.layer(NodeServices.layer)("skill bundle retention", (it) => {
  it.effect("reuses verified bundles concurrently and preserves changed versions", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* temporaryDirectory;
        const prepare = (selected = inventory) =>
          prepareSkillRole({
            inventory: selected,
            threadId: "assigned",
            provider: "codex",
            attachmentsDir: root,
          });
        const contexts = yield* Effect.all(
          Array.from({ length: 8 }, () => prepare()),
          { concurrency: "unbounded" },
        );
        assert.equal(new Set(contexts).size, 1);
        assert.equal((yield* fs.readDirectory(root)).length, 1);
        const changed = {
          ...inventory,
          copies: [
            { ...copy, files: [...copy.files, file("extra.md", Buffer.from("new version"))] },
          ],
        };
        assert.notEqual(yield* prepare(changed), contexts[0]);
        assert.equal((yield* fs.readDirectory(root)).length, 2);
        assert.equal(yield* prepare(), contexts[0]);
      }),
    ),
  );
  it.effect("rejects tampered existing bytes instead of overwriting them", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* temporaryDirectory;
        const prepare = () =>
          prepareSkillRole({
            inventory,
            threadId: "assigned",
            provider: "codex",
            attachmentsDir: root,
          });
        yield* prepare();
        const [folder] = yield* fs.readDirectory(root);
        const target = path.join(root, folder!, "SKILL.md");
        yield* Effect.promise(() => NodeFSP.chmod(target, 0o600));
        yield* fs.writeFileString(target, "tampered");
        yield* Effect.promise(() => NodeFSP.chmod(target, 0o400));
        yield* prepare().pipe(Effect.flip);
        assert.equal(yield* fs.readFileString(target), "tampered");
      }),
    ),
  );
  it.effect("shares a pin across roles and file ordering while retaining legacy folders", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* temporaryDirectory;
        const legacy = path.join(root, "turnless-skills-legacy");
        yield* fs.makeDirectory(legacy);
        yield* fs.writeFileString(path.join(legacy, "kept.txt"), "history");
        const prepare = (selected: typeof inventory) =>
          prepareSkillRole({
            inventory: selected,
            threadId: "assigned",
            provider: "codex",
            attachmentsDir: root,
          });
        const before = yield* prepare(inventory);
        const reordered = { ...inventory, copies: [{ ...copy, files: copy.files.toReversed() }] };
        assert.equal(yield* prepare(reordered), before);
        yield* prepare({ ...reordered, roles: [{ ...inventory.roles[0]!, name: "Another role" }] });
        assert.equal((yield* fs.readDirectory(root)).length, 2);
        assert.equal(yield* fs.readFileString(path.join(legacy, "kept.txt")), "history");
      }),
    ),
  );
  for (const tamper of ["file-link", "directory-link", "root-link", "missing", "extra"] as const) {
    it.effect(`rejects ${tamper} cache changes without repairing or following them`, () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* temporaryDirectory;
          const outside = yield* temporaryDirectory;
          const prepare = () =>
            prepareSkillRole({
              inventory,
              threadId: "assigned",
              provider: "codex",
              attachmentsDir: root,
            });
          yield* prepare();
          const [folder] = yield* fs.readDirectory(root);
          const cached = path.join(root, folder!);
          yield* Effect.promise(async () => {
            await writableTestTree(cached);
            if (tamper === "file-link") {
              await NodeFSP.writeFile(path.join(outside, "original"), copy.instructions);
              await NodeFSP.rm(path.join(cached, "SKILL.md"));
              await NodeFSP.symlink(path.join(outside, "original"), path.join(cached, "SKILL.md"));
            } else if (tamper === "directory-link" || tamper === "root-link") {
              const target = tamper === "root-link" ? cached : path.join(cached, "references");
              await NodeFSP.rename(target, path.join(outside, "original"));
              await NodeFSP.symlink(path.join(outside, "original"), target);
            } else if (tamper === "missing") {
              await NodeFSP.rm(path.join(cached, "SKILL.md"));
            } else {
              await NodeFSP.writeFile(path.join(cached, "unexpected.md"), "unexpected");
            }
            await writableTestTree(cached, true);
          });
          yield* prepare().pipe(Effect.flip);
          assert.deepEqual(yield* fs.readDirectory(root), [folder]);
          if (tamper === "file-link")
            assert.equal(
              yield* fs.readFileString(path.join(outside, "original")),
              copy.instructions,
            );
        }),
      ),
    );
  }
  it.effect("running a Python helper does not poison the next turn with bytecode caches", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* temporaryDirectory;
        const selected = {
          ...inventory,
          copies: [
            {
              ...copy,
              files: [
                ...copy.files,
                file("scripts/run.py", Buffer.from("import helper\nprint(helper.answer)\n")),
                file("scripts/helper.py", Buffer.from("answer = 42\n")),
              ],
            },
          ],
        };
        const prepare = () =>
          prepareSkillRole({
            inventory: selected,
            threadId: "assigned",
            provider: "codex",
            attachmentsDir: root,
          });
        const context = yield* prepare();
        const [folder] = yield* fs.readDirectory(root);
        const result = yield* Effect.promise(() =>
          NodeUtil.promisify(NodeChildProcess.execFile)("python3", [
            path.join(root, folder!, "scripts/run.py"),
          ]),
        );
        assert.equal(result.stdout.trim(), "42");
        assert.equal(yield* prepare(), context);
        assert.deepEqual((yield* fs.readDirectory(path.join(root, folder!, "scripts"))).sort(), [
          "helper.py",
          "run.py",
        ]);
      }),
    ),
  );
});

it("gives a conversation its role guidance once, a changed one again, and says when it's removed", () => {
  const reviewer = "Turnless role: Reviewer";
  const shown = roleGuidanceShown("a", reviewer);
  // A new conversation gets the role; the same conversation doesn't again.
  assert.equal(roleGuidanceForTurn(reviewer, "a", undefined), reviewer);
  assert.equal(roleGuidanceForTurn(reviewer, "b", shown), reviewer);
  assert.equal(roleGuidanceForTurn(reviewer, "a", shown), undefined);
  assert.equal(roleGuidanceForTurn("Turnless role: Writer", "a", shown), "Turnless role: Writer");
  // A removed role is superseded once; a thread that never had one gets nothing.
  assert.equal(roleGuidanceForTurn(undefined, "a", shown), NO_SKILL_ROLE);
  assert.equal(
    roleGuidanceForTurn(undefined, "a", roleGuidanceShown("a", NO_SKILL_ROLE)),
    undefined,
  );
  assert.equal(roleGuidanceForTurn(undefined, "a", undefined), undefined);
  assert.equal(roleGuidanceForTurn(undefined, "b", shown), undefined);
  // After a compaction the summary may or may not keep it: the role goes again, and
  // a removed one is superseded.
  const compacted = { ...shown, compacted: true as const };
  assert.equal(roleGuidanceForTurn(reviewer, "a", compacted), reviewer);
  assert.equal(roleGuidanceForTurn(undefined, "a", compacted), NO_SKILL_ROLE);
  assert.notInclude(NO_SKILL_ROLE, "this turn");
});

it("reads the role guidance record back from a runtime payload", () => {
  const shown = { ...roleGuidanceShown("a", "Turnless role: Reviewer"), compacted: true as const };
  assert.deepEqual(readRoleGuidanceShown({ activeTurnId: null, roleGuidance: shown }), shown);
  assert.equal(readRoleGuidanceShown({ roleGuidance: { conversation: "a" } }), undefined);
  assert.equal(readRoleGuidanceShown(null), undefined);
});
