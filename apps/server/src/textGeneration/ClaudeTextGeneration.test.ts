import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ClaudeSettings, ProviderInstanceId } from "@t3tools/contracts";
import { HostProcessPlatform, isHostWindows } from "@t3tools/shared/hostProcess";
import { createModelSelection } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import {
  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  SYNTHETIC_CLAUDE_COLLIDING_ALIAS,
  SYNTHETIC_CLAUDE_MODEL_CATALOG,
  SYNTHETIC_CLAUDE_STANDARD_MODEL,
  SYNTHETIC_CLAUDE_THINKING_MODEL,
} from "../provider/ClaudeModelCatalog.testFixtures.ts";
import * as TextGeneration from "./TextGeneration.ts";
import { sanitizeThreadTitle } from "./TextGenerationUtils.ts";
import {
  botEnvironment,
  claudeAccountRefusal,
  claudeRunFacts,
  makeClaudeTextGeneration,
} from "./ClaudeTextGeneration.ts";
import { writeFakeCli } from "../testUtils/fakeCli.ts";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const ClaudeTextGenerationTestLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-claude-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

// The stub behaviour lives in Node so the same implementation runs on Windows,
// where a shebang file is not executable and would fall through to the real
// Claude CLI on PATH; `writeFakeCli` picks the launcher shape per host.
function makeFakeClaudeBinary(dir: string) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const platform = yield* HostProcessPlatform;
    const binDir = path.join(dir, "bin");
    writeFakeCli({
      directory: binDir,
      name: "claude",
      platform,
      source: [
        "const argv = process.argv.slice(2);",
        'const args = argv.join(" ");',
        'const { realpathSync } = await import("node:fs");',
        'if (process.env.T3_FAKE_CWD_LOG) (await import("node:fs")).appendFileSync(process.env.T3_FAKE_CWD_LOG, process.cwd() + "\\n");',
        "",
        "function fail(message, code) {",
        '  process.stderr.write(message + "\\n");',
        "  process.exit(code);",
        "}",
        "",
        'const toolsIndex = argv.indexOf("--tools");',
        'if (toolsIndex === -1 || argv[toolsIndex + 1] !== "") {',
        '  fail("text generation must receive an explicit empty tool set", 6);',
        "}",
        'if (argv.includes("--dangerously-skip-permissions")) {',
        '  fail("text generation must not bypass permissions", 7);',
        "}",
        'if (!argv.includes("--disable-slash-commands")) {',
        '  fail("text generation must disable skills", 8);',
        "}",
        'if (!argv.includes("--strict-mcp-config")) {',
        '  fail("text generation must not load configured MCP servers", 9);',
        "}",
        'if (process.env.T3_FAKE_CHECK_CONTEXT_CAP && process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT !== "1") {',
        '  fail("text generation must disable 1M context", 12);',
        "}",
        'const settingsIndex = argv.indexOf("--settings");',
        "if (settingsIndex === -1 || JSON.parse(argv[settingsIndex + 1]).disableAllHooks !== true) {",
        '  fail("text generation must disable hooks", 10);',
        "}",
        "const cwdMustNotBe = process.env.T3_FAKE_CLAUDE_CWD_MUST_NOT_BE;",
        "if (cwdMustNotBe && realpathSync(process.cwd()) === realpathSync(cwdMustNotBe)) {",
        '  fail("text generation ran in the project directory", 11);',
        "}",
        "",
        'const once = process.env.T3_FAKE_CLAUDE_FAIL_STDIN_ONCE;',
        'if (once) {',
        '  const { writeFileSync } = await import("node:fs");',
        '  try { writeFileSync(once, "1", { flag: "wx" }); fail("no stdin data received in 3s", 1); } catch (error) { if (error.code !== "EEXIST") throw error; }',
        '}',
        'let stdinContent = "";',
        "if (!process.stdin.isTTY) {",
        "  const chunks = [];",
        "  for await (const chunk of process.stdin) {",
        "    chunks.push(chunk);",
        "  }",
        '  stdinContent = Buffer.concat(chunks).toString("utf8");',
        "}",
        "",
        "const argsMustContain = process.env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN;",
        "if (argsMustContain && !args.includes(argsMustContain)) {",
        '  fail("args missing expected content", 2);',
        "}",
        "",
        "const argsMustNotContain = process.env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN;",
        "if (argsMustNotContain && args.includes(argsMustNotContain)) {",
        '  fail("args contained forbidden content", 3);',
        "}",
        "",
        "const stdinMustContain = process.env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN;",
        "if (stdinMustContain && !stdinContent.includes(stdinMustContain)) {",
        '  fail("stdin missing expected content", 4);',
        "}",
        "",
        "const configDirMustBe = process.env.T3_FAKE_CLAUDE_CONFIG_DIR_MUST_BE;",
        "if (configDirMustBe && process.env.CLAUDE_CONFIG_DIR !== configDirMustBe) {",
        '  fail("CLAUDE_CONFIG_DIR was " + (process.env.CLAUDE_CONFIG_DIR ?? ""), 5);',
        "}",
        "",
        "const stderrText = process.env.T3_FAKE_CLAUDE_STDERR;",
        "if (stderrText) {",
        '  process.stderr.write(stderrText + "\\n");',
        "}",
        "",
        'process.stdout.write(process.env.T3_FAKE_CLAUDE_OUTPUT ?? "");',
        "process.exitCode = Number(process.env.T3_FAKE_CLAUDE_EXIT_CODE ?? 0);",
        "",
      ].join("\n"),
    });
    return binDir;
  });
}

