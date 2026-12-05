// @effect-diagnostics nodeBuiltinImport:off - Verify ownership and symlinks of the shared metadata working directory.
/**
 * ClaudeTextGeneration – Text generation layer using the Claude CLI.
 *
 * Implements the same TextGeneration service contract as CodexTextGeneration but
 * delegates to the `claude` CLI (`claude -p`) with structured JSON output
 * instead of the `codex exec` CLI.
 *
 * @module ClaudeTextGeneration
 */
import * as Effect from "effect/Effect";
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import { type ClaudeSettings, type ModelSelection } from "@t3tools/contracts";
import { sanitizeBranchFragment, sanitizeFeatureBranchName } from "@t3tools/shared/git";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

import { TextGenerationError } from "@t3tools/contracts";
import * as TextGeneration from "./TextGeneration.ts";
import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildPrContentPrompt,
  buildThreadTitlePrompt,
} from "./TextGenerationPrompts.ts";
import {
  normalizeCliError,
  sanitizeCommitSubject,
  sanitizePrTitle,
  sanitizeThreadTitle,
  toJsonSchemaObject,
} from "./TextGenerationUtils.ts";
import {
  getModelSelectionStringOptionValue,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  type ClaudeModelCatalog,
  getClaudeCatalogModelCapabilities,
  isClaudeCatalogUltracodeEffort,
  normalizeClaudeCatalogEffort,
  resolveClaudeCatalogApiModelId,
  resolveClaudeCatalogEffort,
  resolveClaudeModelSlug,
  scopeClaudeModelCatalog,
} from "../provider/ClaudeModelCatalog.ts";
import { makeClaudeProcessEnvironment } from "../provider/Drivers/ClaudeHome.ts";
import { verifyClaudeShadowAccount } from "../provider/Drivers/ClaudeShadowHome.ts";

const CLAUDE_TIMEOUT_MS = 180_000;
const REVIEW_TIMEOUT_MS = 40 * 60_000;

/**
 * Files in the clone neither the review nor the bot may read, at any depth: env files, local
 * config, keys and certificates, and credential or recovery-code data. Data files only, so
 * credentialStore.ts or recovery.ts in a diff stay readable. Deny wins over the Read rules, and
 * Grep and Glob follow it.
 */
const SECRET_READS = [
  "**/.env*",
  "**/*.local.*",
  "**/*.pem",
  "**/*.key",
  ...["credential", "CREDENTIAL", "Credential"].flatMap((name) =>
    ["json", "md", "txt"].map((ext) => `**/*${name}*.${ext}`),
  ),
  "**/*recovery*code*",
  "**/*RECOVERY*CODE*",
  "**/*Recovery*Code*",
].map((glob) => `Read(${glob})`);

/**
 * Schema for the wrapper JSON returned by `claude -p --output-format json`.
 * Verbose mode wraps the result in an array of conversation messages.
 */
const ClaudeOutputEnvelope = Schema.Struct({
  structured_output: Schema.Unknown,
});
const ClaudeOutputMessage = Schema.Struct({
  type: Schema.String,
  structured_output: Schema.optionalKey(Schema.Unknown),
});
const isClaudeOutputEnvelope = Schema.is(ClaudeOutputEnvelope);

/**
 * Turn count and refused tool calls of a run, for reporting only: read leniently, so an
 * unexpected shape gives no facts instead of failing the call.
 */
export const claudeRunFacts = (raw: string): { turns?: number; deniedTools: Array<string> } => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { deniedTools: [] };
  }
  const result = Array.isArray(parsed)
    ? parsed.findLast((message) => message?.type === "result")
    : parsed;
  if (typeof result !== "object" || result === null) return { deniedTools: [] };
  const { num_turns: turns, permission_denials: denials } = result as Record<string, unknown>;
  return {
    ...(typeof turns === "number" ? { turns } : {}),
    deniedTools: Array.isArray(denials)
      ? denials.map((denial) =>
          typeof denial?.tool_name === "string" ? denial.tool_name : "unknown tool",
        )
      : [],
  };
};

/**
 * The account's own refusal in a run's JSON result (`is_error` with `api_error_status`):
 * 429 is its usage limit, 401/403 a sign-in failure. Anything else is not the account's.
 */
