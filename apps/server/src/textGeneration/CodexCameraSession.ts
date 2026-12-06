// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/**
 * One Codex session kept open for camera answers.
 *
 * Starting the Codex command line and shutting it down again costs ten to thirty
 * seconds a call; the model itself answers a picture in about two. So the process is
 * started once, kept, and each picture is one fresh thread and one turn in it. The
 * session carries no tools: the built-in ones are switched off at launch, the tool
 * servers set up in the account's own folder are switched off by name, and a turn
 * that starts anything other than its own message is cut off.
 */
import { TextGenerationError } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import type * as CodexClient from "effect-codex-app-server/client";

import { withCodexAppServerClient } from "../provider/Layers/CodexProvider.ts";
import { TextGenerationAccountRefusal } from "./TextGeneration.ts";

const OPERATION = "generateCameraAnswer";

/** From the picture going to the model to its answer: past this the call has failed. */
const TURN_TIMEOUT_MS = 40_000;
/** With no picture for this long the process is ended; the next one starts it again. */
const IDLE_CLOSE_MS = 10 * 60_000;
const IDLE_CHECK_MS = 60_000;

const FEATURES_OFF = [
  "shell_tool",
  "multi_agent",
  "hooks",
  "plugins",
  "remote_plugin",
  "skill_search",
  "apps",
  "browser_use",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "computer_use",
  "image_generation",
  "in_app_browser",
  "view_image",
  "tool_suggest",
  "skill_mcp_dependency_install",
  "code_mode_host",
  "unified_exec",
  "sleep_tool",
] as const;

/** No tools, no web search, and the subscription sign-in only. */
const CAMERA_SESSION_LAUNCH_ARGS: ReadonlyArray<string> = [
  "--enable",
  "skip_host_skill_discovery",
  "-c",
  'web_search="disabled"',
  "-c",
  'forced_login_method="chatgpt"',
  ...FEATURES_OFF.flatMap((feature) => ["--disable", feature]),
];

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

/** Launch arguments that switch off the named tool servers of the account's own folder. */
function toolServersOffArgs(names: ReadonlyArray<string>): ReadonlyArray<string> {
  return names.flatMap((name) => [
    "-c",
    `mcp_servers.${BARE_KEY.test(name) ? name : JSON.stringify(name)}.enabled=false`,
  ]);
}

/** What a turn may start: its own question, its thinking and its answer. Nothing else. */
const ALLOWED_ITEM_TYPES: ReadonlySet<string> = new Set([
  "userMessage",
  "reasoning",
  "agentMessage",
]);

type TurnEnd =
  | { readonly kind: "completed" }
  | { readonly kind: "failed"; readonly message: string; readonly info: unknown }
  | { readonly kind: "stopped"; readonly status: string }
  | { readonly kind: "forbidden"; readonly itemType: string };

interface Waiter {
  text: string | undefined;
  readonly done: Deferred.Deferred<TurnEnd>;
}

interface OpenSession {
  readonly client: CodexClient.CodexAppServerClient["Service"];
  readonly scope: Scope.Closeable;
  readonly cwd: string;
  readonly threadConfig: Readonly<Record<string, unknown>>;
  readonly waiters: Map<string, Waiter>;
}