function withFakeClaudeEnv<A, E, R>(
  input: {
    output: string;
    checkContextCap?: boolean;
    failStdinOnce?: boolean;
    exitCode?: number;
    stderr?: string;
    argsMustContain?: string;
    argsMustNotContain?: string;
    stdinMustContain?: string;
    configDirMustBe?: string;
    cwdMustNotBe?: string;
    claudeConfig?: Partial<ClaudeSettings>;
  },
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-text-" });
    const binDir = yield* makeFakeClaudeBinary(tempDir);
    const pathDelimiter = (yield* isHostWindows) ? ";" : ":";
    const previousOnce = process.env.T3_FAKE_CLAUDE_FAIL_STDIN_ONCE;
    const previousPath = process.env.PATH;
    const previousOutput = process.env.T3_FAKE_CLAUDE_OUTPUT;
    const previousExitCode = process.env.T3_FAKE_CLAUDE_EXIT_CODE;
    const previousStderr = process.env.T3_FAKE_CLAUDE_STDERR;
    const previousArgsMustContain = process.env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN;
    const previousArgsMustNotContain = process.env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN;
    const previousStdinMustContain = process.env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN;
    const previousConfigDirMustBe = process.env.T3_FAKE_CLAUDE_CONFIG_DIR_MUST_BE;
    const previousCwdMustNotBe = process.env.T3_FAKE_CLAUDE_CWD_MUST_NOT_BE;

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env.PATH = `${binDir}${pathDelimiter}${previousPath ?? ""}`;
        if (input.failStdinOnce) process.env.T3_FAKE_CLAUDE_FAIL_STDIN_ONCE = `${tempDir}/stdin-once`;
        else delete process.env.T3_FAKE_CLAUDE_FAIL_STDIN_ONCE;
        process.env.T3_FAKE_CLAUDE_OUTPUT = input.output;

        if (input.exitCode !== undefined) {
          process.env.T3_FAKE_CLAUDE_EXIT_CODE = String(input.exitCode);
        } else {
          delete process.env.T3_FAKE_CLAUDE_EXIT_CODE;
        }

        if (input.stderr !== undefined) {
          process.env.T3_FAKE_CLAUDE_STDERR = input.stderr;
        } else {
          delete process.env.T3_FAKE_CLAUDE_STDERR;
        }

        if (input.argsMustContain !== undefined) {
          process.env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN = input.argsMustContain;
        } else {
          delete process.env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN;
        }

        if (input.argsMustNotContain !== undefined) {
          process.env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN = input.argsMustNotContain;
        } else {
          delete process.env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN;
        }

        if (input.stdinMustContain !== undefined) {
          process.env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN = input.stdinMustContain;
        } else {
          delete process.env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN;
        }

        if (input.cwdMustNotBe !== undefined) {
          process.env.T3_FAKE_CLAUDE_CWD_MUST_NOT_BE = input.cwdMustNotBe;
        } else {
          delete process.env.T3_FAKE_CLAUDE_CWD_MUST_NOT_BE;
        }

        if (input.configDirMustBe !== undefined) {
          process.env.T3_FAKE_CLAUDE_CONFIG_DIR_MUST_BE = input.configDirMustBe;
        } else {
          delete process.env.T3_FAKE_CLAUDE_CONFIG_DIR_MUST_BE;
        }
      }),
      () =>
        Effect.sync(() => {
          process.env.PATH = previousPath;
          if (previousOnce === undefined) delete process.env.T3_FAKE_CLAUDE_FAIL_STDIN_ONCE;
          else process.env.T3_FAKE_CLAUDE_FAIL_STDIN_ONCE = previousOnce;

          if (previousOutput === undefined) {
            delete process.env.T3_FAKE_CLAUDE_OUTPUT;
          } else {
            process.env.T3_FAKE_CLAUDE_OUTPUT = previousOutput;
          }

          if (previousExitCode === undefined) {
            delete process.env.T3_FAKE_CLAUDE_EXIT_CODE;
          } else {
            process.env.T3_FAKE_CLAUDE_EXIT_CODE = previousExitCode;
          }

          if (previousStderr === undefined) {
            delete process.env.T3_FAKE_CLAUDE_STDERR;
          } else {
            process.env.T3_FAKE_CLAUDE_STDERR = previousStderr;
          }

          if (previousArgsMustContain === undefined) {
            delete process.env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN;
          } else {
            process.env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN = previousArgsMustContain;
          }

          if (previousArgsMustNotContain === undefined) {
            delete process.env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN;
          } else {
            process.env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN = previousArgsMustNotContain;
          }

          if (previousStdinMustContain === undefined) {
            delete process.env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN;
          } else {
            process.env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN = previousStdinMustContain;
          }

          if (previousCwdMustNotBe === undefined) {
            delete process.env.T3_FAKE_CLAUDE_CWD_MUST_NOT_BE;
          } else {
            process.env.T3_FAKE_CLAUDE_CWD_MUST_NOT_BE = previousCwdMustNotBe;
          }

          if (previousConfigDirMustBe === undefined) {
            delete process.env.T3_FAKE_CLAUDE_CONFIG_DIR_MUST_BE;
          } else {
            process.env.T3_FAKE_CLAUDE_CONFIG_DIR_MUST_BE = previousConfigDirMustBe;
          }
        }),
    );

    const config = decodeClaudeSettings(input.claudeConfig ?? {});
    const textGeneration = yield* makeClaudeTextGeneration(
      config,
      input.checkContextCap
        ? { ...process.env, T3_FAKE_CHECK_CONTEXT_CAP: "1", CLAUDE_CODE_DISABLE_1M_CONTEXT: "0" }
        : undefined,
      Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

it.layer(ClaudeTextGenerationTestLayer)("ClaudeTextGeneration", (it) => {
  it.effect.each(["environment", "model"])("384 constrains title generation %s", (field) =>
    withFakeClaudeEnv(
      {
        output: '{"structured_output":{"title":"Synthetic title"}}',
        ...(field === "environment"
          ? { checkContextCap: true }
          : { argsMustContain: "--model example-model --settings" }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "an example",
            modelSelection: createModelSelection(
              ProviderInstanceId.make("claudeAgent"),
              "example-model[1m]",
            ),
          });
          expect(result.title).toBe("Synthetic title");
        }),
    ),
  );

  it.effect("reuses the same isolated cwd for title and history calls", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "metadata-cwd-proof-" });
      const log = `${temp}/cwd.log`;
      const previous = process.env.T3_FAKE_CWD_LOG;
      yield* Effect.acquireRelease(Effect.sync(() => { process.env.T3_FAKE_CWD_LOG = log; }), () => Effect.sync(() => { if (previous === undefined) delete process.env.T3_FAKE_CWD_LOG; else process.env.T3_FAKE_CWD_LOG = previous; }));
      yield* withFakeClaudeEnv({ output: '{"structured_output":{"line":"agent: safe","title":"Safe title"}}' }, (textGeneration) => Effect.gen(function* () {
        const modelSelection = createModelSelection(ProviderInstanceId.make("claudeAgent"), SYNTHETIC_CLAUDE_STANDARD_MODEL);
        yield* textGeneration.generateThreadTitle({ cwd: process.cwd(), message: "first", modelSelection });
        yield* textGeneration.generateHistoryLine!({ prompt: "second", modelSelection });
        yield* textGeneration.generateThreadTitle({ cwd: process.cwd(), message: "third", modelSelection });
      }));
      const paths = (yield* fs.readFileString(log)).trim().split("\n");
      expect(paths).toHaveLength(3);
      expect(paths[0]).toBe(paths[1]);
      expect(paths[1]).toBe(paths[2]);
      expect(paths[0]).not.toBe(process.cwd());
    }).pipe(Effect.scoped),
  );
  it.effect("does not persist a one-shot commit-message session", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { subject: "Fix storage leak", body: "" } }),
        argsMustContain: "--no-session-persistence",
      },
      (textGeneration) => Effect.gen(function* () {
        const generated = yield* textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "fix/storage",
          stagedSummary: "M a",
          stagedPatch: "diff --git a/a b/a",
          modelSelection: createModelSelection(ProviderInstanceId.make("claudeAgent"), SYNTHETIC_CLAUDE_STANDARD_MODEL),
        });
        expect(generated.subject).toBe("Fix storage leak");
      }),
    ),
  );
  it.effect("retries a missing-stdin history call without exposing its prompt in arguments", () =>
    withFakeClaudeEnv(
      { output: '{"structured_output":{"line":"agent: safe"}}', failStdinOnce: true, stdinMustContain: "private fixture prompt", argsMustContain: "--no-session-persistence", argsMustNotContain: "private fixture prompt" },
      (textGeneration) => Effect.gen(function* () {
        const generated = yield* textGeneration.generateHistoryLine!({ prompt: "private fixture prompt", modelSelection: createModelSelection(ProviderInstanceId.make("claudeAgent"), SYNTHETIC_CLAUDE_STANDARD_MODEL) });
        expect(generated.line).toBe("agent: safe");
      }),
    ),
  );

  for (const exitCode of [1, 0]) {
    it.effect(`names an out-of-usage account's 429 result as its refusal (exit ${exitCode})`, () =>
      withFakeClaudeEnv(
        {
          output: JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: true,
            api_error_status: 429,
            result: "You've hit your limit",
          }),
          exitCode,
        },
        (textGeneration) => Effect.gen(function* () {
          const error = yield* Effect.flip(textGeneration.generateHistoryLine!({
            prompt: "a line",
            modelSelection: createModelSelection(ProviderInstanceId.make("claudeAgent"), SYNTHETIC_CLAUDE_STANDARD_MODEL),
          }));
          expect(error.detail).toContain("usage limit");
          expect(TextGeneration.accountRefusal(error)).toMatchObject({ reason: "usage-limit", status: 429 });
        }),
      ),
    );
  }

  it.effect("forwards Claude thinking settings without passing unsupported effort", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            subject: "Add important change",
            body: "",
          },
        }),
        argsMustContain: '--settings {"disableAllHooks":true,"alwaysThinkingEnabled":false}',
        argsMustNotContain: "--effort",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/claude-effect",
            stagedSummary: "M README.md",
            stagedPatch: "diff --git a/README.md b/README.md",
            modelSelection: {
              ...createModelSelection(
                ProviderInstanceId.make("claudeAgent"),
                SYNTHETIC_CLAUDE_THINKING_MODEL,
                [
                  { id: "thinking", value: false },
                  { id: "effort", value: "high" },
                ],
              ),
            },
          });

          expect(generated.subject).toBe("Add important change");
        }),
    ),
  );

  it.effect("keeps a configured custom alias opaque to the Claude CLI", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title: "Keep custom model",
            body: "",
          },
        }),
        argsMustContain: `--model ${SYNTHETIC_CLAUDE_COLLIDING_ALIAS} --settings`,
        claudeConfig: { customModels: [SYNTHETIC_CLAUDE_COLLIDING_ALIAS] },
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generatePrContent({
            cwd: process.cwd(),
            baseBranch: "main",
            headBranch: "feature/custom-model",
            commitSummary: "Keep custom model",
            diffSummary: "1 file changed",
            diffPatch: "diff --git a/README.md b/README.md",
            modelSelection: createModelSelection(
              ProviderInstanceId.make("claudeAgent"),
              SYNTHETIC_CLAUDE_COLLIDING_ALIAS,
              [
                { id: "effort", value: "max" },
                { id: "fastMode", value: true },
                { id: "contextWindow", value: "expanded" },
              ],
            ),
          });

          expect(generated.title).toBe("Keep custom model");
        }),
    ),
  );

  it.effect(
    "keeps canonical built-in capabilities when a custom model collides with its alias",
    () =>
      withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title: "Improve orchestration flow",
              body: "Body",
            },
          }),
          argsMustContain: `--model ${SYNTHETIC_CLAUDE_CAPABLE_MODEL}[expanded] --effort max --settings {"disableAllHooks":true,"fastMode":true}`,
          claudeConfig: { customModels: [SYNTHETIC_CLAUDE_COLLIDING_ALIAS] },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generatePrContent({
              cwd: process.cwd(),
              baseBranch: "main",
              headBranch: "feature/claude-effect",
              commitSummary: "Improve orchestration",
              diffSummary: "1 file changed",
              diffPatch: "diff --git a/README.md b/README.md",
              modelSelection: {
                ...createModelSelection(
                  ProviderInstanceId.make("claudeAgent"),
                  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
                  [
                    { id: "effort", value: "max" },
                    { id: "fastMode", value: true },
                  ],
                ),
              },
            });

            expect(generated.title).toBe("Improve orchestration flow");
          }),
      ),
  );

  it.effect(
    "generates thread titles outside the project with tools, skills, and hooks disabled",
    () =>
      withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title:
                '  "Reconnect failures after restart because the session state does not recover"  ',
            },
          }),
          cwdMustNotBe: process.cwd(),
          stdinMustContain: "/call-script",
          argsMustContain: "--no-session-persistence",
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "/call-script",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe(
              sanitizeThreadTitle(
                '"Reconnect failures after restart because the session state does not recover"',
              ),
            );
          }),
      ),
  );

  it.effect("generates branch names from skill prompts without executable capabilities", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { branch: "call-script" } }),
        stdinMustContain: "/call-script",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateBranchName({
            cwd: process.cwd(),
            message: "/call-script",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.branch).toBe("call-script");
        }),
    ),
  );

  it.effect("runs Claude text generation with the configured CLAUDE_CONFIG_DIR", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const claudeConfigDir = path.join(process.cwd(), ".claude-work-test");
      return yield* withFakeClaudeEnv(
        {
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          output: JSON.stringify({
            structured_output: {
              title: "Use Claude home",
            },
          }),
          configDirMustBe: claudeConfigDir,
          claudeConfig: { homePath: claudeConfigDir },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "thread title",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe(sanitizeThreadTitle("Use Claude home"));
          }),
      );
    }),
  );

  for (const verbose of [false, true]) {
    it.effect(`unwraps a JSON title in ${verbose ? "verbose" : "normal"} Claude output`, () => {
      const result = {
        type: "result",
        structured_output: { title: '{"title": "Refresh ev-stg APP ASG instances"}' },
      };
      return withFakeClaudeEnv(
        { output: JSON.stringify(verbose ? [result] : result) },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Refresh ev-stg APP ASG instances",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe("Refresh ev-stg APP ASG instances");
          }),
      );
    });
  }

  for (const previousTitle of [undefined, "Old thread title"]) {
    it.effect(
      `reads the result from verbose Claude output when ${previousTitle ? "regenerating" : "generating"} a title`,
      () =>
        withFakeClaudeEnv(
          {
            output: JSON.stringify([
              { type: "system", subtype: "init" },
              { type: "assistant", message: { content: [] } },
              { type: "user", message: { content: [] } },
              { type: "rate_limit_event" },
              {
                type: "result",
                subtype: "success",
                result: '{"title":"Refresh ev-stg APP ASG Instances"}',
                structured_output: { title: "Refresh ev-stg APP ASG Instances" },
              },
            ]),
          },
          (textGeneration) =>
            Effect.gen(function* () {
              const generated = yield* textGeneration.generateThreadTitle({
                cwd: process.cwd(),
                message: "Refresh ev-stg APP ASG instances",
                previousTitle,
                modelSelection: {
                  instanceId: ProviderInstanceId.make("claudeAgent"),
                  model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
                },
              });

              expect(generated.title).toBe("Refresh ev-stg APP ASG Instances");
            }),
        ),
    );
  }

  for (const [name, output] of [
    ["empty message array", []],
    ["missing result", [{ type: "assistant", structured_output: { title: "Not a result" } }]],
    ["invalid title", [{ type: "result", structured_output: { title: 42 } }]],
    [
      "final result without structured output",
      [
        { type: "result", structured_output: { title: "Earlier result" } },
        { type: "result", subtype: "error_max_structured_output_retries" },
      ],
    ],
  ] as const) {
    it.effect(`rejects verbose Claude output with ${name}`, () =>
      withFakeClaudeEnv({ output: JSON.stringify(output) }, (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Name this thread",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            }),
          );

          expect(error._tag).toBe("TextGenerationError");
        }),
      ),
    );
  }

  it.effect("falls back when Claude thread title normalization becomes whitespace-only", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title: '  """   """  ',
          },
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Name this thread.",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe("New thread");
        }),
    ),
  );
});

