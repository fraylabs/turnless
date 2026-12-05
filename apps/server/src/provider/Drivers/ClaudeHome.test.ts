import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import {
  CLAUDE_POOLED_CONTINUATION_KEY,
  claudeSecureStorageNeedsInstanceScope,
  claudeSignedOutMessage,
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  makeClaudeSecureStorageInstance,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";

it.layer(NodeServices.layer)("ClaudeHome", (it) => {
  describe("Claude secure-storage namespace selection", () => {
    it("keeps the first settings entry unscoped regardless of runtime load order", () => {
      const baseEnv = { HOME: "/u" };
      const shared = { homePath: "/u/.claude-northwind" };
      const instances = [
        makeClaudeSecureStorageInstance("claudeAgent", shared, baseEnv),
        makeClaudeSecureStorageInstance("northwindClaude", shared, baseEnv),
        makeClaudeSecureStorageInstance(
          "claudeGmail",
          { homePath: "/u/.claude-alex-personal" },
          baseEnv,
        ),
      ];

      // Evaluate the later instance first to model it loading first. Ownership
      // still follows the stable settings order, not runtime evaluation order.
      expect(
        claudeSecureStorageNeedsInstanceScope("northwindClaude", shared, baseEnv, instances),
      ).toBe(true);
      expect(
        claudeSecureStorageNeedsInstanceScope("claudeAgent", shared, baseEnv, instances),
      ).toBe(false);
      expect(
        claudeSecureStorageNeedsInstanceScope(
          "claudeGmail",
          { homePath: "/u/.claude-alex-personal" },
          baseEnv,
          instances,
        ),
      ).toBe(false);
    });
  });

  describe("Claude home resolution", () => {
    it.effect("does not reuse the default keychain scope for another account folder", () =>
      Effect.gen(function* () {
        const env = yield* makeClaudeEnvironment(
          { homePath: "/acct/one" },
          { HOME: "/u", CLAUDE_CONFIG_DIR: "/u/.claude", CLAUDE_SECURESTORAGE_CONFIG_DIR: "" },
        );
        expect(env.CLAUDE_CONFIG_DIR).toBe("/acct/one");
        expect(env).not.toHaveProperty("CLAUDE_SECURESTORAGE_CONFIG_DIR");
        expect(env.HOME).toBe("/u");
      }),
    );
    it.effect("keeps the discovered default folder's original keychain scope", () =>
      Effect.gen(function* () {
        const env = yield* makeClaudeEnvironment(
          { homePath: "/u/.claude" },
          { HOME: "/u", CLAUDE_CONFIG_DIR: "/u/.claude", CLAUDE_SECURESTORAGE_CONFIG_DIR: "" },
        );
        expect(env.CLAUDE_CONFIG_DIR).toBe("/u/.claude");
        expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe("");
      }),
    );
    it.effect(
      "isolates shadow authentication while retaining a project-scoped continuation group",
      () =>
        Effect.gen(function* () {
          const config = {
            homePath: "/history",
            shadowHomePath: "/account-one",
            historyProjectPath: "/project",
          };
          const env = yield* makeClaudeEnvironment(config, { HOME: "/real-home" });
          expect(env.HOME).toBe("/real-home");
          expect(env.CLAUDE_CONFIG_DIR).toBe("/account-one");
          expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe("/account-one");
          const group = yield* makeClaudeContinuationGroupKey(config);
          expect(
            yield* makeClaudeContinuationGroupKey({ ...config, shadowHomePath: "/account-two" }),
          ).toBe(group);
          expect(
            yield* makeClaudeContinuationGroupKey({ ...config, historyProjectPath: "/other" }),
          ).not.toBe(group);
          expect(
            yield* makeClaudeCapabilitiesCacheKey({ ...config, binaryPath: "claude" }),
          ).not.toBe(
            yield* makeClaudeCapabilitiesCacheKey({
              ...config,
              binaryPath: "claude",
              shadowHomePath: "/account-two",
            }),
          );
        }),
    );
    it.effect("puts standalone accounts in the pooled continuation group", () =>
      Effect.gen(function* () {
        const config = { homePath: "", shadowHomePath: "/account-one", historyProjectPath: "" };
        const env = yield* makeClaudeEnvironment(config, { HOME: "/real-home" });
        expect(env.CLAUDE_CONFIG_DIR).toBe("/account-one");
        expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe("/account-one");
        expect(yield* makeClaudeContinuationGroupKey(config)).toBe(CLAUDE_POOLED_CONTINUATION_KEY);
        expect(
          yield* makeClaudeContinuationGroupKey({ ...config, shadowHomePath: "/account-two" }),
        ).toBe(yield* makeClaudeContinuationGroupKey({ homePath: "/account-three" }));
        expect(
          yield* makeClaudeContinuationGroupKey({
            homePath: "/base",
            shadowHomePath: "/account-one",
            historyProjectPath: "/workspace/northwind",
          }),
        ).toBe("claude:history:/base:/workspace/northwind");
      }),
    );
    it.effect("uses the process home when no Claude home override is configured", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const resolved = path.resolve(NodeOS.homedir());

        expect(yield* resolveClaudeHomePath({ homePath: "" })).toBe(resolved);
        expect(yield* makeClaudeEnvironment({ homePath: "" })).toBe(process.env);
      }),
    );

    it.effect("resolves configured Claude HOME and stamps continuation/cache keys with it", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = "~/.claude-work";
        const resolved = path.resolve(NodeOS.homedir(), ".claude-work");

        expect(yield* resolveClaudeHomePath({ homePath })).toBe(resolved);
        expect((yield* makeClaudeEnvironment({ homePath })).CLAUDE_CONFIG_DIR).toBe(resolved);
        expect(yield* makeClaudeContinuationGroupKey({ homePath })).toBe(
          CLAUDE_POOLED_CONTINUATION_KEY,
        );
        expect(yield* makeClaudeCapabilitiesCacheKey({ binaryPath: "claude", homePath })).toBe(
          `claude\0${resolved}\0`,
        );
      }),
    );

    it("points the signed-out hint at the configured Claude home", () => {
      const experimentRoot = process.env.TURNLESS_EXPERIMENT_ROOT;
      delete process.env.TURNLESS_EXPERIMENT_ROOT;
      try {
        expect(claudeSignedOutMessage({ configDir: undefined, cwd: "/synthetic" })).toContain(
          "run `claude auth login`",
        );
        const configDir = "/synthetic/Claude work's $literal";
        const message = claudeSignedOutMessage({ configDir, cwd: "/synthetic/project" });
        expect(message).toContain(`CLAUDE_CONFIG_DIR set to "${configDir}"`);
        expect(message).not.toContain("CLAUDE_CONFIG_DIR=");
        expect(message).toContain("then start a new thread");
      } finally {
        if (experimentRoot !== undefined) process.env.TURNLESS_EXPERIMENT_ROOT = experimentRoot;
      }
    });

    it.effect("separates capability probes by cwd", () =>
      Effect.gen(function* () {
        const config = { binaryPath: "claude", homePath: "" };
        const first = yield* makeClaudeCapabilitiesCacheKey(config, "/repo-a");
        const second = yield* makeClaudeCapabilitiesCacheKey(config, "/repo-b");
        expect(first).not.toBe(second);
      }),
    );

    it.effect("keeps continuation compatible across instances with the same Claude HOME", () =>
      Effect.gen(function* () {
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" })).toBe(
          CLAUDE_POOLED_CONTINUATION_KEY,
        );
      }),
    );
  });
});