const ToolServerList = Schema.Struct({
  data: Schema.Array(Schema.Struct({ name: Schema.String })),
  nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const ThreadStarted = Schema.Struct({ thread: Schema.Struct({ id: Schema.String }) });
const decodeToolServerList = Schema.decodeUnknownEffect(ToolServerList);
const decodeThreadStarted = Schema.decodeUnknownEffect(ThreadStarted);

const sessionError = (detail: string, cause?: unknown) =>
  new TextGenerationError({
    operation: OPERATION,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

export interface CodexCameraSessionOptions {
  readonly binaryPath: string;
  readonly homePath?: string | undefined;
  readonly environment: NodeJS.ProcessEnv;
}

export interface CodexCameraTurnInput {
  readonly imagePath: string;
  readonly model: string;
  readonly effort: string;
  readonly prompt: string;
  /** JSON Schema the answer must match. */
  readonly outputSchema: unknown;
}

export const makeCodexCameraSession = Effect.fn("makeCodexCameraSession")(function* (
  options: CodexCameraSessionOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lifetime = yield* Scope.make();
  const stateLock = yield* Semaphore.make(1);
  const turnLock = yield* Semaphore.make(1);

  // Only the subscription sign-in: a key in the server's environment would bill per call.
  const environment = Object.fromEntries(
    Object.entries(options.environment).filter(
      ([key]) => !["OPENAI_API_KEY", "CODEX_API_KEY"].includes(key),
    ),
  );

  let current: OpenSession | undefined;
  let pending: Deferred.Deferred<OpenSession, TextGenerationError> | undefined;
  let lastUsedAt = 0;

  const launch = (cwd: string, extraArgs: ReadonlyArray<string>) =>
    withCodexAppServerClient({
      binaryPath: options.binaryPath,
      homePath: options.homePath,
      cwd,
      environment,
      extraArgs,
      extendEnv: false,
    }).pipe(
      Effect.map(({ client }) => client),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError((cause) => sessionError("The Codex session could not be started.", cause)),
    );

  const listToolServers = Effect.fn("CodexCameraSession.listToolServers")(function* (
    client: CodexClient.CodexAppServerClient["Service"],
  ) {
    const names: Array<string> = [];
    let cursor: string | undefined;
    do {
      const page = yield* client.raw.request("mcpServerStatus/list", cursor ? { cursor } : {}).pipe(
        Effect.flatMap(decodeToolServerList),
        Effect.mapError((cause) =>
          sessionError("The Codex session could not list its tool servers.", cause),
        ),
      );
      names.push(...page.data.map((server) => server.name));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return names;
  });

  const startThread = (session: OpenSession, model: string) =>
    session.client.raw
      .request("thread/start", {
        cwd: session.cwd,
        approvalPolicy: "never",
        sandbox: "read-only",
        ephemeral: true,
        model,
        config: session.threadConfig,
      })
      .pipe(
        Effect.flatMap(decodeThreadStarted),
        Effect.map((started) => started.thread.id),
        Effect.mapError((cause) =>
          sessionError("The Codex session could not start a thread.", cause),
        ),
      );

  const watchTurns = Effect.fn("CodexCameraSession.watchTurns")(function* (
    client: CodexClient.CodexAppServerClient["Service"],
    waiters: Map<string, Waiter>,
  ) {
    yield* client.handleServerNotification("item/started", (payload) => {
      const waiter = waiters.get(payload.threadId);
      return waiter && !ALLOWED_ITEM_TYPES.has(payload.item.type)
        ? Deferred.succeed(waiter.done, { kind: "forbidden", itemType: payload.item.type }).pipe(
            Effect.asVoid,
          )
        : Effect.void;
    });
    yield* client.handleServerNotification("item/completed", (payload) =>
      Effect.sync(() => {
        const waiter = waiters.get(payload.threadId);
        if (waiter && payload.item.type === "agentMessage") waiter.text = payload.item.text;
      }),
    );
    yield* client.handleServerNotification("turn/completed", (payload) => {
      const waiter = waiters.get(payload.threadId);
      if (!waiter) return Effect.void;
      if (waiter.text === undefined) {
        for (const item of payload.turn.items) {
          if (item.type === "agentMessage") waiter.text = item.text;
        }
      }
      const { status } = payload.turn;
      const error = "error" in payload.turn ? payload.turn.error : undefined;
      const end: TurnEnd =
        status === "completed"
          ? { kind: "completed" }
          : status === "failed"
            ? {
                kind: "failed",
                message: error?.message ?? "The turn failed.",
                info: error?.codexErrorInfo,
              }
            : { kind: "stopped", status };
      return Deferred.succeed(waiter.done, end).pipe(Effect.asVoid);
    });
  });

  /**
   * Starts the process and leaves it warm. The first process names the tool servers
   * of the account's own folder; when there are any, it is ended and the one that is
   * kept starts with each of them switched off. The first thread of a process is the
   * slow one, so it is spent here, before any picture.
   */
  const openSession = Effect.fn("CodexCameraSession.open")(function* (model: string) {
    const scope = yield* Scope.make();
    return yield* Effect.gen(function* () {
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "turnless-camera-session-" })
        .pipe(
          Effect.mapError((cause) =>
            sessionError("The Codex session folder could not be made.", cause),
          ),
        );
      const firstScope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(firstScope, Exit.void));
      const first = yield* launch(cwd, CAMERA_SESSION_LAUNCH_ARGS).pipe(Scope.provide(firstScope));
      const names = yield* listToolServers(first);
      let client = first;
      if (names.length > 0) {
        yield* Scope.close(firstScope, Exit.void);
        client = yield* launch(cwd, [...CAMERA_SESSION_LAUNCH_ARGS, ...toolServersOffArgs(names)]);
      }
      const waiters = new Map<string, Waiter>();
      yield* watchTurns(client, waiters);
      const session: OpenSession = {
        client,
        scope,
        cwd,
        threadConfig: {
          web_search: "disabled",
          ...Object.fromEntries(
            names
              .filter((name) => BARE_KEY.test(name))
              .map((name) => [`mcp_servers.${name}.enabled`, false]),
          ),
        },
        waiters,
      };
      yield* startThread(session, model);
      return session;
    }).pipe(
      Scope.provide(scope),
      Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, Exit.void))),
    );
  });

  /**
   * The open session, starting one when there is none. The start runs on its own, so
   * a caller that stops waiting does not undo it: the next caller finds it ready.
   */
  const ensureOpen = (model: string) =>
    stateLock
      .withPermits(1)(
        Effect.gen(function* (): Effect.fn.Return<Effect.Effect<OpenSession, TextGenerationError>> {
          if (current) return Effect.succeed(current);
          if (!pending) {
            const starting = yield* Deferred.make<OpenSession, TextGenerationError>();
            pending = starting;
            yield* openSession(model).pipe(
              Effect.exit,
              Effect.flatMap((exit) =>
                Effect.gen(function* () {
                  pending = undefined;
                  if (Exit.isSuccess(exit)) {
                    current = exit.value;
                    lastUsedAt = yield* Clock.currentTimeMillis;
                  }
                  yield* Deferred.done(starting, exit);
                }),
              ),
              Effect.forkIn(lifetime),
            );
          }
          return Deferred.await(pending);
        }),
      )
      .pipe(Effect.flatten);

  const closeSession = (session: OpenSession) =>
    Effect.sync(() => {
      if (current === session) current = undefined;
    }).pipe(Effect.andThen(Scope.close(session.scope, Exit.void)));

  const turn = Effect.fn("CodexCameraSession.turn")(function* (
    session: OpenSession,
    threadId: string,
    input: CodexCameraTurnInput,
  ) {
    const waiter: Waiter = { text: undefined, done: yield* Deferred.make<TurnEnd>() };
    session.waiters.set(threadId, waiter);
    const end = yield* session.client.raw
      .request("turn/start", {
        threadId,
        effort: input.effort,
        model: input.model,
        outputSchema: input.outputSchema,
        input: [
          { type: "text", text: input.prompt },
          { type: "localImage", path: input.imagePath },
        ],
      })
      .pipe(
        Effect.mapError((cause) => sessionError("The Codex session refused the picture.", cause)),
        Effect.andThen(Deferred.await(waiter.done)),
        Effect.timeoutOption(TURN_TIMEOUT_MS),
        Effect.ensuring(
          Effect.sync(() => {
            session.waiters.delete(threadId);
          }),
        ),
      );
    if (Option.isNone(end)) return yield* sessionError("Codex CLI request timed out.");
    switch (end.value.kind) {
      case "completed":
        return waiter.text ?? "";
      case "forbidden":
        return yield* sessionError(
          `The Codex session started something other than an answer: ${end.value.itemType}.`,
        );
      case "stopped":
        return yield* sessionError(`The Codex turn ended as ${end.value.status}.`);
      case "failed": {
        const refusal =
          end.value.info === "usageLimitExceeded"
            ? new TextGenerationAccountRefusal({ reason: "usage-limit", status: 429 })
            : end.value.info === "unauthorized"
              ? new TextGenerationAccountRefusal({ reason: "auth", status: 401 })
              : undefined;
        return yield* sessionError(`The Codex turn failed: ${end.value.message}`, refusal);
      }
    }
  });

  /**
   * One picture, one answer. A session that fails in any way is ended, so the next
   * picture starts clean. A kept session that turns out dead before the picture
   * reached the model is replaced once and the picture asked again.
   */
  const ask = (
    input: CodexCameraTurnInput,
    mayRetry: boolean,
  ): Effect.Effect<string, TextGenerationError> =>
    Effect.gen(function* () {
      const reused = current !== undefined;
      const session = yield* ensureOpen(input.model);
      const threadId = yield* startThread(session, input.model).pipe(
        Effect.tapError(() => closeSession(session)),
        Effect.map(Option.some),
        Effect.catch((error) =>
          reused && mayRetry ? Effect.succeed(Option.none<string>()) : Effect.fail(error),
        ),
      );
      if (Option.isNone(threadId)) return yield* ask(input, false);
      const text = yield* turn(session, threadId.value, input).pipe(
        Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : closeSession(session))),
      );
      lastUsedAt = yield* Clock.currentTimeMillis;
      return text;
    });

  const closeWhenIdle = Effect.gen(function* () {
    yield* Effect.sleep(IDLE_CHECK_MS);
    yield* turnLock.withPermits(1)(
      Effect.gen(function* () {
        const session = current;
        if (session && (yield* Clock.currentTimeMillis) - lastUsedAt >= IDLE_CLOSE_MS) {
          yield* closeSession(session);
        }
      }),
    );
  });
  yield* Effect.forever(closeWhenIdle).pipe(Effect.forkIn(lifetime));

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => (current ? closeSession(current) : Effect.void)).pipe(
      Effect.andThen(Scope.close(lifetime, Exit.void)),
    ),
  );

  return {
    /** The model's last message for this picture, as it wrote it. */
    answer: (input: CodexCameraTurnInput) => turnLock.withPermits(1)(ask(input, true)),
    /** Starts the session if there is none, so the first picture does not pay for it. */
    prepare: (model: string) => ensureOpen(model).pipe(Effect.asVoid),
  };
});