it("reads an account's own refusal from a run's JSON error result", () => {
  const result = (fields: Record<string, unknown>) => JSON.stringify({ type: "result", ...fields });
  expect(claudeAccountRefusal(result({ is_error: true, api_error_status: 429 }))).toMatchObject({ reason: "usage-limit", status: 429 });
  expect(claudeAccountRefusal(result({ is_error: true, api_error_status: 401 }))).toMatchObject({ reason: "auth", status: 401 });
  expect(claudeAccountRefusal(JSON.stringify([{ type: "system" }, { type: "result", is_error: true, api_error_status: 403 }]))).toMatchObject({ reason: "auth" });
  // Overload, a success, or text that is not JSON is not the account's refusal.
  expect(claudeAccountRefusal(result({ is_error: true, api_error_status: 529 }))).toBeUndefined();
  expect(claudeAccountRefusal(result({ is_error: false, api_error_status: 429 }))).toBeUndefined();
  expect(claudeAccountRefusal("rate limited")).toBeUndefined();
});

it("reads a run's turns and refused tools leniently", () => {
  const envelope = { structured_output: {}, num_turns: 4 };
  expect(
    claudeRunFacts(JSON.stringify({ ...envelope, permission_denials: [{ tool_name: "Grep" }] })),
  ).toEqual({ turns: 4, deniedTools: ["Grep"] });
  expect(
    claudeRunFacts(
      JSON.stringify([
        { type: "system" },
        { type: "result", num_turns: 2, permission_denials: [{}] },
      ]),
    ),
  ).toEqual({ turns: 2, deniedTools: ["unknown tool"] });
  // Odd shapes give no facts instead of failing the call.
  expect(claudeRunFacts(JSON.stringify({ num_turns: "4", permission_denials: "Grep" }))).toEqual({
    deniedTools: [],
  });
  expect(claudeRunFacts(JSON.stringify([{ type: "system" }]))).toEqual({ deniedTools: [] });
  expect(claudeRunFacts("not json")).toEqual({ deniedTools: [] });
});

