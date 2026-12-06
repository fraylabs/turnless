import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import { createModelSelection } from "@t3tools/shared/model";
import { expect } from "vite-plus/test";

import { CodexSettings, ProviderInstanceId, TextGenerationError } from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";
import * as TextGeneration from "./TextGeneration.ts";
import { makeCodexTextGeneration } from "./CodexTextGeneration.ts";
import { writeFakeCli } from "../testUtils/fakeCli.ts";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DEFAULT_TEST_MODEL_SELECTION = createModelSelection(
  ProviderInstanceId.make("codex"),
  "gpt-5.4-mini",
);

const CodexTextGenerationTestLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-codex-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

interface FakeCodexInput {
  output: string;
  exitCode?: number;
  stderr?: string;
  requireImage?: boolean;
  requireServiceTier?: string;
  requireReasoningEffort?: string;
  forbidReasoningEffort?: boolean;
  requireArg?: string;
  forbidArg?: string;
  stdinMustContain?: string;
  stdinMustNotContain?: string;
}

// The stub walks argv the way the shell script it replaced did: `--image`,
// `--config key=value`, and `--output-last-message <path>` are consumed, the
// prompt arrives on stdin, and each check exits with its own code so a
// failing test names the assertion that tripped.
function makeFakeCodexBinary(dir: string, input: FakeCodexInput) {
  const check = JSON.stringify({
    requireImage: input.requireImage ?? false,
    requireServiceTier: input.requireServiceTier ?? null,
    requireReasoningEffort: input.requireReasoningEffort ?? null,
    forbidReasoningEffort: input.forbidReasoningEffort ?? false,
    requireArg: input.requireArg ?? null,
    forbidArg: input.forbidArg ?? null,
    stdinMustContain: input.stdinMustContain ?? null,
    stdinMustNotContain: input.stdinMustNotContain ?? null,
    stderr: input.stderr ?? null,
    output: input.output,
    exitCode: input.exitCode ?? 0,
  });
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    return writeFakeCli({
      directory: path.join(dir, "bin"),
      name: "codex",
      source: [
        'import * as NodeFS from "node:fs";',
        `const check = ${check};`,
        "const args = process.argv.slice(2);",
        'const originalArgs = ` ${args.join(" ")} `;',
        "let outputPath = null;",
        "let seenImage = false;",
        'let seenServiceTier = "";',
        'let seenReasoningEffort = "";',
        "for (let index = 0; index < args.length; index += 1) {",
        '  if (args[index] === "--image") {',
        "    index += 1;",
        "    if (args[index]) seenImage = true;",
        '  } else if (args[index] === "--config") {',
        "    index += 1;",
        '    const value = args[index] ?? "";',
        '    if (value.startsWith("service_tier=")) seenServiceTier = value;',
        '    if (value.startsWith("model_reasoning_effort=")) seenReasoningEffort = value;',
        '  } else if (args[index] === "--output-last-message") {',
        "    index += 1;",
        "    outputPath = args[index] ?? null;",
        "  }",
        "}",
        "const chunks = [];",
        "for await (const chunk of process.stdin) chunks.push(chunk);",
        'const stdinContent = Buffer.concat(chunks).toString("utf8");',
        "function fail(message, code) {",
        '  process.stderr.write(message + "\\n");',
        "  process.exit(code);",
        "}",
        "if (check.requireArg !== null && !originalArgs.includes(` ${check.requireArg} `)) {",
        '  fail("missing arg: " + check.requireArg, 8);',
        "}",
        "if (check.forbidArg !== null && originalArgs.includes(` ${check.forbidArg} `)) {",
        '  fail("forbidden arg: " + check.forbidArg, 9);',
        "}",
        'if (check.requireImage && !seenImage) fail("missing --image input", 2);',
        "if (",
        "  check.requireServiceTier !== null &&",
        '  seenServiceTier !== `service_tier="${check.requireServiceTier}"`',
        ") {",
        '  fail("unexpected service tier config: " + seenServiceTier, 5);',
        "}",
        "if (",
        "  check.requireReasoningEffort !== null &&",
        '  seenReasoningEffort !== `model_reasoning_effort="${check.requireReasoningEffort}"`',
        ") {",
        '  fail("unexpected reasoning effort config: " + seenReasoningEffort, 6);',
        "}",
        "if (check.forbidReasoningEffort && seenReasoningEffort.length > 0) {",
        '  fail("reasoning effort config should be omitted: " + seenReasoningEffort, 7);',
        "}",
        "if (check.stdinMustContain !== null && !stdinContent.includes(check.stdinMustContain)) {",
        '  fail("stdin missing expected content", 3);',
        "}",
        "if (check.stdinMustNotContain !== null && stdinContent.includes(check.stdinMustNotContain)) {",
        '  fail("stdin contained forbidden content", 4);',
        "}",
        'if (check.stderr !== null) process.stderr.write(check.stderr + "\\n");',
        'if (outputPath !== null) NodeFS.writeFileSync(outputPath, check.output + "\\n");',
        "process.exitCode = check.exitCode;",
        "",
      ].join("\n"),
    });
  });
}

