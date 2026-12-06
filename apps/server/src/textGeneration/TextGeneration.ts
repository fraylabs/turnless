import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { ChatAttachment, ModelSelection } from "@t3tools/contracts";
import {
  TextGenerationError,
  DEFAULT_CODEX_SUBSCRIPTION_POLICY,
  type CodexSubscriptionPolicy,
  type ServerSettingsError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  needsCapacityRefresh,
  quotaWaitText,
  selectPooledModel,
} from "../provider/accountPool.ts";

import * as ProviderInstanceRegistry from "../provider/Services/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import type { TextGenerationPolicy } from "./TextGenerationPolicy.ts";

/**
 * The account itself refused the call: out of usage (`usage-limit`, HTTP 429) or not
 * signed in (`auth`, HTTP 401/403). Carried as a TextGenerationError's cause, so a
 * caller can stop calling that account instead of retrying the same refusal.
 */
export class TextGenerationAccountRefusal extends Data.TaggedError(
  "TextGenerationAccountRefusal",
)<{ readonly reason: "usage-limit" | "auth"; readonly status: number }> {}

/** The first error of a class in an error's cause chain (up to 8 deep), if any. */
export function causeOfClass<A>(
  error: unknown,
  errorClass: abstract new (...args: never[]) => A,
): A | undefined {
  for (let current = error, depth = 0; current && depth < 8; depth++) {
    if (current instanceof errorClass) return current;
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return undefined;
}

/** The account refusal anywhere in an error's cause chain, if any. */
export const accountRefusal = (error: unknown): TextGenerationAccountRefusal | undefined =>
  causeOfClass(error, TextGenerationAccountRefusal);

export type TextGenerationProvider = "codex" | "claudeAgent" | "cursor" | "grok" | "opencode";

export interface CommitMessageGenerationInput {
  cwd: string;
  branch: string | null;
  stagedSummary: string;
  stagedPatch: string;
  /** When true, the model also returns a semantic branch name for the change. */
  includeBranch?: boolean;
  policy?: TextGenerationPolicy | undefined;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
}

export interface CommitMessageGenerationResult {
  subject: string;
  body: string;
  /** Only present when `includeBranch` was set on the input. */
  branch?: string | undefined;
}

export interface PrContentGenerationInput {
  cwd: string;
  baseBranch: string;
  headBranch: string;
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
  changeRequestTemplate?: string | undefined;
  policy?: TextGenerationPolicy | undefined;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
}

export interface PrContentGenerationResult {
  title: string;
  body: string;
}

export interface BranchNameGenerationInput {
  cwd: string;
  message: string;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
}

export interface BranchNameGenerationResult {
  branch: string;
}

export interface ThreadTitleGenerationInput {
  cwd: string;
  message: string;
  /** Present when replacing an existing title from the current thread history. */
  previousTitle?: string | undefined;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
}

export interface ThreadTitleGenerationResult {
  title: string;
}

export const ReviewFinding = Schema.Struct({
  file: Schema.String,
  line: Schema.Number,
  severity: Schema.Literals(["high", "medium", "low"]),
  fault: Schema.String,
  fix: Schema.String,
});

/** A pre-merge code review: what the change does, its problems, and mistake kinds to remember. */
export const ReviewOutput = Schema.Struct({
  summary: Schema.String,
  findings: Schema.Array(ReviewFinding),
  repeatedMistakes: Schema.Array(Schema.String),
  lessons: Schema.Array(Schema.String),
  lessonCitations: Schema.Array(Schema.Struct({ lesson: Schema.String, existing: Schema.String })),
  findingCitations: Schema.optionalKey(Schema.Unknown),
});
export type ReviewOutput = typeof ReviewOutput.Type;

/** A repo's review bot, run on a branch: its inline comments and its closing summary. */
export const BotReviewOutput = Schema.Struct({
  comments: Schema.Array(
    Schema.Struct({ file: Schema.String, line: Schema.Number, body: Schema.String }),
  ),
  summary: Schema.String,
  summaryFindings: Schema.Number,
});
export type BotReviewOutput = typeof BotReviewOutput.Type;

export interface BotReviewInput {
  /** The throwaway clone the bot reviews in. */
  readonly cwd: string;
  readonly prompt: string;
  /** The workflow's model on the review's account; no effort or other options. */
  readonly modelSelection: ModelSelection;
  /** The workflow's `--disallowedTools`. */
  readonly disallowed: ReadonlyArray<string>;
  /** Absolute folders outside the clone it may read (a linked node_modules). */
  readonly reads: ReadonlyArray<string>;
}

export interface CameraAnswerGenerationInput {
  /** Absolute path of the picture. */
  readonly imagePath: string;
  readonly modelSelection: ModelSelection;
}

export interface CameraAnswerPrepareInput {
  readonly modelSelection: ModelSelection;
}

/**
 * TextGeneration - Service tag for commit and change request text generation.
 */
export class TextGeneration extends Context.Service<
  TextGeneration,
  {
    readonly generateCoordinatorDecision?: (input: {
      prompt: string;
      modelSelection: ModelSelection;
    }) => Effect.Effect<{ answers: Record<string, unknown> }, TextGenerationError>;
    /** One compact line of a thread's history tree (Claude instances only). */
    readonly generateHistoryLine?: (input: {
      prompt: string;
      modelSelection: ModelSelection;
    }) => Effect.Effect<{ line: string }, TextGenerationError>;
    /** Review a change in `cwd` with read-only tools (Claude instances only). */
    readonly generateReview?: (input: {
      cwd: string;
      prompt: string;
      modelSelection: ModelSelection;
    }) => Effect.Effect<
      ReviewOutput & { readonly turns?: number; readonly deniedTools?: ReadonlyArray<string> },
      TextGenerationError
    >;
    /** Run a repo's review bot prompt in `cwd` as its CI runner does (Claude instances only). */
    readonly generateBotReview?: (
      input: BotReviewInput,
    ) => Effect.Effect<
      BotReviewOutput & { readonly turns?: number; readonly deniedTools?: ReadonlyArray<string> },
      TextGenerationError
    >;
    /** Answer the question shown in one picture, in text (Codex instances only). */
    readonly generateCameraAnswer?: (
      input: CameraAnswerGenerationInput,
    ) => Effect.Effect<{ answer: string }, TextGenerationError>;
    /** Get ready for camera answers, so the first picture is answered as fast as the rest. */
    readonly prepareCameraAnswer?: (
      input: CameraAnswerPrepareInput,
    ) => Effect.Effect<void, TextGenerationError>;
    /**
     * Generate a commit message from staged change context.
     */
    readonly generateCommitMessage: (
      input: CommitMessageGenerationInput,
    ) => Effect.Effect<CommitMessageGenerationResult, TextGenerationError>;

    /**
     * Generate change request title/body from branch and diff context.
     */
    readonly generatePrContent: (
      input: PrContentGenerationInput,
    ) => Effect.Effect<PrContentGenerationResult, TextGenerationError>;

    /**
     * Generate a concise branch name from a user message.
     */
    readonly generateBranchName: (
      input: BranchNameGenerationInput,
    ) => Effect.Effect<BranchNameGenerationResult, TextGenerationError>;

    /** Generate a concise thread title from a first message or thread history. */
    readonly generateThreadTitle: (
      input: ThreadTitleGenerationInput,
    ) => Effect.Effect<ThreadTitleGenerationResult, TextGenerationError>;
  }
>()("t3/textGeneration/TextGeneration") {}

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generateHistoryLine"
  | "generateReview"
  | "generateBotReview"
  | "generateCameraAnswer";

const refreshingHelpers = new WeakSet<ProviderInstance>();

const resolveInstance = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOp,
  modelSelection: ModelSelection,
  policy: Effect.Effect<CodexSubscriptionPolicy, ServerSettingsError>,
  cwd?: string,
): Effect.Effect<ProviderInstance["textGeneration"], TextGenerationError> =>
  Effect.gen(function* () {
    const instanceId = modelSelection.instanceId;
    const instance = yield* registry.getInstance(instanceId);
    if (!instance)
      return yield* new TextGenerationError({
        operation,
        detail: `No provider instance registered for id '${instanceId}'.`,
      });
    if (instance.driverKind === "codex") {
      const subscriptionPolicy = yield* policy.pipe(
        Effect.mapError(
          () =>
            new TextGenerationError({
              operation,
              detail: "Codex subscription policy is unavailable; generation was not started.",
            }),
        ),
      );
      const provider = yield* instance.snapshot.getSnapshot;
      // Helper calls have no project account scope. Never silently move them to
      // another account; enforce the same billing rule on the explicitly selected one.
      const now = yield* Clock.currentTimeMillis;
      const choice = selectPooledModel({
        providers: [provider],
        selection: modelSelection,
        allowed: (id) => id === instanceId,
        now,
        hasHistory: false,
        ...(cwd !== undefined ? { cwd } : {}),
        codexSubscriptionPolicy: subscriptionPolicy,
      });
      if (choice.kind === "waiting")
        return yield* new TextGenerationError({
          operation,
          detail: `${quotaWaitText(choice.nextCheckAt)}. Generation was not started.`,
        });
      if (
        choice.kind === "selected" &&
        needsCapacityRefresh(provider, now, undefined, subscriptionPolicy.thresholdPercent) &&
        !refreshingHelpers.has(instance)
      ) {
        refreshingHelpers.add(instance);
        yield* instance.snapshot.refresh.pipe(
          Effect.timeoutOption("120 seconds"),
          Effect.ignoreCause({ log: true }),
          Effect.ensuring(
            Effect.sync(() => {
              refreshingHelpers.delete(instance);
            }),
          ),
          Effect.forkDetach,
        );
      }
    }
    return instance.textGeneration;
  });