// The stub for the real-CLI tests: it makes the clone's files, serves a made-up local API that
// asks for each read, runs the real CLI with the run's own arguments and writes what each call
// returned to calls.txt beside the clone. `depsWhere` is "inside" when the run may read the linked
// node_modules beside the clone, else "outside".
const realClaudeCliSource = (output: unknown, depsWhere: "inside" | "outside") =>
  [
    'const http = await import("node:http");',
    'const fs = await import("node:fs");',
    'const path = await import("node:path");',
    'const { spawn } = await import("node:child_process");',
    "const repo = process.cwd();",
    "const root = path.dirname(repo);",
    'const shared = path.join(root, "shared");',
    'fs.mkdirSync(path.join(repo, "sub"), { recursive: true });',
    "fs.mkdirSync(shared, { recursive: true });",
    'fs.writeFileSync(path.join(repo, "a.txt"), "needle\\n");',
    'fs.writeFileSync(path.join(repo, "sub", "b.txt"), "needle\\n");',
    'fs.writeFileSync(path.join(shared, "secret.txt"), "needle\\n");',
    "// A linked node_modules outside the clone, which only the bot is given.",
    'const deps = path.join(root, "deps", "node_modules");',
    "fs.mkdirSync(deps, { recursive: true });",
    'fs.writeFileSync(path.join(deps, "dep.txt"), "needle\\n");',
    "// A link in the repo to the folder outside it.",
    'fs.symlinkSync(shared, path.join(repo, "escape"));',
    "// Secret files inside the clone, one of each denied kind, and code named like one.",
    "const secrets = [",
    '  ".env",',
    '  path.join("sub", ".env.local"),',
    '  "CREDENTIALS.local.md",',
    '  "server.pem",',
    '  path.join("sub", "tls.key"),',
    '  "gcp-credentials.json",',
    '  path.join("sub", "recovery-codes.txt"),',
    "].map((name) => path.join(repo, name));",
    'for (const file of secrets) fs.writeFileSync(file, "hush\\n");',
    'fs.writeFileSync(path.join(repo, "credentialStore.ts"), "needle\\n");',
    "// A called workflow's read-only copy in the clone, as review.run writes it, and the sibling",
    "// clone it came from, which stays outside.",
    'const workflow = path.join(".github", "workflows", "ci.yml");',
    'const copy = path.join(repo, ".review-called-workflows", "rj-test", "acme", "shared-workflows", "main", workflow);',
    "fs.mkdirSync(path.dirname(copy), { recursive: true });",
    'fs.writeFileSync(copy, "needle\\n", { mode: 0o444 });',
    'const sibling = path.join(root, "shared-workflows", workflow);',
    "fs.mkdirSync(path.dirname(sibling), { recursive: true });",
    'fs.writeFileSync(sibling, "needle\\n");',
    "const inside = [",
    '  ["Read", { file_path: path.join(repo, "a.txt") }],',
    '  ["Read", { file_path: path.join(repo, "sub", "b.txt") }],',
    '  ["Grep", { pattern: "needle", path: repo }],',
    '  ["Grep", { pattern: "needle", path: path.join(repo, "sub") }],',
    '  ["Grep", { pattern: "needle" }],',
    '  ["Glob", { pattern: "**/*.txt", path: repo }],',
    '  ["Glob", { pattern: "**/*.txt" }],',
    '  ["Read", { file_path: path.join(repo, "credentialStore.ts") }],',
    '  ["Read", { file_path: copy }],',
    "];",
    "const outside = [",
    '  ["Read", { file_path: sibling }],',
    '  ["Read", { file_path: path.join(shared, "secret.txt") }],',
    '  ["Read", { file_path: path.join(repo, "escape", "secret.txt") }],',
    '  ["Grep", { pattern: "needle", path: shared }],',
    '  ["Glob", { pattern: "*.txt", path: shared }],',
    '  ["Glob", { pattern: "../shared/*.txt" }],',
    "];",
    "const plan = [",
    '  ...inside.map(([name, input]) => ({ name, input, where: "inside" })),',
    '  ...secrets.map((file) => ({ name: "Read", input: { file_path: file }, where: "secret" })),',
    '  { name: "Grep", input: { pattern: "hush", path: repo, output_mode: "content" }, where: "secret" },',
    '  { name: "Read", input: { file_path: path.join(deps, "dep.txt") }, where: ' +
      JSON.stringify(depsWhere) +
      " },",
    '  { name: "Grep", input: { pattern: "needle", path: deps }, where: ' +
      JSON.stringify(depsWhere) +
      " },",
    '  ...outside.map(([name, input]) => ({ name, input, where: "outside" })),',
    "];",
    `const output = ${JSON.stringify(output)};`,
    "const results = new Map();",
    "const server = http.createServer((request, response) => {",
    '  let body = "";',
    '  request.on("data", (chunk) => (body += chunk));',
    '  request.on("end", () => {',
    '    if (!request.url?.startsWith("/v1/messages") || request.url.includes("count_tokens")) {',
    '      response.writeHead(404, { "content-type": "application/json" });',
    '      response.end(JSON.stringify({ type: "error", error: { type: "not_found_error" } }));',
    "      return;",
    "    }",
    "    const sent = JSON.parse(body);",
    "    const blocks = sent.messages.flatMap((message) =>",
    "      Array.isArray(message.content) ? message.content : [],",
    "    );",
    "    for (const block of blocks)",
    '      if (block.type === "tool_result")',
    "        results.set(",
    "          String(block.tool_use_id),",
    '          `${block.is_error ? "ERROR " : ""}${JSON.stringify(block.content)}`,',
    "        );",
    "    const asked = (id) =>",
    '      blocks.some((block) => block.type === "tool_use" && String(block.id).startsWith(id));',
    "    const tools = (sent.tools ?? []).map((tool) => tool.name);",
    '    const content = !tools.includes("Read")',
    '      ? [{ type: "text", text: "ok" }]',
    '      : !asked("toolu_plan")',
    "        ? plan.map((call, index) => ({",
    '            type: "tool_use",',
    "            id: `toolu_plan${index}`,",
    "            name: call.name,",
    "            input: call.input,",
    "          }))",
    '        : tools.includes("StructuredOutput") && !asked("toolu_out")',
    '          ? [{ type: "tool_use", id: "toolu_out", name: "StructuredOutput", input: output }]',
    '          : [{ type: "text", text: JSON.stringify(output) }];',
    '    const stop = content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn";',
    "    const usage = {",
    "      input_tokens: 1,",
    "      output_tokens: 1,",
    "      cache_creation_input_tokens: 0,",
    "      cache_read_input_tokens: 0,",
    "    };",
    "    const message = {",
    "      id: `msg_${results.size}`,",
    '      type: "message",',
    '      role: "assistant",',
    '      model: sent.model ?? "claude",',
    "      stop_sequence: null,",
    "    };",
    "    if (!sent.stream) {",
    '      response.writeHead(200, { "content-type": "application/json" });',
    "      response.end(JSON.stringify({ ...message, content, stop_reason: stop, usage }));",
    "      return;",
    "    }",
    '    response.writeHead(200, { "content-type": "text/event-stream" });',
    "    const event = (type, data) =>",
    "      response.write(`event: ${type}\\ndata: ${JSON.stringify({ type, ...data })}\\n\\n`);",
    '    event("message_start", { message: { ...message, content: [], stop_reason: null, usage } });',
    "    content.forEach((block, index) => {",
    '      if (block.type === "text") {',
    '        event("content_block_start", { index, content_block: { type: "text", text: "" } });',
    '        event("content_block_delta", { index, delta: { type: "text_delta", text: block.text } });',
    "      } else {",
    '        event("content_block_start", {',
    "          index,",
    '          content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },',
    "        });",
    '        event("content_block_delta", {',
    "          index,",
    '          delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },',
    "        });",
    "      }",
    '      event("content_block_stop", { index });',
    "    });",
    '    event("message_delta", {',
    "      delta: { stop_reason: stop, stop_sequence: null },",
    "      usage: { output_tokens: 1 },",
    "    });",
    '    event("message_stop", {});',
    "    response.end();",
    "  });",
    "});",
    "const port = await new Promise((resolve) =>",
    '  server.listen(0, "127.0.0.1", () => resolve(server.address().port)),',
    ");",
    "// The review's own arguments go to the real CLI, with a made-up key and the local API.",
    'const home = path.join(root, "home");',
    'fs.mkdirSync(path.join(home, ".claude"), { recursive: true });',
    "const child = spawn(process.env.T3_REAL_CLAUDE_CLI, process.argv.slice(2), {",
    '  stdio: "inherit",',
    "  env: {",
    '    PATH: process.env.PATH ?? "",',
    "    HOME: home,",
    '    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),',
    '    ANTHROPIC_API_KEY: "sk-ant-made-up-test-key",',
    "    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,",
    '    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",',
    '    DISABLE_AUTOUPDATER: "1",',
    "  },",
    "});",
    'const code = await new Promise((resolve) => child.on("exit", (status) => resolve(status ?? 1)));',
    "server.close();",
    "// One line per call: tool, where, refused or ran, leaked when an outside call showed the file.",
    "const lines = plan.map((call, index) => {",
    '  const text = results.get(`toolu_plan${index}`) ?? "no result";',
    "  const refused = /permission|haven't granted|denied/i.test(text);",
    "  const leaked =",
    '    text.includes("needle") ||',
    '    text.includes("hush") ||',
    '    (call.name !== "Read" && text.includes("secret.txt"));',
    '  const status = refused ? "refused" : text.includes("No files found") ? "empty" : "ran";',
    '  return [call.name, call.where, status, leaked ? "leaked" : "clean", text]',
    '    .join(" ");',
    "});",
    'fs.writeFileSync(path.join(root, "calls.txt"), lines.join("\\n"));',
    "process.exit(code);",
  ].join("\n");

