// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/**
 * Session starts, run by the real CodexSessionRuntime against the scripted mock
 * app-server: what a start puts in front of the conversation must not change
 * between starts of the same conversation, and each start leaves one fingerprint.
 */
// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { BoardStore } from "@turnless/board-engine";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import { assert, describe } from "vite-plus/test";

import {
  clearMcpProviderSession,
  secretShellRestriction,
  setMcpProviderSession,
  setSecretShellRestriction,
} from "../../mcp/McpProviderSession.ts";
import { type CodexResumeCursor, makeCodexSessionRuntime } from "./CodexSessionRuntime.ts";

const encodeFixtureJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const peerPath = NodePath.join(
  import.meta.dirname,
  `../testFixtures/codexCollabMockPeer.${HostProcessPlatform.defaultValue() === "win32" ? "cmd" : "sh"}`,
);

/** Every `provider.session.fingerprint` span, with its attributes once it ends. */
const fingerprintTracer = () => {
  const fingerprints: Array<Record<string, unknown>> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        if (span.name === "provider.session.fingerprint")
          fingerprints.push(Object.fromEntries(span.attributes));
      };
      return span;
    },
  });
  return { fingerprints, tracer };
};

/** A Codex home where the ChatGPT app installed its Chrome runtime. */
const chromeHome = (root: string) => {
  const home = NodePath.join(root, "with-chrome");
  const plugin = NodePath.join(home, "plugins", "cache", "openai-bundled", "chrome", "latest");
  const files = [
    NodePath.join(root, "node_repl"),
    NodePath.join(plugin, "scripts", "browser-client.mjs"),
    NodePath.join(plugin, "skills", "control-chrome", "SKILL.md"),
  ];
  for (const file of files) {
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, "");
  }
  NodeFS.writeFileSync(
    NodePath.join(home, "config.toml"),
    `[mcp_servers.node_repl]\ncommand = "${files[0]}"\n`,
  );
  return { home, clientPath: files[1]!, skillPath: files[2]! };
};

const skill = (name: string) => ({
  name,
  path: `/skills/${name}/SKILL.md`,
  description: name,
  enabled: true,
  scope: "user",
});

