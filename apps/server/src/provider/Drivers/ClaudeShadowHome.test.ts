// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ClaudeSettings } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  claudeProjectKey,
  claudeSharesShadowHistory,
  prepareClaudeShadowHistory,
  verifyClaudeShadowAccount,
} from "./ClaudeShadowHome.ts";

const makeConfig = Schema.decodeUnknownSync(ClaudeSettings);
describe("Claude shadow homes", () => {
  it("refuses existing account history instead of replacing it", async () => {
    const root = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "turnless-claude-conflict-")),
    );
    try {
      const base = NodePath.join(root, "history");
      const shadow = NodePath.join(root, "account");
      const project = NodePath.join(root, "project");
      const destination = NodePath.join(shadow, "projects", claudeProjectKey(project));
      await NodeFSP.mkdir(base);
      await NodeFSP.mkdir(destination, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(destination, "retained.jsonl"), "retained\n");
      const config = makeConfig({
        homePath: base,
        shadowHomePath: shadow,
        historyProjectPath: project,
      });
      await expect(prepareClaudeShadowHistory(config, project, "session-one")).rejects.toThrow(
        "not overwritten",
      );
      expect(await NodeFSP.readFile(NodePath.join(destination, "retained.jsonl"), "utf8")).toBe(
        "retained\n",
      );
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
  it("shares only the selected project and exact session, retaining separate credentials", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "turnless-claude-shadow-"));
    try {
      const base = NodePath.join(root, "history");
      const project = NodePath.join(root, "project");
      const key = claudeProjectKey(project);
      await NodeFSP.mkdir(NodePath.join(base, "projects", key), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(base, "projects", key, "session-one.jsonl"), "first\n");
      await NodeFSP.mkdir(NodePath.join(base, "projects", "private-other-project"));
      const configs = [];
      for (const account of ["one", "two"]) {
        const shadow = NodePath.join(root, account);
        await NodeFSP.mkdir(shadow);
        await NodeFSP.writeFile(NodePath.join(shadow, ".credentials.json"), account);
        const config = makeConfig({
          homePath: base,
          shadowHomePath: shadow,
          historyProjectPath: project,
          expectedAccountEmail: `${account}@example.test`,
        });
        configs.push(config);
        await prepareClaudeShadowHistory(config, project, "session-one");
        expect(
          await NodeFSP.readFile(
            NodePath.join(shadow, "projects", key, "session-one.jsonl"),
            "utf8",
          ),
        ).toBe("first\n");
        expect(await NodeFSP.readFile(NodePath.join(shadow, ".credentials.json"), "utf8")).toBe(
          account,
        );
        await expect(NodeFSP.stat(NodePath.join(shadow, "session-env"))).rejects.toThrow();
        await expect(NodeFSP.stat(NodePath.join(shadow, "tasks"))).rejects.toThrow();
        await expect(
          NodeFSP.stat(NodePath.join(shadow, "projects", "private-other-project")),
        ).rejects.toThrow();
        await expect(prepareClaudeShadowHistory(config, root, "session-one")).rejects.toThrow(
          "outside",
        );
      }
      await NodeFSP.appendFile(
        NodePath.join(configs[0]!.shadowHomePath!, "projects", key, "session-one.jsonl"),
        "continued\n",
      );
      expect(
        await NodeFSP.readFile(
          NodePath.join(configs[1]!.shadowHomePath!, "projects", key, "session-one.jsonl"),
          "utf8",
        ),
      ).toBe("first\ncontinued\n");
      await prepareClaudeShadowHistory(configs[1]!, project, "session-one");
      await prepareClaudeShadowHistory(configs[1]!, project, "session-one", true);
      await expect(
        prepareClaudeShadowHistory(configs[1]!, project, "missing", true),
      ).rejects.toThrow();
      await expect(prepareClaudeShadowHistory(configs[1]!, project, "../escape")).rejects.toThrow();
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("checks the exact subscription account and rejects API overrides before execution", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "turnless-claude-auth-"));
    try {
      const binary = NodePath.join(root, "claude");
      await NodeFSP.writeFile(
        binary,
        `#!${process.execPath}\nconsole.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',email:'work@example.test'}));\n`,
        { mode: 0o700 },
      );
      const config = makeConfig({
        binaryPath: binary,
        homePath: NodePath.join(root, "base"),
        shadowHomePath: root,
        historyProjectPath: root,
        expectedAccountEmail: "work@example.test",
      });
      const env = { CLAUDE_CONFIG_DIR: root, CLAUDE_SECURESTORAGE_CONFIG_DIR: root };
      await verifyClaudeShadowAccount(config, env);
      await expect(
        verifyClaudeShadowAccount({ ...config, expectedAccountEmail: "wrong@example.test" }, env),
      ).rejects.toThrow("does not match");
      await expect(
        verifyClaudeShadowAccount(config, { ...env, ANTHROPIC_API_KEY: "synthetic" }),
      ).rejects.toThrow("conflicts");
      await expect(
        verifyClaudeShadowAccount(config, {
          ...env,
          CLAUDE_SECURESTORAGE_CONFIG_DIR: "/different",
        }),
      ).rejects.toThrow("does not match");
      await expect(
        verifyClaudeShadowAccount({ ...config, expectedAccountEmail: "" }, env),
      ).rejects.toThrow("requires");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
  it("accepts a standalone account with only its own login folder and expected email", async () => {
    const root = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "turnless-claude-standalone-")),
    );
    try {
      const shadow = NodePath.join(root, "account");
      await NodeFSP.mkdir(shadow);
      const binary = NodePath.join(root, "claude");
      await NodeFSP.writeFile(
        binary,
        `#!${process.execPath}\nconsole.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',email:'solo@example.test'}));\n`,
        { mode: 0o700 },
      );
      const config = makeConfig({
        binaryPath: binary,
        shadowHomePath: shadow,
        expectedAccountEmail: "solo@example.test",
      });
      expect(claudeSharesShadowHistory(config)).toBe(false);
      const env = { CLAUDE_CONFIG_DIR: shadow, CLAUDE_SECURESTORAGE_CONFIG_DIR: shadow };
      await verifyClaudeShadowAccount(config, env);
      // No shared history is linked for a standalone account.
      await prepareClaudeShadowHistory(config, root, "session-one");
      await expect(NodeFSP.stat(NodePath.join(shadow, "projects"))).rejects.toThrow();
      await expect(NodeFSP.stat(NodePath.join(shadow, "file-history"))).rejects.toThrow();
      // The expected email stays required.
      await expect(
        verifyClaudeShadowAccount({ ...config, expectedAccountEmail: "" }, env),
      ).rejects.toThrow("expected account email");
      // Asking for shared history with only one half is an explicit error.
      await expect(
        verifyClaudeShadowAccount({ ...config, historyProjectPath: root }, env),
      ).rejects.toThrow("needs both");
      await expect(
        prepareClaudeShadowHistory({ ...config, homePath: root }, root, "session-one"),
      ).rejects.toThrow("needs both");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