export const makeTextGenerationFromRegistry = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  policy: Effect.Effect<CodexSubscriptionPolicy, ServerSettingsError> = Effect.succeed(
    DEFAULT_CODEX_SUBSCRIPTION_POLICY,
  ),
): TextGeneration["Service"] =>
  TextGeneration.of({
    generateCommitMessage: (input) =>
      resolveInstance(
        registry,
        "generateCommitMessage",
        input.modelSelection,
        policy,
        input.cwd,
      ).pipe(Effect.flatMap((textGeneration) => textGeneration.generateCommitMessage(input))),
    generatePrContent: (input) =>
      resolveInstance(
        registry,
        "generatePrContent",
        input.modelSelection,
        policy,
        input.cwd,
      ).pipe(Effect.flatMap((textGeneration) => textGeneration.generatePrContent(input))),
    generateBranchName: (input) =>
      resolveInstance(
        registry,
        "generateBranchName",
        input.modelSelection,
        policy,
        input.cwd,
      ).pipe(Effect.flatMap((textGeneration) => textGeneration.generateBranchName(input))),
    generateThreadTitle: (input) =>
      resolveInstance(
        registry,
        "generateThreadTitle",
        input.modelSelection,
        policy,
        input.cwd,
      ).pipe(Effect.flatMap((textGeneration) => textGeneration.generateThreadTitle(input))),
    generateHistoryLine: (input) =>
      resolveInstance(
        registry,
        "generateHistoryLine",
        input.modelSelection,
        policy,
      ).pipe(
        Effect.flatMap((textGeneration) =>
          textGeneration.generateHistoryLine
            ? textGeneration.generateHistoryLine(input)
            : Effect.fail(
                new TextGenerationError({
                  operation: "generateHistoryLine",
                  detail: "This provider cannot write history lines.",
                }),
              ),
        ),
      ),
    generateReview: (input) =>
      resolveInstance(
        registry,
        "generateReview",
        input.modelSelection,
        policy,
        input.cwd,
      ).pipe(
        Effect.flatMap((textGeneration) =>
          textGeneration.generateReview
            ? textGeneration.generateReview(input)
            : Effect.fail(
                new TextGenerationError({
                  operation: "generateReview",
                  detail: "This provider cannot review code.",
                }),
              ),
        ),
      ),
    generateCameraAnswer: (input) =>
      resolveInstance(registry, "generateCameraAnswer", input.modelSelection, policy).pipe(
        Effect.flatMap((textGeneration) =>
          textGeneration.generateCameraAnswer
            ? textGeneration.generateCameraAnswer(input)
            : Effect.fail(
                new TextGenerationError({
                  operation: "generateCameraAnswer",
                  detail: "This provider cannot answer from a picture.",
                }),
              ),
        ),
      ),
    prepareCameraAnswer: (input) =>
      resolveInstance(registry, "generateCameraAnswer", input.modelSelection, policy).pipe(
        Effect.flatMap(
          (textGeneration) => textGeneration.prepareCameraAnswer?.(input) ?? Effect.void,
        ),
      ),
    generateBotReview: (input) =>
      resolveInstance(
        registry,
        "generateBotReview",
        input.modelSelection,
        policy,
        input.cwd,
      ).pipe(
        Effect.flatMap((textGeneration) =>
          textGeneration.generateBotReview
            ? textGeneration.generateBotReview(input)
            : Effect.fail(
                new TextGenerationError({
                  operation: "generateBotReview",
                  detail: "This provider cannot run a review bot.",
                }),
              ),
        ),
      ),
  });

export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const settings = yield* ServerSettingsService;
  return makeTextGenerationFromRegistry(
    registry,
    settings.getSettings.pipe(Effect.map((s) => s.codexSubscriptionPolicy)),
  );
});

export const layer = Layer.effect(TextGeneration, make);
