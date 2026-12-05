import serverPackage from "../package.json" with { type: "json" };
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";
import {
  admitHostResource,
  HostResourceOwnershipError,
  makeResourceActor,
  resourceProcessIsAlive,
  withHostResourceTransaction,
} from "@t3tools/shared/hostResourceOwnership";
import { sameResourceActor } from "@t3tools/shared/resourceOwnership";
import type { ResourceActor } from "@t3tools/shared/resourceOwnership";

import { writeFileStringAtomically } from "./atomicWrite.ts";
import type * as ServerConfig from "./config.ts";
import { formatHostForUrl, isWildcardHost } from "./startupAccess.ts";

export const PersistedServerRuntimeState = Schema.Struct({
  version: Schema.Literal(1),
  pid: Schema.Int,
  host: Schema.optional(Schema.String),
  port: Schema.Int,
  origin: Schema.String,
  // Present when the server fronts a dev web server (VITE_DEV_SERVER_URL).
  // Dev is single-origin: browsers must pair through this URL, not `origin`.
  devUrl: Schema.optional(Schema.String),
  startedAt: Schema.String,
  owner: Schema.optional(
    Schema.Struct({ bundleId: Schema.String, dataRoot: Schema.String, generation: Schema.String }),
  ),
});
export type PersistedServerRuntimeState = typeof PersistedServerRuntimeState.Type;

export class ServerRuntimeStateError extends Schema.TaggedErrorClass<ServerRuntimeStateError>()(
  "ServerRuntimeStateError",
  {
    operation: Schema.Literals(["persist", "read", "decode", "clear"]),
    statePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.cause instanceof HostResourceOwnershipError
      ? this.cause.message
      : `Failed to ${this.operation} server runtime state at ${this.statePath}.`;
  }
}

const decodePersistedServerRuntimeState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedServerRuntimeState),
);

const runtimeOriginForConfig = (
  config: Pick<ServerConfig.ServerConfig["Service"], "host">,
  port: number,
): PersistedServerRuntimeState["origin"] => {
  const hostname =
    config.host && !isWildcardHost(config.host) ? formatHostForUrl(config.host) : "127.0.0.1";
  return `http://${hostname}:${port}`;
};

export const headlessServerIdentity = (dataRoot: string) => ({
  bundleId: serverPackage.config.headlessBundleId,
  dataRoot,
});

export const makePersistedServerRuntimeState = (input: {
  readonly config: Pick<
    ServerConfig.ServerConfig["Service"],
    "host" | "devUrl" | "baseDir" | "installIdentity"
  >;
  readonly port: number;
}): Effect.Effect<PersistedServerRuntimeState> =>
  Effect.map(DateTime.now, (now) => ({
    version: 1,
    pid: process.pid,
    ...(input.config.host ? { host: input.config.host } : {}),
    port: input.port,
    origin: runtimeOriginForConfig(input.config, input.port),
    ...(input.config.devUrl ? { devUrl: input.config.devUrl.toString() } : {}),
    startedAt: DateTime.formatIso(now),
    owner: makeResourceActor(
      input.config.installIdentity ?? headlessServerIdentity(input.config.baseDir),
    ),
  }));

class RuntimeStateIOFailure extends Error {
  readonly original: unknown;
  constructor(original: unknown) {
    super("Runtime state IO failed");
    this.original = original;
  }
}

export const persistServerRuntimeState = (input: {
  readonly path: string;
  readonly state: PersistedServerRuntimeState;
  readonly ownershipDirectory?: string;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
      Effect.runPromiseWith(context)(
        effect.pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false as const, error }),
            onSuccess: (value) => ({ ok: true as const, value }),
          }),
        ),
      ).then((result) => {
        if (!result.ok) throw new RuntimeStateIOFailure(result.error);
        return result.value;
      });
    if (!input.state.owner)
      return yield* Effect.fail(
        new ServerRuntimeStateError({
          operation: "persist",
          statePath: input.path,
          cause: new HostResourceOwnershipError("runtime-state", "missing-install-owner"),
        }),
      );
    const actor = input.state.owner;
    yield* Effect.tryPromise({
      try: () =>
        withHostResourceTransaction(
          {
            resource: "runtime-state",
            key: `runtime:${input.path}`,
            ...(input.ownershipDirectory ? { directory: input.ownershipDirectory } : {}),
          },
          async (transaction) => {
            const observed = await run(
              fs
                .exists(input.path)
                .pipe(
                  Effect.flatMap((exists) =>
                    exists
                      ? fs
                          .readFileString(input.path)
                          .pipe(Effect.map((value) => value as string | null))
                      : Effect.succeed(null),
                  ),
                ),
            );
            admitHostResource({
              resource: "runtime-state",
              operation: "acquire",
              actor,
              transaction,
              observedFingerprint: observed,
            });
            const contents = `${JSON.stringify(input.state)}\n`;
            await run(writeFileStringAtomically({ filePath: input.path, contents }));
            transaction.write({
              version: 1,
              resource: "runtime-state",
              owner: actor,
              pid: input.state.pid,
              fingerprint: contents,
            });
            transaction.audit("persist", actor, { pid: input.state.pid, port: input.state.port });
          },
        ),
      catch: (cause) =>
        new ServerRuntimeStateError({
          operation: "persist",
          statePath: input.path,
          cause: cause instanceof RuntimeStateIOFailure ? cause.original : cause,
        }),
    });
  }).pipe(Effect.uninterruptible);