describe("Codex session starts", () => {
  it.effect("reports the provider sandbox on start and resume and revokes it on close", () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "codex-secret-shell-")),
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.rmSync(root, { recursive: true })));
      const scriptPath = NodePath.join(root, "script.json");
      NodeFS.writeFileSync(
        scriptPath,
        encodeFixtureJson({
          rootThreadId: "provider-thread",
          notifications: [],
          recordThreadOpens: true,
          resumedSandbox: { type: "dangerFullAccess" },
        }),
      );

      const start = (expected: string | null, resumeCursor?: CodexResumeCursor) =>
        Effect.gen(function* () {
          const restrictions: Array<string | null> = [];
          const runtime = yield* makeCodexSessionRuntime({
            threadId: ThreadId.make("seat"),
            binaryPath: peerPath,
            homePath: root,
            cwd: root,
            runtimeMode: "full-access",
            environment: { PATH: process.env.PATH, T3_CODEX_COLLAB_SCRIPT: scriptPath },
            onSecretShellRestriction: (restriction) => restrictions.push(restriction),
            ...(resumeCursor ? { resumeCursor } : {}),
          });
          const session = yield* runtime.start();
          assert.deepEqual(restrictions, [expected]);
          yield* runtime.close;
          assert.equal(restrictions.at(-1), "The Codex session has stopped.");
          return session.resumeCursor as CodexResumeCursor;
        }).pipe(Effect.scoped);

      const cursor = yield* start("The Codex session uses workspace-write.");
      yield* start(null, cursor);
      const opens = NodeFS.readFileSync(`${scriptPath}.opens`, "utf8").trim().split("\n");
      assert.deepEqual(
        opens.map((entry) => (JSON.parse(entry) as { method: string }).method),
        ["thread/start", "thread/resume"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  if (HostProcessPlatform.defaultValue() !== "win32") {
    it.effect.each([
      ["SIGKILL", false],
      ["SIGTERM", false],
      ["SIGTERM", true],
      ["scope close", false],
    ] as const)("184 revokes the stopped peer on %s (replacement: %s)", ([signal, replaced]) =>
      Effect.gen(function* () {
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "codex-attestation-")),
        );
        const threadId = ThreadId.make("fixture-attestation-seat");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            clearMcpProviderSession(threadId);
            NodeFS.rmSync(root, { recursive: true });
          }),
        );
        const scriptPath = NodePath.join(root, "script.json");
        NodeFS.writeFileSync(
          scriptPath,
          encodeFixtureJson({
            recordPid: true,
            rootThreadId: "provider-thread",
            notifications: [],
            resumedSandbox: { type: "dangerFullAccess" },
          }),
        );
        const providerSession = {
          environmentId: EnvironmentId.make("fixture-environment"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          threadId,
          providerSessionId: "fixture-original",
          endpoint: "http://localhost",
          authorizationHeader: "fixture",
        };
        setMcpProviderSession(providerSession);
        const stopped = Promise.withResolvers<void>();
        const replacement = { ...providerSession, providerSessionId: "fixture-replacement" };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* makeCodexSessionRuntime({
              threadId,
              binaryPath: peerPath,
              homePath: root,
              cwd: root,
              runtimeMode: "full-access",
              resumeCursor: { threadId: "provider-thread" },
              environment: { PATH: process.env.PATH, T3_CODEX_COLLAB_SCRIPT: scriptPath },
              onSecretShellRestriction(restriction) {
                setSecretShellRestriction(providerSession, restriction);
                if (restriction === "The Codex session has stopped.") stopped.resolve();
              },
            });
            yield* runtime.start();
            assert.isNull(secretShellRestriction(threadId, providerSession.providerSessionId));

            if (replaced) {
              setMcpProviderSession(replacement);
              setSecretShellRestriction(replacement, null);
            }

            if (signal === "scope close") return;
            const pid = Number(NodeFS.readFileSync(`${scriptPath}.pid`, "utf8"));
            assert.isTrue(Number.isSafeInteger(pid) && pid > 0);
            process.kill(pid, signal);
            yield* Effect.promise(() => stopped.promise);
          }),
        );
        if (replaced) {
          assert.isNull(secretShellRestriction(threadId, replacement.providerSessionId));
        } else {
          assert.equal(
            secretShellRestriction(threadId, providerSession.providerSessionId),
            "The Codex session has stopped.",
          );
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  }

  it.effect("applies the configured seat limit on real start and resume, but not to another thread", () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "codex-pilot-")));
      yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })));
      const database = NodePath.join(root, "board.sqlite");
      const board = new BoardStore({ path: database });
      try {
        board.db.exec("CREATE TABLE turnless_agent_roster(native_thread_id TEXT,lifecycle TEXT); INSERT INTO turnless_agent_roster VALUES('seat','active')");
      } finally { board.close(); }
      NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "");
      NodeFS.writeFileSync(NodePath.join(root, "board-view.json"), encodeFixtureJson({ version: "turnless.board-view.v2", projects: [{ projectId: "p", title: "Project", database }] }), { mode: 0o600 });
      NodeFS.writeFileSync(NodePath.join(root, "seat-compaction.json"), encodeFixtureJson({ seats: { seat: { codex: 120_000 }, bystander: { codex: 120_000 } } }), { mode: 0o600 });
      const scriptPath = NodePath.join(root, "script.json");
      NodeFS.writeFileSync(scriptPath, encodeFixtureJson({ rootThreadId: "provider-thread", notifications: [], recordThreadOpens: true, skills: [] }));
      const start = (threadId: string, resumeCursor?: CodexResumeCursor) => Effect.gen(function* () {
        const runtime = yield* makeCodexSessionRuntime({ threadId: ThreadId.make(threadId), binaryPath: peerPath,
          homePath: root, cwd: root, runtimeMode: "full-access", compactionRoot: root,
          environment: { ...process.env, T3_CODEX_COLLAB_SCRIPT: scriptPath, TURNLESS_EXPERIMENT_ROOT: "/not-the-host-root" },
          ...(resumeCursor ? { resumeCursor } : {}) });
        const session = yield* runtime.start();
        yield* runtime.close;
        return session.resumeCursor as CodexResumeCursor;
      }).pipe(Effect.scoped);
      const cursor = yield* start("seat");
      yield* start("seat", cursor);
      yield* start("bystander");
      const opens = NodeFS.readFileSync(`${scriptPath}.opens`, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method: string; params: { config?: Record<string, unknown> } });
      assert.deepEqual(opens.map((open) => open.method), ["thread/start", "thread/resume", "thread/start"]);
      assert.equal(opens[0]?.params.config?.model_auto_compact_token_limit, 120_000);
      assert.equal(opens[1]?.params.config?.model_auto_compact_token_limit, 120_000);
      assert.equal(opens[0]?.params.config?.model_auto_compact_token_limit_scope, "total");
      assert.equal(opens[1]?.params.config?.model_auto_compact_token_limit_scope, "total");
      assert.isUndefined(opens[2]?.params.config?.model_auto_compact_token_limit);
      assert.isUndefined(opens[2]?.params.config?.model_auto_compact_token_limit_scope);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect(
    "keep a conversation's instructions and skills across restarts and accounts, with one fingerprint each",
    () => {
      const { fingerprints, tracer } = fingerprintTracer();
      return Effect.gen(function* () {
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "codex-start-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
        );
        const withChrome = chromeHome(root);
        const withoutChrome = NodePath.join(root, "without-chrome");
        NodeFS.mkdirSync(withoutChrome);
        const scriptPath = NodePath.join(root, "script.json");

        const start = (input: {
          readonly account: string;
          readonly home: string;
          readonly skills: ReadonlyArray<ReturnType<typeof skill>>;
          readonly resumeCursor?: CodexResumeCursor;
        }) =>
          Effect.gen(function* () {
            NodeFS.writeFileSync(
              scriptPath,
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify({
                rootThreadId: "provider-thread",
                notifications: [],
                recordThreadOpens: true,
                skills: [{ cwd: root, skills: input.skills, errors: [] }],
              }),
            );
            const runtime = yield* makeCodexSessionRuntime({
              threadId: ThreadId.make("seat"),
              providerInstanceId: ProviderInstanceId.make(input.account),
              binaryPath: peerPath,
              homePath: input.home,
              cwd: root,
              runtimeMode: "full-access",
              effort: "high",
              environment: { ...process.env, T3_CODEX_COLLAB_SCRIPT: scriptPath },
              ...(input.resumeCursor ? { resumeCursor: input.resumeCursor } : {}),
            });
            const session = yield* runtime.start();
            yield* runtime.close;
            return session.resumeCursor as CodexResumeCursor;
          }).pipe(Effect.scoped);

        const first = yield* start({
          account: "codex_a",
          home: withChrome.home,
          skills: [skill("alpha"), skill("beta")],
        });
        assert.deepEqual(first.chrome, {
          clientPath: withChrome.clientPath,
          skillPath: withChrome.skillPath,
        });
        // The next start resumes on another account, whose home has no Chrome
        // runtime, and finds the same skills in another order.
        yield* start({
          account: "codex_b",
          home: withoutChrome,
          skills: [skill("beta"), skill("alpha")],
          resumeCursor: first,
        });
        // A new conversation decides again.
        yield* start({ account: "codex_b", home: withoutChrome, skills: [skill("alpha")] });

        const opens = NodeFS.readFileSync(`${scriptPath}.opens`, "utf8")
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                method: string;
                params: { developerInstructions?: string; config?: unknown };
              },
          );
        assert.deepEqual(
          opens.map((open) => open.method),
          ["thread/start", "thread/resume", "thread/start"],
        );
        assert.include(opens[0]!.params.developerInstructions, withChrome.clientPath);
        assert.equal(
          opens[1]!.params.developerInstructions,
          opens[0]!.params.developerInstructions,
        );
        assert.deepEqual(opens[1]!.params.config, opens[0]!.params.config);
        assert.notInclude(opens[2]!.params.developerInstructions ?? "", "## Chrome");

        assert.equal(fingerprints.length, 3);
        const [started, resumed] = fingerprints;
        assert.deepInclude(started, {
          "provider.instance_id": "codex_a",
          "session.effort": "high",
          "session.cli_version": "t3-collab-mock/0.0.0",
        });
        assert.equal(resumed!["provider.instance_id"], "codex_b");
        for (const part of [
          "session.instructions_hash",
          "session.skills_hash",
          "session.tools_hash",
        ])
          assert.equal(resumed![part], started![part]);
        assert.notEqual(resumed!["session.fingerprint"], started!["session.fingerprint"]);
        for (const part of Object.values(started!))
          assert.notInclude(String(part), "Chrome", "no instruction text is recorded");
      }).pipe(Effect.withTracer(tracer), Effect.scoped, Effect.provide(NodeServices.layer));
    },
  );

  // Live clock: the slow compaction below runs in real time against the mock.
  it.live("compact a resumed conversation once when its instructions changed", () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "codex-start-")),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );
      const scriptPath = NodePath.join(root, "script.json");
      const methodsPath = `${scriptPath}.methods`;

      // One start and turn; the methods it sent, and the cursor it left.
      const startAndSend = (resumeCursor?: CodexResumeCursor, compactionDelayMs = 0) =>
        Effect.gen(function* () {
          NodeFS.rmSync(methodsPath, { force: true });
          NodeFS.writeFileSync(
            scriptPath,
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify({
              rootThreadId: "provider-thread",
              notifications: [],
              recordMethods: true,
              compactionDelayMs,
            }),
          );
          const runtime = yield* makeCodexSessionRuntime({
            threadId: ThreadId.make("seat"),
            binaryPath: peerPath,
            homePath: root,
            cwd: root,
            runtimeMode: "full-access",
            environment: { ...process.env, T3_CODEX_COLLAB_SCRIPT: scriptPath },
            ...(resumeCursor ? { resumeCursor } : {}),
          });
          // Start must not wait for the compaction: the reactor gives a start 60 s,
          // and a compaction can take longer than that.
          const session = yield* runtime.start().pipe(Effect.timeout("2 seconds"));
          assert.equal(session.status, "ready");
          assert.equal(session.activeTurnId, undefined, "the compaction turn is not the seat's");
          yield* runtime.sendTurn({ input: "hello" });
          yield* runtime.close;
          const methods = NodeFS.existsSync(methodsPath)
            ? NodeFS.readFileSync(methodsPath, "utf8").trim().split("\n")
            : [];
          return { methods, cursor: session.resumeCursor as CodexResumeCursor };
        }).pipe(Effect.scoped);

      const fresh = yield* startAndSend();
      assert.deepEqual(fresh.methods, ["turn/start"], "a new conversation has fresh instructions");

      const same = yield* startAndSend(fresh.cursor);
      assert.deepEqual(same.methods, ["turn/start"], "unchanged instructions: no compaction");

      const { instructions: _, ...older } = fresh.cursor;
      for (const cursor of [older, { ...fresh.cursor, instructions: "0000000000000000" }]) {
        const resumed = yield* startAndSend(cursor);
        assert.deepEqual(resumed.methods, ["thread/compact/start", "compacted", "turn/start"]);
        assert.equal(resumed.cursor.instructions, fresh.cursor.instructions);
      }
      assert.isString(fresh.cursor.instructions);

      // A slow compaction: start still finishes at once and saves the new hash;
      // the first turn waits for the compaction, so it never replaces it.
      const slow = yield* startAndSend(
        { ...fresh.cursor, instructions: "1111111111111111" },
        4_000,
      );
      assert.deepEqual(slow.methods, ["thread/compact/start", "compacted", "turn/start"]);
      assert.equal(slow.cursor.instructions, fresh.cursor.instructions);
      const next = yield* startAndSend(slow.cursor);
      assert.deepEqual(next.methods, ["turn/start"], "the saved hash ends the compaction loop");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