function withFakeCodexEnv<A, E, R>(
  input: FakeCodexInput & {
    launchArgs?: string;
    environment?: NodeJS.ProcessEnv;
  },
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-text-" });
    const codexPath = yield* makeFakeCodexBinary(tempDir, input);
    const config = decodeCodexSettings({ binaryPath: codexPath, launchArgs: input.launchArgs });
    const hostEnvironment = yield* HostProcessEnvironment;
    const textGeneration = yield* makeCodexTextGeneration(
      config,
      input.environment === undefined ? undefined : { ...hostEnvironment, ...input.environment },
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

const CAMERA_TEST_MODEL_SELECTION = createModelSelection(
  ProviderInstanceId.make("codex"),
  "gpt-6-luna",
  [{ id: "reasoningEffort", value: "low" }],
);

interface FakeAppServerInput {
  /** The model's last message, as the session would hand it back. */
  answer: string;
  /** Tool servers the account's own folder would bring. */
  toolServers?: ReadonlyArray<string>;
  /** What a turn does: answer, start something that is not an answer, or fail for usage. */
  turn?: "answer" | "tool" | "usage-limit";
}

const FakeAppServerLogLine = Schema.Struct({
  pid: Schema.Number,
  kind: Schema.Literals(["launch", "request"]),
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  hasApiKey: Schema.optionalKey(Schema.Boolean),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Unknown),
});
type FakeAppServerLogLine = typeof FakeAppServerLogLine.Type;
const decodeFakeAppServerLogLine = Schema.decodeUnknownSync(
  Schema.fromJsonString(FakeAppServerLogLine),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// A stand-in for `codex app-server`: it speaks just enough of the protocol for one
// kept session, and writes each launch and each request to a log the test reads.
function makeFakeCodexAppServer(dir: string, input: FakeAppServerInput) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const logPath = path.join(dir, "app-server.log");
    const plan = encodeJson({
      logPath,
      answer: input.answer,
      toolServers: input.toolServers ?? [],
      turn: input.turn ?? "answer",
    });
    const codexPath = writeFakeCli({
      directory: path.join(dir, "bin"),
      name: "codex",
      source: [
        'import * as NodeFS from "node:fs";',
        'import * as NodeReadline from "node:readline";',
        `const plan = ${plan};`,
        "const record = (line) =>",
        '  NodeFS.appendFileSync(plan.logPath, JSON.stringify({ pid: process.pid, ...line }) + "\\n");',
        'const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");',
        'const notify = (method, params) => write({ jsonrpc: "2.0", method, params });',
        "record({",
        '  kind: "launch",',
        "  args: process.argv.slice(2),",
        '  hasApiKey: "OPENAI_API_KEY" in process.env || "CODEX_API_KEY" in process.env,',
        "});",
        "let threads = 0;",
        "let turns = 0;",
        'NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {',
        "  const { id, method, params } = JSON.parse(line);",
        "  if (id === undefined || method === undefined) return;",
        '  record({ kind: "request", method, params });',
        '  if (method === "initialize") {',
        "    write({",
        "      id,",
        "      result: {",
        '        userAgent: "fake-app-server/0.0.0",',
        '        codexHome: "/tmp",',
        '        platformFamily: "unix",',
        '        platformOs: "linux",',
        "      },",
        "    });",
        '  } else if (method === "mcpServerStatus/list") {',
        "    const data = plan.toolServers.map((name) => ({",
        "      name,",
        "      tools: {},",
        '      authStatus: "unsupported",',
        "      resources: [],",
        "      resourceTemplates: [],",
        "    }));",
        "    write({ id, result: { data } });",
        '  } else if (method === "thread/start") {',
        "    threads += 1;",
        "    write({ id, result: { thread: { id: `thread-${process.pid}-${threads}` } } });",
        '  } else if (method === "turn/start") {',
        "    turns += 1;",
        "    const threadId = params.threadId;",
        "    const turnId = `turn-${turns}`;",
        '    write({ id, result: { turn: { id: turnId, items: [], status: "inProgress" } } });',
        '    if (plan.turn === "tool") {',
        '      notify("item/started", {',
        '        item: { type: "plan", id: "item-1", text: "run something" },',
        "        startedAtMs: 1,",
        "        threadId,",
        "        turnId,",
        "      });",
        '    } else if (plan.turn === "usage-limit") {',
        '      notify("turn/completed", {',
        "        threadId,",
        "        turn: {",
        "          id: turnId,",
        "          items: [],",
        '          status: "failed",',
        '          error: { message: "The usage limit is reached.", codexErrorInfo: "usageLimitExceeded" },',
        "        },",
        "      });",
        "    } else {",
        '      notify("item/completed", {',
        "        completedAtMs: 1,",
        '        item: { type: "agentMessage", id: "item-1", text: plan.answer },',
        "        threadId,",
        "        turnId,",
        "      });",
        '      notify("turn/completed", {',
        "        threadId,",
        '        turn: { id: turnId, items: [], status: "completed" },',
        "      });",
        "    }",
        "  } else {",
        '    write({ id, error: { code: -32601, message: "not supported" } });',
        "  }",
        "});",
      ].join("\n"),
    });
    return { codexPath, logPath };
  });
}