/** Pair may act for a running install only from its claimed discovery file.
 * A copied profile's owner/PID fields confer no delegated authority. */
export const verifyPersistedServerRuntimeOwner = (input: {
  readonly path: string;
  readonly state: PersistedServerRuntimeState;
  readonly ownershipDirectory?: string;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const owner = input.state.owner;
    if (!owner)
      return yield* Effect.fail(
        new HostResourceOwnershipError("runtime-state", "missing-install-owner"),
      );
    const realFile = yield* fs.realPath(input.path);
    const relative = path.relative(owner.dataRoot, realFile);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      return yield* Effect.fail(
        new HostResourceOwnershipError("runtime-state", "copied-runtime-owner"),
      );
    const contents = yield* fs.readFileString(input.path);
    return yield* Effect.tryPromise({
      try: () =>
        withHostResourceTransaction(
          {
            resource: "runtime-state",
            key: `runtime:${input.path}`,
            ...(input.ownershipDirectory ? { directory: input.ownershipDirectory } : {}),
          },
          async (tx) => {
            if (
              !tx.current ||
              !sameResourceActor(tx.current.owner, owner) ||
              tx.current.pid !== input.state.pid ||
              tx.current.fingerprint !== contents ||
              contents !== `${JSON.stringify(input.state)}\n` ||
              !resourceProcessIsAlive(input.state.pid)
            )
              throw new HostResourceOwnershipError("runtime-state", "unverified-runtime-owner");
            return { actor: owner, pid: input.state.pid };
          },
        ),
      catch: (cause) =>
        cause instanceof HostResourceOwnershipError
          ? cause
          : new HostResourceOwnershipError("runtime-state", "unverified-runtime-owner"),
    });
  });

export const clearPersistedServerRuntimeState = (
  path: string,
  expectedOwner: ResourceActor,
  ownershipDirectory?: string,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const context = yield* Effect.context<FileSystem.FileSystem>();
    const run = Effect.runPromiseWith(context);
    yield* Effect.tryPromise({
      try: () =>
        withHostResourceTransaction(
          {
            resource: "runtime-state",
            key: `runtime:${path}`,
            ...(ownershipDirectory ? { directory: ownershipDirectory } : {}),
          },
          async (transaction) => {
            const observed = await run(
              fs
                .exists(path)
                .pipe(
                  Effect.flatMap((exists) =>
                    exists
                      ? fs.readFileString(path).pipe(Effect.map((value) => value as string | null))
                      : Effect.succeed(null),
                  ),
                ),
            );
            if (observed === null && !transaction.current) return;
            admitHostResource({
              resource: "runtime-state",
              operation: "remove",
              actor: expectedOwner,
              transaction,
              observedFingerprint: observed,
            });
            await run(fs.remove(path, { force: true }));
            transaction.remove();
            transaction.audit("clear", expectedOwner, {});
          },
        ),
      catch: (cause) => new ServerRuntimeStateError({ operation: "clear", statePath: path, cause }),
    }).pipe(
      Effect.catchTags({
        ServerRuntimeStateError: (error) =>
          Effect.logWarning(error.message).pipe(
            Effect.annotateLogs({
              operation: error.operation,
              statePath: error.statePath,
              cause: error,
            }),
          ),
      }),
    );
  }).pipe(Effect.uninterruptible);

/**
 * Report whether the pid recorded in a persisted runtime state is still
 * running. Signal 0 delivers nothing; it only reports whether the pid exists.
 * EPERM means it exists but belongs to another user, which still counts as
 * alive.
 */
export const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

export const readPersistedServerRuntimeState = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const raw = yield* fs.readFileString(path).pipe(
      Effect.matchEffect({
        onFailure: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<string>())
            : Effect.fail(
                new ServerRuntimeStateError({
                  operation: "read",
                  statePath: path,
                  cause,
                }),
              ),
        onSuccess: (contents) => Effect.succeed(Option.some(contents)),
      }),
    );
    if (Option.isNone(raw)) {
      return Option.none<PersistedServerRuntimeState>();
    }

    const trimmed = raw.value.trim();
    if (trimmed.length === 0) {
      return Option.none<PersistedServerRuntimeState>();
    }

    return yield* decodePersistedServerRuntimeState(trimmed).pipe(
      Effect.map(Option.some),
      Effect.mapError(
        (cause) =>
          new ServerRuntimeStateError({
            operation: "decode",
            statePath: path,
            cause,
          }),
      ),
    );
  }).pipe(
    Effect.catchTags({
      ServerRuntimeStateError: (error) =>
        Effect.logWarning(error.message).pipe(
          Effect.annotateLogs({
            operation: error.operation,
            statePath: error.statePath,
            cause: error,
          }),
          Effect.as(Option.none<PersistedServerRuntimeState>()),
        ),
    }),
  );