export const claudeAccountRefusal = (
  raw: string,
): TextGeneration.TextGenerationAccountRefusal | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const result = Array.isArray(parsed)
    ? parsed.findLast((message) => message?.type === "result")
    : parsed;
  if (typeof result !== "object" || result === null) return undefined;
  const { is_error: isError, api_error_status: status } = result as Record<string, unknown>;
  if (isError !== true || typeof status !== "number") return undefined;
  if (status === 429)
    return new TextGeneration.TextGenerationAccountRefusal({ reason: "usage-limit", status });
  if (status === 401 || status === 403)
    return new TextGeneration.TextGenerationAccountRefusal({ reason: "auth", status });
  return undefined;
};

/** What the review bot's run never inherits: a parent Claude session's own variables. */
const BOT_UNSET = [
  "CLAUDE_EFFORT",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_EXECPATH",
];

export const botEnvironment = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...environment,
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    // The bot's git diff, log and show print what CI's runner does, with no user git config
    // (an external diff, noprefix, colour, context).
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const name of BOT_UNSET) delete env[name];
  return env;
};

const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeOutput = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Union([ClaudeOutputEnvelope, Schema.Array(ClaudeOutputMessage)])),
);

export const makeClaudeTextGeneration = Effect.fn("makeClaudeTextGeneration")(function* (
  claudeSettings: ClaudeSettings,
  environment?: NodeJS.ProcessEnv,
  modelCatalog: Effect.Effect<ClaudeModelCatalog> = Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
  instanceId = "claudeAgent",
  scopeClaudeSecureStorage = false,
) {
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const claudeEnvironment = yield* makeClaudeProcessEnvironment(
    claudeSettings,
    environment,
    instanceId,
    scopeClaudeSecureStorage,
  );
  const scopedModelCatalog = modelCatalog.pipe(
    Effect.map((catalog) => scopeClaudeModelCatalog(catalog, claudeSettings.customModels)),
  );

  const readStreamAsString = <E>(
    operation: string,
    stream: Stream.Stream<Uint8Array, E>,
  ): Effect.Effect<string, TextGenerationError> =>
    stream.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (acc, chunk) => acc + chunk,
      ),
      Effect.mapError((cause) =>
        normalizeCliError("claude", operation, cause, "Failed to collect process output"),
      ),
    );

  const encodeJsonForOperation = (
    operation:
      | "generateCommitMessage"
      | "generatePrContent"
      | "generateBranchName"
      | "generateThreadTitle"
      | "generateHistoryLine"
      | "generateReview"
      | "generateBotReview",
    value: unknown,
    detail: string,
  ): Effect.Effect<string, TextGenerationError> =>
    encodeJsonString(value).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail,
            cause,
          }),
      ),
    );

  /**
   * Spawn the Claude CLI with structured JSON output and return the parsed,
   * schema-validated result.
   */
  const runClaudeJson = Effect.fn("runClaudeJson")(function* <S extends Schema.Top>({
    operation,
    cwd,
    prompt,
    outputSchemaJson,
    modelSelection,
    tools,
    timeoutMs = CLAUDE_TIMEOUT_MS,
    onRun,
    bot,
  }: {
    operation:
      | "generateCommitMessage"
      | "generatePrContent"
      | "generateBranchName"
      | "generateThreadTitle"
      | "generateHistoryLine"
      | "generateReview"
      | "generateBotReview";
    cwd: string;
    prompt: string;
    outputSchemaJson: S;
    modelSelection: ModelSelection;
    /** Built-in tools to offer and the ones allowed without asking; print mode denies the rest. */
    tools?: { readonly offered: ReadonlyArray<string>; readonly allowed: ReadonlyArray<string> };
    timeoutMs?: number;
    /** How the run went: its turn count and the tool calls print mode refused. */
    onRun?: (facts: { turns?: number; deniedTools: Array<string> }) => void;
    /**
     * A repo's review bot, run as its workflow runs `claude`: the project's setting sources,
     * no session file, the workflow's disallowed tools, no effort or thinking override.
     */
    bot?: { readonly disallowed: ReadonlyArray<string> };
  }): Effect.fn.Return<S["Type"], TextGenerationError, S["DecodingServices"]> {
    const catalog = yield* scopedModelCatalog;
    const resolvedModelSelection = {
      ...modelSelection,
      model: resolveClaudeModelSlug(catalog, modelSelection.model),
    };
    const jsonSchemaStr = yield* encodeJsonForOperation(
      operation,
      toJsonSchemaObject(outputSchemaJson),
      "Failed to encode structured output schema.",
    );
    const caps = getClaudeCatalogModelCapabilities(catalog, resolvedModelSelection.model);
    const descriptors = getProviderOptionDescriptors({
      caps,
      selections: resolvedModelSelection.options,
    });
    const findDescriptor = (id: string) => descriptors.find((descriptor) => descriptor.id === id);
    const rawEffortSelection = getModelSelectionStringOptionValue(resolvedModelSelection, "effort");
    const resolvedEffort = resolveClaudeCatalogEffort(
      catalog,
      resolvedModelSelection.model,
      rawEffortSelection,
    );
    const cliEffort = normalizeClaudeCatalogEffort(
      catalog,
      resolvedEffort,
      resolvedModelSelection.model,
    );
    const ultracode = isClaudeCatalogUltracodeEffort(resolvedEffort);
    const thinkingDescriptor = findDescriptor("thinking");
    const fastModeDescriptor = findDescriptor("fastMode");
    const thinking =
      thinkingDescriptor?.type === "boolean" ? thinkingDescriptor.currentValue : undefined;
    const fastMode =
      fastModeDescriptor?.type === "boolean" ? fastModeDescriptor.currentValue : undefined;
    const settings = bot
      ? {
          disableAllHooks: true,
          // The CLI's own commit-trailer rule isn't the bot's and raised a false finding.
          includeCoAuthoredBy: false,
          attribution: { commit: "", pr: "" },
          permissions: { disableBypassPermissionsMode: "disable" },
          // No Bash is offered; the sandbox stays on for any shell a tool would still start.
          sandbox: {
            enabled: true,
            autoAllowBashIfSandboxed: false,
            allowUnsandboxedCommands: false,
          },
        }
      : {
          disableAllHooks: true,
          ...(typeof thinking === "boolean" ? { alwaysThinkingEnabled: thinking } : {}),
          ...(fastMode ? { fastMode: true } : {}),
          ...(ultracode ? { ultracode: true } : {}),
        };
    const settingsJson = yield* encodeJsonForOperation(
      operation,
      settings,
      "Failed to encode Claude CLI settings.",
    );

    // The bot's script drops this server's own Claude session from the env it hands claude.
    const env = bot ? botEnvironment(claudeEnvironment) : claudeEnvironment;
    const runClaudeCommand = Effect.fn("runClaudeJson.runClaudeCommand")(function* () {
      yield* Effect.tryPromise({
        try: () =>
          verifyClaudeShadowAccount(
            claudeSettings,
            claudeEnvironment,
            undefined,
            cwd,
            instanceId,
            scopeClaudeSecureStorage,
          ),
        catch: (cause) =>
          normalizeCliError("claude", operation, cause, "Claude account verification failed"),
      });
      // Reuse a private directory outside the checkout: Claude creates a project
      // memory directory for each cwd even when session persistence is disabled.
      const workingDirectory =
        operation === "generateThreadTitle" || operation === "generateHistoryLine"
          ? yield* Effect.tryPromise({
              try: async () => {
                const directory = NodePath.join(NodeOs.tmpdir(), `t3code-claude-metadata-${process.getuid?.() ?? "user"}`);
                await NodeFs.mkdir(directory, { recursive: true, mode: 0o700 });
                const stat = await NodeFs.lstat(directory);
                if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid()) || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) throw new Error("Metadata directory is not private");
                return directory;
              },
              catch: (cause) => normalizeCliError("claude", operation, cause, "Failed to create title directory"),
            })
          : cwd;
      const spawnCommand = yield* resolveSpawnCommand(
        claudeSettings.binaryPath || "claude",
        [
          "-p",
          "--output-format",
          "json",
          "--json-schema",
          jsonSchemaStr,
          "--model",
          resolveClaudeCatalogApiModelId(catalog, resolvedModelSelection),
          ...(cliEffort && !bot ? ["--effort", cliEffort] : []),
          "--settings",
          settingsJson,
          // Metadata prompts need no executable capabilities, even when they contain a skill name.
          "--tools",
          tools ? tools.offered.join(",") : "",
          // Left to choose, the CLI may run in auto mode, where a classifier can approve a read
          // outside the allowed rules; dontAsk refuses anything they don't allow.
          ...(tools ? ["--permission-mode", "dontAsk"] : []),
          ...(tools
            ? ["--setting-sources", bot ? "project" : "user", "--allowedTools", ...tools.allowed]
            : []),
          ...(tools ? ["--disallowedTools", ...SECRET_READS, ...(bot?.disallowed ?? [])] : []),
          // One-shot results are read from stdout; no caller resumes their CLI session.
          "--no-session-persistence",
          // The bot's workflow loads the shared skills; everything else runs without them.
          ...(bot ? [] : ["--disable-slash-commands"]),
          "--strict-mcp-config",
        ],
        { env },
      );
      const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env,
        cwd: workingDirectory,
        shell: spawnCommand.shell,
        stdin: {
          stream: Stream.encodeText(Stream.make(prompt)),
        },
      });

      const child = yield* commandSpawner
        .spawn(command)
        .pipe(
          Effect.mapError((cause) =>
            normalizeCliError("claude", operation, cause, "Failed to spawn Claude CLI process"),
          ),
        );

      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          readStreamAsString(operation, child.stdout),
          readStreamAsString(operation, child.stderr),
          child.exitCode.pipe(
            Effect.mapError((cause) =>
              normalizeCliError("claude", operation, cause, "Failed to read Claude CLI exit code"),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );

      // An account out of usage or signed out answers with a JSON error result, whatever
      // the exit code: name it, so callers back off that account instead of retrying it.
      const refusal = claudeAccountRefusal(stdout);
      if (refusal) {
        return yield* new TextGenerationError({
          operation,
          detail: `Claude account refused the call: ${
            refusal.reason === "usage-limit" ? "usage limit reached" : "not signed in"
          } (HTTP ${refusal.status}).`,
          cause: refusal,
        });
      }

      if (exitCode !== 0) {
        const stderrDetail = stderr.trim();
        const stdoutDetail = stdout.trim();
        const detail = stderrDetail.length > 0 ? stderrDetail : stdoutDetail;
        return yield* new TextGenerationError({
          operation,
          detail:
            detail.length > 0
              ? `Claude CLI command failed: ${detail}`
              : `Claude CLI command failed with code ${exitCode}.`,
        });
      }

      return stdout;
    });

    const runOnce = runClaudeCommand().pipe(
      Effect.scoped,
      Effect.timeoutOption(timeoutMs),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new TextGenerationError({ operation, detail: "Claude CLI request timed out." }),
            ),
          onSome: (value) => Effect.succeed(value),
        }),
      ),
    );

    // A CLI startup can reject the pipe before it reads a prompt. Retry this exact
    // transient failure once; each attempt sends the prompt only over private stdin.
    const rawStdout = yield* runOnce.pipe(Effect.catch((cause) =>
      operation === "generateHistoryLine" && cause.detail.includes("no stdin data received in 3s")
        ? runOnce
        : Effect.fail(cause),
    ));

    const output = yield* decodeClaudeOutput(rawStdout).pipe(
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation,
              detail: "Claude CLI returned unexpected output format.",
              cause,
            }),
          ),
      }),
    );
    const envelope = isClaudeOutputEnvelope(output)
      ? output
      : output.findLast((message) => message.type === "result");
    if (onRun) onRun(claudeRunFacts(rawStdout));

    const decodeOutput = Schema.decodeEffect(outputSchemaJson);
    return yield* decodeOutput(envelope?.structured_output).pipe(
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation,
              detail: "Claude returned invalid structured output.",
              cause,
            }),
          ),
      }),
    );
  });

  // ---------------------------------------------------------------------------
  // TextGeneration service methods
  // ---------------------------------------------------------------------------

  const generateCommitMessage: TextGeneration.TextGeneration["Service"]["generateCommitMessage"] =
    Effect.fn("ClaudeTextGeneration.generateCommitMessage")(function* (input) {
      const { prompt, outputSchema } = buildCommitMessagePrompt({
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        policy: input.policy,
      });

      const generated = yield* runClaudeJson({
        operation: "generateCommitMessage",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });

      return {
        subject: sanitizeCommitSubject(generated.subject),
        body: generated.body.trim(),
        ...("branch" in generated && typeof generated.branch === "string"
          ? { branch: sanitizeFeatureBranchName(generated.branch) }
          : {}),
      };
    });

  const generatePrContent: TextGeneration.TextGeneration["Service"]["generatePrContent"] =
    Effect.fn("ClaudeTextGeneration.generatePrContent")(function* (input) {
      const { prompt, outputSchema } = buildPrContentPrompt({
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
        commitSummary: input.commitSummary,
        diffSummary: input.diffSummary,
        diffPatch: input.diffPatch,
        policy: input.policy,
        changeRequestTemplate: input.changeRequestTemplate,
      });

      const generated = yield* runClaudeJson({
        operation: "generatePrContent",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });

      return {
        title: sanitizePrTitle(generated.title),
        body: generated.body.trim(),
      };
    });

  const generateBranchName: TextGeneration.TextGeneration["Service"]["generateBranchName"] =
    Effect.fn("ClaudeTextGeneration.generateBranchName")(function* (input) {
      const { prompt, outputSchema } = buildBranchNamePrompt({
        message: input.message,
        attachments: input.attachments,
      });

      const generated = yield* runClaudeJson({
        operation: "generateBranchName",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });

      return {
        branch: sanitizeBranchFragment(generated.branch),
      };
    });

  const generateThreadTitle: TextGeneration.TextGeneration["Service"]["generateThreadTitle"] =
    Effect.fn("ClaudeTextGeneration.generateThreadTitle")(function* (input) {
      const { prompt, outputSchema } = buildThreadTitlePrompt({
        message: input.message,
        previousTitle: input.previousTitle,
        attachments: input.attachments,
      });

      const generated = yield* runClaudeJson({
        operation: "generateThreadTitle",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });

      return {
        title: sanitizeThreadTitle(generated.title),
      };
    });

  // One line of a thread's history tree; the prompt carries its own rules.
  const generateHistoryLine = Effect.fn("ClaudeTextGeneration.generateHistoryLine")(
    function* (input: { prompt: string; modelSelection: ModelSelection }) {
      const generated = yield* runClaudeJson({
        operation: "generateHistoryLine",
        cwd: process.cwd(),
        prompt: input.prompt,
        outputSchemaJson: Schema.Struct({ line: Schema.String }),
        modelSelection: input.modelSelection,
      });
      return { line: generated.line.trim() };
    },
  );

  // A code review in the repo: read-only tools, the caller's prompt carries the rules and the diff.
  const generateReview = Effect.fn("ClaudeTextGeneration.generateReview")(function* (input: {
    cwd: string;
    prompt: string;
    modelSelection: ModelSelection;
  }) {
    let facts: { turns?: number; deniedTools: Array<string> } = { deniedTools: [] };
    const output = yield* runClaudeJson({
      operation: "generateReview",
      cwd: input.cwd,
      prompt: input.prompt,
      outputSchemaJson: TextGeneration.ReviewOutput,
      modelSelection: input.modelSelection,
      // No shell: the diff is in the prompt. Reads stay inside the repo, and the repo's own
      // .claude settings are not loaded, so a reviewed change cannot widen these. Grep and Glob
      // follow the Read rule; a bare Glob rule let it list any folder outside the repo.
      tools: { offered: ["Read", "Grep", "Glob"], allowed: ["Read(./**)"] },
      timeoutMs: REVIEW_TIMEOUT_MS,
      onRun: (run) => {
        facts = run;
      },
    });
    return { ...output, ...facts };
  });

  // A repo's review bot in a throwaway clone; the prompt is the bot's own, rewritten for a branch.
  const generateBotReview = Effect.fn("ClaudeTextGeneration.generateBotReview")(function* (
    input: TextGeneration.BotReviewInput,
  ) {
    let facts: { turns?: number; deniedTools: Array<string> } = { deniedTools: [] };
    const output = yield* runClaudeJson({
      operation: "generateBotReview",
      cwd: input.cwd,
      prompt: input.prompt,
      outputSchemaJson: TextGeneration.BotReviewOutput,
      modelSelection: input.modelSelection,
      tools: {
        // No Bash: the diff and the commit messages are files in the clone, so nothing the bot
        // runs reaches past it, as the review's own run doesn't.
        offered: ["Read", "Grep", "Glob", "Skill"],
        allowed: [
          "Skill",
          "Read(./**)",
          // A linked node_modules resolves outside the clone.
          ...input.reads.map((folder) => `Read(/${folder}/**)`),
          // Grep and Glob follow the Read rules, so they reach no further than Read.
        ],
      },
      bot: { disallowed: input.disallowed },
      timeoutMs: REVIEW_TIMEOUT_MS,
      onRun: (run) => {
        facts = run;
      },
    });
    return { ...output, ...facts };
  });

  return {
    generateCommitMessage,
    generatePrContent,
    generateBranchName,
    generateThreadTitle,
    generateHistoryLine,
    generateReview,
    generateBotReview,
  } satisfies TextGeneration.TextGeneration["Service"];
});