function withFakeCodexAppServer<A, E, R>(
  input: FakeAppServerInput & {
    launchArgs?: string;
    environment?: NodeJS.ProcessEnv;
  },
  effectFn: (
    textGeneration: TextGeneration.TextGeneration["Service"],
    readLog: Effect.Effect<ReadonlyArray<FakeAppServerLogLine>>,
  ) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-camera-" });
    const { codexPath, logPath } = yield* makeFakeCodexAppServer(tempDir, input);
    const config = decodeCodexSettings({ binaryPath: codexPath, launchArgs: input.launchArgs });
    const hostEnvironment = yield* HostProcessEnvironment;
    const textGeneration = yield* makeCodexTextGeneration(
      config,
      input.environment === undefined ? undefined : { ...hostEnvironment, ...input.environment },
    );
    const readLog = fs.readFileString(logPath).pipe(
      Effect.map((text) =>
        text
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => decodeFakeAppServerLogLine(line)),
      ),
      Effect.orDie,
    );
    return yield* effectFn(textGeneration, readLog);
  }).pipe(Effect.scoped);
}

it.layer(CodexTextGenerationTestLayer)("CodexTextGeneration", (it) => {
  it.effect(
    "runs coordinator decisions without user config and normalizes structured answers",
    () =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({
            answers: [
              {
                question: "action",
                choice: "wait",
                confidence: 1,
                probabilities: [{ choice: "wait", probability: 1 }],
              },
            ],
          }),
          requireArg: "--ignore-user-config",
          forbidArg: "--dangerously-bypass-approvals-and-sandbox",
          launchArgs: "--dangerously-bypass-approvals-and-sandbox",
          stdinMustContain: "coordinator decision",
        },
        (generation) =>
          Effect.gen(function* () {
            const result = yield* generation.generateCoordinatorDecision!({
              prompt: "coordinator decision",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            });
            expect(result).toEqual({
              answers: {
                action: {
                  type: "choice",
                  choice: "wait",
                  confidence: 1,
                  probabilities: { wait: 1 },
                },
              },
            });
          }),
      ),
  );

  it.effect(
    "answers pictures in one kept session with no tools, user launch args or billed key",
    () =>
      withFakeCodexAppServer(
        {
          answer: JSON.stringify({ answer: "  B. 3 hours 25 minutes \n" }),
          launchArgs: "--dangerously-bypass-approvals-and-sandbox",
          environment: { OPENAI_API_KEY: "made-up-key" },
        },
        (generation, readLog) =>
          Effect.gen(function* () {
            for (const _ of [1, 2]) {
              const result = yield* generation.generateCameraAnswer!({
                imagePath: "/made-up/picture.jpg",
                modelSelection: CAMERA_TEST_MODEL_SELECTION,
              });
              expect(result).toEqual({ answer: "B. 3 hours 25 minutes" });
            }
            const log = yield* readLog;
            const launches = log.filter((line) => line.kind === "launch");
            expect(launches.length).toBe(1);
            const args = ` ${launches[0]!.args!.join(" ")} `;
            expect(launches[0]!.args![0]).toBe("app-server");
            expect(args).toContain(" --disable shell_tool ");
            expect(args).toContain(" --disable unified_exec ");
            expect(args).toContain(' web_search="disabled" ');
            expect(args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
            expect(launches[0]!.hasApiKey).toBe(false);

            const threads = log.filter((line) => line.method === "thread/start");
            expect(threads.length).toBe(3);
            for (const thread of threads) {
              expect(thread.params).toMatchObject({
                approvalPolicy: "never",
                sandbox: "read-only",
                ephemeral: true,
                model: "gpt-6-luna",
              });
            }
            const turns = log.filter((line) => line.method === "turn/start");
            expect(turns.length).toBe(2);
            expect(turns[0]!.params).toMatchObject({
              model: "gpt-6-luna",
              effort: "low",
              outputSchema: { type: "object", required: ["answer"] },
              input: [{ type: "text" }, { type: "localImage", path: "/made-up/picture.jpg" }],
            });
            expect(encodeJson(turns[0]!.params)).toContain(
              "question shown in the attached picture",
            );
          }),
      ),
  );

  it.effect("switches off the account's own tool servers by name before any picture", () =>
    withFakeCodexAppServer(
      { answer: JSON.stringify({ answer: "42" }), toolServers: ["node_repl", "docs server"] },
      (generation, readLog) =>
        Effect.gen(function* () {
          const result = yield* generation.generateCameraAnswer!({
            imagePath: "/made-up/picture.jpg",
            modelSelection: CAMERA_TEST_MODEL_SELECTION,
          });
          expect(result).toEqual({ answer: "42" });
          const log = yield* readLog;
          const launches = log.filter((line) => line.kind === "launch");
          expect(launches.length).toBe(2);
          expect(launches[0]!.args!.join(" ")).not.toContain("mcp_servers.");
          expect(launches[1]!.args).toContain("mcp_servers.node_repl.enabled=false");
          expect(launches[1]!.args).toContain('mcp_servers."docs server".enabled=false');
          expect(launches[1]!.args!.join(" ")).toContain("--disable shell_tool");
          const used = log.filter(
            (line) => line.method === "thread/start" || line.method === "turn/start",
          );
          expect(used.length).toBe(3);
          for (const line of used) expect(line.pid).toBe(launches[1]!.pid);
          for (const thread of used.filter((line) => line.method === "thread/start")) {
            expect(thread.params).toMatchObject({
              config: { web_search: "disabled", "mcp_servers.node_repl.enabled": false },
            });
          }
        }),
    ),
  );

  it.effect(
    "fails the answer and ends the session when a turn starts anything but its answer",
    () =>
      withFakeCodexAppServer({ answer: "unused", turn: "tool" }, (generation, readLog) =>
        Effect.gen(function* () {
          const ask = generation.generateCameraAnswer!({
            imagePath: "/made-up/picture.jpg",
            modelSelection: CAMERA_TEST_MODEL_SELECTION,
          }).pipe(Effect.flip);
          expect((yield* ask).detail).toContain("something other than an answer");
          expect((yield* ask).detail).toContain("something other than an answer");
          const launches = (yield* readLog).filter((line) => line.kind === "launch");
          expect(launches.length).toBe(2);
          expect(launches[0]!.pid).not.toBe(launches[1]!.pid);
        }),
      ),
  );

  it.effect("says the account refused when a camera answer fails for usage", () =>
    withFakeCodexAppServer({ answer: "unused", turn: "usage-limit" }, (generation) =>
      Effect.gen(function* () {
        const error = yield* generation.generateCameraAnswer!({
          imagePath: "/made-up/picture.jpg",
          modelSelection: CAMERA_TEST_MODEL_SELECTION,
        }).pipe(Effect.flip);
        expect(TextGeneration.accountRefusal(error)?.reason).toBe("usage-limit");
      }),
    ),
  );

  it.effect("gets the camera session ready before the first picture", () =>
    withFakeCodexAppServer({ answer: JSON.stringify({ answer: "42" }) }, (generation, readLog) =>
      Effect.gen(function* () {
        yield* generation.prepareCameraAnswer!({ modelSelection: CAMERA_TEST_MODEL_SELECTION });
        const before = yield* readLog;
        expect(before.filter((line) => line.kind === "launch").length).toBe(1);
        expect(before.filter((line) => line.method === "thread/start").length).toBe(1);
        expect(before.filter((line) => line.method === "turn/start").length).toBe(0);

        yield* generation.prepareCameraAnswer!({ modelSelection: CAMERA_TEST_MODEL_SELECTION });
        const result = yield* generation.generateCameraAnswer!({
          imagePath: "/made-up/picture.jpg",
          modelSelection: CAMERA_TEST_MODEL_SELECTION,
        });
        expect(result).toEqual({ answer: "42" });
        const after = yield* readLog;
        expect(after.filter((line) => line.kind === "launch").length).toBe(1);
        expect(after.filter((line) => line.method === "thread/start").length).toBe(2);
      }),
    ),
  );

  it.effect("generates and sanitizes commit messages without branch by default", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject:
            "  Add important change to the system with too much detail and a trailing period.\nsecondary line",
          body: "\n- added migration\n- updated tests\n",
        }),
        stdinMustNotContain: "branch must be a short semantic git branch fragment",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/codex-effect",
            stagedSummary: "M README.md",
            stagedPatch: "diff --git a/README.md b/README.md",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });

          expect(generated.subject.length).toBeLessThanOrEqual(72);
          expect(generated.subject.endsWith(".")).toBe(false);
          expect(generated.body).toBe("- added migration\n- updated tests");
          expect(generated.branch).toBeUndefined();
        }),
    ),
  );

  it.effect(
    "forwards codex service tier and non-default reasoning effort into codex exec config",
    () =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({
            subject: "Add important change",
            body: "",
          }),
          requireServiceTier: "priority",
          requireReasoningEffort: "xhigh",
          stdinMustNotContain: "branch must be a short semantic git branch fragment",
        },
        (textGeneration) =>
          textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/codex-effect",
            stagedSummary: "M README.md",
            stagedPatch: "diff --git a/README.md b/README.md",
            modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
              { id: "reasoningEffort", value: "xhigh" },
              { id: "serviceTier", value: "priority" },
            ]),
          }),
      ),
  );

  it.effect("passes exec-safe launch args into codex exec", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Add important change",
          body: "",
        }),
        launchArgs: "--strict-config --listen off",
        requireArg: "--strict-config",
        forbidArg: "--listen",
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: DEFAULT_TEST_MODEL_SELECTION,
        }),
    ),
  );

  it.effect("uses T3CODE_CODEX_LAUNCH_ARGS for codex exec over settings", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Add important change",
          body: "",
        }),
        launchArgs: "--enable settings-feature",
        environment: { T3CODE_CODEX_LAUNCH_ARGS: " --strict-config --listen off " },
        requireArg: "--strict-config",
        forbidArg: "settings-feature",
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: DEFAULT_TEST_MODEL_SELECTION,
        }),
    ),
  );

  it.effect("defaults git text generation codex effort to low", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Add important change",
          body: "",
        }),
        requireReasoningEffort: "low",
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: DEFAULT_TEST_MODEL_SELECTION,
        }),
    ),
  );

  it.effect("generates commit message with branch when includeBranch is true", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Add important change",
          body: "",
          branch: "fix/important-system-change",
        }),
        stdinMustContain: "branch must be a short semantic git branch fragment",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/codex-effect",
            stagedSummary: "M README.md",
            stagedPatch: "diff --git a/README.md b/README.md",
            includeBranch: true,
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });

          expect(generated.subject).toBe("Add important change");
          expect(generated.branch).toBe("feature/fix/important-system-change");
        }),
    ),
  );

  it.effect("generates PR content and trims markdown body", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          title: "  Improve orchestration flow\nwith ignored suffix",
          body: "\n## Summary\n- improve flow\n\n## Testing\n- bun test\n\n",
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generatePrContent({
            cwd: process.cwd(),
            baseBranch: "main",
            headBranch: "feature/codex-effect",
            commitSummary: "feat: improve orchestration flow",
            diffSummary: "2 files changed",
            diffPatch: "diff --git a/a.ts b/a.ts",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });

          expect(generated.title).toBe("Improve orchestration flow");
          expect(generated.body.startsWith("## Summary")).toBe(true);
          expect(generated.body.endsWith("\n\n")).toBe(false);
        }),
    ),
  );

  it.effect("generates branch names and normalizes branch fragments", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "  Feat/Session  ",
        }),
        stdinMustNotContain: "Image attachments supplied to the model",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateBranchName({
            cwd: process.cwd(),
            message: "Please update session handling.",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });

          expect(generated.branch).toBe("feat/session");
        }),
    ),
  );

  it.effect("generates thread titles and trims them for sidebar use", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          title:
            '  "Investigate websocket reconnect regressions after worktree restore"  \nignored line',
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Please investigate websocket reconnect regressions after a worktree restore.",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });

          expect(generated.title).toBe("Investigate websocket reconnect regressions aft...");
        }),
    ),
  );

  it.effect("falls back when thread title normalization becomes whitespace-only", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          title: '  """   """  ',
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Name this thread.",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });

          expect(generated.title).toBe("New thread");
        }),
    ),
  );

  it.effect("trims whitespace exposed after quote removal in thread titles", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          title: `  "' hello world '"  `,
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Name this thread.",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });

          expect(generated.title).toBe("hello world");
        }),
    ),
  );

  it.effect("omits attachment metadata section when no attachments are provided", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "fix/session-timeout",
        }),
        stdinMustNotContain: "Attachment metadata:",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateBranchName({
            cwd: process.cwd(),
            message: "Fix timeout behavior.",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });

          expect(generated.branch).toBe("fix/session-timeout");
        }),
    ),
  );

  it.effect("passes image attachments through as codex image inputs", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "fix/ui-regression",
        }),
        requireImage: true,
        stdinMustContain: "Attachment metadata:",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { attachmentsDir } = yield* ServerConfig.ServerConfig;
          const attachmentId = "thread-branch-image-attachment";
          const attachmentPath = path.join(attachmentsDir, `${attachmentId}.png`);
          yield* fs.makeDirectory(attachmentsDir, { recursive: true });
          yield* fs.writeFile(attachmentPath, Buffer.from("hello"));

          const generated = yield* textGeneration.generateBranchName({
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            cwd: process.cwd(),
            message: "Fix layout bug from screenshot.",
            attachments: [
              {
                type: "image",
                id: attachmentId,
                name: "bug.png",
                mimeType: "image/png",
                sizeBytes: 5,
              },
            ],
          });

          expect(generated.branch).toBe("fix/ui-regression");
        }),
    ),
  );

  it.effect("resolves persisted attachment ids to files for codex image inputs", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "fix/ui-regression",
        }),
        requireImage: true,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { attachmentsDir } = yield* ServerConfig.ServerConfig;
          const attachmentId = "thread-1-attachment";
          const imagePath = path.join(attachmentsDir, `${attachmentId}.png`);
          yield* fs.makeDirectory(attachmentsDir, { recursive: true });
          yield* fs.writeFile(imagePath, Buffer.from("hello"));

          const generated = yield* textGeneration
            .generateBranchName({
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
              cwd: process.cwd(),
              message: "Fix layout bug from screenshot.",
              attachments: [
                {
                  type: "image",
                  id: attachmentId,
                  name: "bug.png",
                  mimeType: "image/png",
                  sizeBytes: 5,
                },
              ],
            })
            .pipe(
              Effect.tap(() =>
                fs.stat(imagePath).pipe(
                  Effect.map((fileInfo) => {
                    expect(fileInfo.type).toBe("File");
                  }),
                ),
              ),
              Effect.ensuring(fs.remove(imagePath).pipe(Effect.catch(() => Effect.void))),
            );

          expect(generated.branch).toBe("fix/ui-regression");
        }),
    ),
  );

  it.effect("ignores missing attachment ids for codex image inputs", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "fix/ui-regression",
        }),
        requireImage: true,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { attachmentsDir } = yield* ServerConfig.ServerConfig;
          const missingAttachmentId = "thread-missing-attachment";
          const missingPath = path.join(attachmentsDir, `${missingAttachmentId}.png`);
          yield* fs.remove(missingPath).pipe(Effect.catch(() => Effect.void));

          const result = yield* textGeneration
            .generateBranchName({
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
              cwd: process.cwd(),
              message: "Fix layout bug from screenshot.",
              attachments: [
                {
                  type: "image",
                  id: missingAttachmentId,
                  name: "outside.png",
                  mimeType: "image/png",
                  sizeBytes: 5,
                },
              ],
            })
            .pipe(Effect.result);

          expect(Result.isFailure(result)).toBe(true);
          if (Result.isFailure(result)) {
            expect(result.failure).toBeInstanceOf(TextGenerationError);
            expect(result.failure.message).toContain("missing --image input");
          }
        }),
    ),
  );

  it.effect(
    "fails with typed TextGenerationError when codex returns wrong branch payload shape",
    () =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({
            title: "This is not a branch payload",
          }),
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration
              .generateBranchName({
                cwd: process.cwd(),
                message: "Fix websocket reconnect flake",
                modelSelection: DEFAULT_TEST_MODEL_SELECTION,
              })
              .pipe(Effect.result);

            expect(Result.isFailure(result)).toBe(true);
            if (Result.isFailure(result)) {
              expect(result.failure).toBeInstanceOf(TextGenerationError);
              expect(result.failure.message).toContain("Codex returned invalid structured output");
            }
          }),
      ),
  );

  it.effect("returns typed TextGenerationError when codex exits non-zero", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ subject: "ignored", body: "" }),
        exitCode: 1,
        stderr: "codex execution failed",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration
            .generateCommitMessage({
              cwd: process.cwd(),
              branch: "feature/codex-error",
              stagedSummary: "M README.md",
              stagedPatch: "diff --git a/README.md b/README.md",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.result);

          expect(Result.isFailure(result)).toBe(true);
          if (Result.isFailure(result)) {
            expect(result.failure).toBeInstanceOf(TextGenerationError);
            expect(result.failure.message).toContain(
              "Codex CLI command failed: codex execution failed",
            );
          }
        }),
    ),
  );
});