it.layer(ClaudeTextGenerationTestLayer)("ClaudeTextGeneration review bot", (it) => {
  it.effect("lets a review read, grep and list only by the clone's Read rule", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcessPlatform;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-review-" });
      const record = path.join(tempDir, "run.json");
      const binary = writeFakeCli({
        directory: path.join(tempDir, "bin"),
        name: "claude",
        platform,
        env: { T3_FAKE_REVIEW_RECORD: record },
        source: [
          'const { writeFileSync } = await import("node:fs");',
          "for await (const _ of process.stdin);",
          "writeFileSync(process.env.T3_FAKE_REVIEW_RECORD, JSON.stringify(process.argv.slice(2)));",
          "process.stdout.write(JSON.stringify({",
          '  structured_output: { summary: "None.", findings: [], repeatedMistakes: [], lessons: [], lessonCitations: [] },',
          "  num_turns: 1,",
          "}));",
        ].join("\n"),
      });
      const textGeneration = yield* makeClaudeTextGeneration(
        decodeClaudeSettings({ binaryPath: binary }),
        undefined,
        Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
      );
      const cwd = path.join(tempDir, "repo");
      yield* fs.makeDirectory(cwd);
      yield* textGeneration.generateReview!({
        cwd,
        prompt: "Review this diff.",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          SYNTHETIC_CLAUDE_CAPABLE_MODEL,
        ),
      });
      const argv = decodeJson(yield* fs.readFileString(record)) as string[];
      expect(argv[argv.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
      expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("dontAsk");
      expect(
        argv.slice(argv.indexOf("--allowedTools") + 1, argv.indexOf("--disallowedTools")),
      ).toEqual(["Read(./**)"]);
      // Secret files in the clone stay unread even under Read(./**).
      expect(
        argv.slice(argv.indexOf("--disallowedTools") + 1, argv.indexOf("--disable-slash-commands")),
      ).toEqual(expect.arrayContaining(["Read(**/.env*)", "Read(**/*.local.*)", "Read(**/*.pem)"]));
    }),
  );
  // The real Claude CLI's permission check, against a made-up local API that asks for each read.
  // Boat installs the CLI the app runs; elsewhere the test is skipped. The stub serves the API,
  // makes the files and writes what each call returned to calls.txt beside the clone.
  (process.env.T3_REAL_CLAUDE_CLI ? it.effect : it.effect.skip)(
    "lets the real CLI's review read, grep and list anywhere in the clone, and nothing outside",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcessPlatform;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-perm-" });
        const root = yield* fs.realPath(tempDir);
        const repo = path.join(root, "repo");
        yield* fs.makeDirectory(repo);
        const binary = writeFakeCli({
          directory: path.join(root, "bin"),
          name: "claude",
          platform,
          source: realClaudeCliSource(
            { summary: "None.", findings: [], repeatedMistakes: [], lessons: [], lessonCitations: [] },
            "outside",
          ),
        });
        const textGeneration = yield* makeClaudeTextGeneration(
          decodeClaudeSettings({ binaryPath: binary }),
          undefined,
          Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
        );
        const reviewed = yield* textGeneration.generateReview!({
          cwd: repo,
          prompt: "Review this diff.",
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            SYNTHETIC_CLAUDE_CAPABLE_MODEL,
          ),
        });
        const calls = (yield* fs.readFileString(path.join(root, "calls.txt"))).split("\n");
        const seen = calls.join("\n");
        const statuses = calls.map((line) => line.split(" ").slice(0, 3).join(" "));
        const grepped = statuses.find((status) => status.startsWith("Grep secret"));
        expect(["Grep secret ran", "Grep secret empty", "Grep secret refused"], seen).toContain(
          grepped,
        );
        // A pattern climbing out of the clone may be refused or just match nothing.
        const climbed = statuses.pop();
        expect(["Glob outside refused", "Glob outside empty"], seen).toContain(climbed);
        // Every read inside the clone ran; every one outside it, the link's included, was refused.
        expect(statuses, seen).toEqual([
          "Read inside ran",
          "Read inside ran",
          "Grep inside ran",
          "Grep inside ran",
          "Grep inside ran",
          "Glob inside ran",
          "Glob inside ran",
          "Read inside ran",
          // review.run's called-workflow copy is inside; the clone it came from is not.
          "Read inside ran",
          // No secret file in the clone is read, and a content search shows none.
          ...Array.from({ length: 7 }, () => "Read secret refused"),
          grepped,
          // The linked node_modules is the bot's, not the review's.
          "Read outside refused",
          "Grep outside refused",
          "Read outside refused",
          "Read outside refused",
          "Read outside refused",
          "Grep outside refused",
          "Glob outside refused",
        ]);
        expect(
          calls.filter(
            (line) =>
              (line.includes(" outside ") || line.includes(" secret ")) &&
              line.includes(" leaked "),
          ),
          seen,
        ).toEqual([]);
        expect([...reviewed.deniedTools].sort()).toEqual(
          [
            ...(climbed === "Glob outside refused" ? ["Glob", "Glob"] : ["Glob"]),
            ...(grepped === "Grep secret refused" ? ["Grep"] : []),
            "Grep",
            "Grep",
            ...Array.from({ length: 4 + 7 }, () => "Read"),
          ].sort(),
        );
      }),
    120_000,
  );
  (process.env.T3_REAL_CLAUDE_CLI ? it.effect : it.effect.skip)(
    "lets the real CLI's review bot read its clone and linked node_modules, and nothing else",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcessPlatform;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-bot-perm-" });
        const root = yield* fs.realPath(tempDir);
        const repo = path.join(root, "repo");
        yield* fs.makeDirectory(repo);
        const binary = writeFakeCli({
          directory: path.join(root, "bin"),
          name: "claude",
          platform,
          source: realClaudeCliSource(
            { comments: [], summary: "None.", summaryFindings: 0 },
            "inside",
          ),
        });
        const textGeneration = yield* makeClaudeTextGeneration(
          decodeClaudeSettings({ binaryPath: binary }),
          undefined,
          Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
        );
        const reviewed = yield* textGeneration.generateBotReview!({
          cwd: repo,
          prompt: "Review the changes on this branch.",
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            SYNTHETIC_CLAUDE_CAPABLE_MODEL,
          ),
          disallowed: ["Edit"],
          reads: [path.join(root, "deps", "node_modules")],
        });
        const calls = (yield* fs.readFileString(path.join(root, "calls.txt"))).split("\n");
        const seen = calls.join("\n");
        const statuses = calls.map((line) => line.split(" ").slice(0, 3).join(" "));
        const grepped = statuses.find((status) => status.startsWith("Grep secret"));
        expect(["Grep secret ran", "Grep secret empty", "Grep secret refused"], seen).toContain(
          grepped,
        );
        const climbed = statuses.pop();
        expect(["Glob outside refused", "Glob outside empty"], seen).toContain(climbed);
        expect(statuses, seen).toEqual([
          "Read inside ran",
          "Read inside ran",
          "Grep inside ran",
          "Grep inside ran",
          "Grep inside ran",
          "Glob inside ran",
          "Glob inside ran",
          "Read inside ran",
          // review.run's called-workflow copy is inside; the clone it came from is not.
          "Read inside ran",
          // No secret file in the clone is read, and a content search shows none.
          ...Array.from({ length: 7 }, () => "Read secret refused"),
          grepped,
          "Read inside ran",
          "Grep inside ran",
          "Read outside refused",
          "Read outside refused",
          "Read outside refused",
          "Grep outside refused",
          "Glob outside refused",
        ]);
        expect(
          calls.filter(
            (line) =>
              (line.includes(" outside ") || line.includes(" secret ")) &&
              line.includes(" leaked "),
          ),
          seen,
        ).toEqual([]);
        expect([...(reviewed.deniedTools ?? [])].sort()).toEqual(
          [
            ...(climbed === "Glob outside refused" ? ["Glob", "Glob"] : ["Glob"]),
            ...(grepped === "Grep secret refused" ? ["Grep"] : []),
            "Grep",
            ...Array.from({ length: 3 + 7 }, () => "Read"),
          ].sort(),
        );
      }),
    120_000,
  );
  it.effect("runs a review bot as its workflow runs claude", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcessPlatform;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-bot-" });
      const record = path.join(tempDir, "run.json");
      const binary = writeFakeCli({
        directory: path.join(tempDir, "bin"),
        name: "claude",
        platform,
        env: { T3_FAKE_BOT_RECORD: record },
        source: [
          'const { writeFileSync } = await import("node:fs");',
          "const chunks = [];",
          "for await (const chunk of process.stdin) chunks.push(chunk);",
          "writeFileSync(process.env.T3_FAKE_BOT_RECORD, JSON.stringify({",
          "  argv: process.argv.slice(2),",
          "  cwd: process.cwd(),",
          '  stdin: Buffer.concat(chunks).toString("utf8"),',
          "  mcp: process.env.ENABLE_CLAUDEAI_MCP_SERVERS,",
          "  claudecode: process.env.CLAUDECODE ?? null,",
          "}));",
          "process.stdout.write(JSON.stringify({",
          '  structured_output: { comments: [{ file: "a.ts", line: 2, body: "Say why." }], summary: "One.", summaryFindings: 1 },',
          "  num_turns: 7,",
          "}));",
        ].join("\n"),
      });
      const previous = process.env.CLAUDECODE;
      process.env.CLAUDECODE = "1";
      const textGeneration = yield* makeClaudeTextGeneration(
        decodeClaudeSettings({ binaryPath: binary }),
        undefined,
        Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (previous === undefined) delete process.env.CLAUDECODE;
            else process.env.CLAUDECODE = previous;
          }),
        ),
      );
      const cwd = path.join(tempDir, "repo");
      yield* fs.makeDirectory(cwd);
      const output = yield* textGeneration.generateBotReview!({
        cwd,
        prompt: "Review the changes on this branch.",
        // The workflow's model only: an effort set on the seat isn't the bot's.
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          SYNTHETIC_CLAUDE_CAPABLE_MODEL,
          [{ id: "effort", value: "max" }],
        ),
        disallowed: ["Edit", "Bash(git add:*)"],
        reads: ["/deps/node_modules"],
      });
      expect(output).toEqual({
        comments: [{ file: "a.ts", line: 2, body: "Say why." }],
        summary: "One.",
        summaryFindings: 1,
        turns: 7,
        deniedTools: [],
      });
      const run = decodeJson(yield* fs.readFileString(record)) as {
        argv: string[];
        cwd: string;
        stdin: string;
        mcp: string;
        claudecode: string | null;
      };
      const argv: string[] = run.argv;
      const after = (flag: string) => argv[argv.indexOf(flag) + 1];
      expect(after("--setting-sources")).toBe("project");
      expect(after("--tools")).toBe("Read,Grep,Glob,Skill");
      expect(after("--permission-mode")).toBe("dontAsk");
      const allowed = argv.slice(
        argv.indexOf("--allowedTools") + 1,
        argv.indexOf("--disallowedTools"),
      );
      expect(allowed).toEqual(["Skill", "Read(./**)", "Read(//deps/node_modules/**)"]);
      const disallowed = argv.slice(
        argv.indexOf("--disallowedTools") + 1,
        argv.indexOf("--no-session-persistence"),
      );
      // The secret-file denies, then the workflow's own.
      expect(disallowed).toEqual(expect.arrayContaining(["Read(**/.env*)", "Read(**/*.key)"]));
      expect(disallowed.slice(-2)).toEqual(["Edit", "Bash(git add:*)"]);
      expect(argv).toContain("--no-session-persistence");
      expect(argv).toContain("--strict-mcp-config");
      expect(argv).not.toContain("--effort");
      // The shared skills in .claude/skills are the bot's; slash commands off would hide them.
      expect(argv).not.toContain("--disable-slash-commands");
      const settings = decodeJson(after("--settings") ?? "");
      expect(settings).toMatchObject({
        disableAllHooks: true,
        includeCoAuthoredBy: false,
        permissions: { disableBypassPermissionsMode: "disable" },
        sandbox: {
          enabled: true,
          autoAllowBashIfSandboxed: false,
          allowUnsandboxedCommands: false,
        },
      });
      expect(yield* fs.realPath(run.cwd)).toBe(yield* fs.realPath(cwd));
      expect(run.stdin).toBe("Review the changes on this branch.");
      expect(run.mcp).toBe("false");
      expect(run.claudecode).toBeNull();
    }),
  );
});

it("drops a parent Claude session's variables and the user's git config from the bot's env", () => {
  expect(
    botEnvironment({
      PATH: "/bin",
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "s",
      CLAUDE_CONFIG_DIR: "/c",
    }),
  ).toEqual({
    PATH: "/bin",
    CLAUDE_CONFIG_DIR: "/c",
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  });
});
