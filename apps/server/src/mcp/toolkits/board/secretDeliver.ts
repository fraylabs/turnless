// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off globalDate:off - The local shell and delivery quota use host time.
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ServerConfig } from "../../../config.ts";
import { withSecretNotice } from "../../../turnless/deliveredSecretNotices.ts";
import {
  DeliveredSecretStore,
  describeSecret,
  runSecretCommand,
  secretDeliveryId,
  SecretStoreFull,
  type DeliveredSecretMeta,
  type SecretFailureCode,
  type SecretShape,
} from "../../../turnless/secretDelivery.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import { secretShellRestriction } from "../../McpProviderSession.ts";
import { ProjectBoardService, type ProjectBoardScope } from "../../ProjectBoardService.ts";
import { readRoster } from "../../../../../../turnless/modules/coordination/roster.mjs";

type SecretRequest =
  | {
      readonly command: "secret.deliver";
      readonly run: string;
      readonly label: string;
      readonly key: string;
    }
  | { readonly command: "secret.shape"; readonly run: string };

type Command = SecretRequest["command"];
type Outcome =
  | {
      readonly delivered: true;
      readonly length: number;
      readonly shape: SecretShape["shape"];
      readonly inbox: boolean;
    }
  | SecretShape
  | {
      readonly delivered?: false;
      readonly error: SecretFailureCode | "runtime_restricted";
      readonly reason?: string;
    };

const refusal = (
  command: Command,
  error: SecretFailureCode | "runtime_restricted",
  reason?: string,
): Outcome => ({
  ...(command === "secret.deliver" ? { delivered: false } : {}),
  error,
  ...(reason === undefined ? {} : { reason }),
});

const HOUR_MS = 60 * 60 * 1000;
const limits = { "secret.deliver": 30, "secret.shape": 40 } as const;
type Quota = { readonly completed: number[]; pending: number };
const quotas = new Map<string, Record<Command, Quota>>();
const delivering = new Set<string>();

function admit(seat: string, command: Command): ((success: boolean) => void) | undefined {
  const oldest = Date.now() - HOUR_MS;
  for (const [id, group] of quotas) {
    for (const bucket of Object.values(group))
      while (bucket.completed[0] !== undefined && bucket.completed[0] <= oldest)
        bucket.completed.shift();
    if (
      Object.values(group).every(
        ({ pending, completed }) => pending === 0 && completed.length === 0,
      )
    )
      quotas.delete(id);
  }
  const group = quotas.get(seat) ?? {
    "secret.deliver": { completed: [], pending: 0 },
    "secret.shape": { completed: [], pending: 0 },
  };
  const bucket = group[command];
  if (
    bucket.completed.length + bucket.pending >= limits[command] ||
    group["secret.deliver"].pending + group["secret.shape"].pending >= 4
  )
    return undefined;
  quotas.set(seat, group);
  bucket.pending += 1;
  return (success) => {
    bucket.pending -= 1;
    if (success) bucket.completed.push(Date.now());
  };
}

const notice = Effect.fn("turnless.secret.notice")(function* (
  scope: ProjectBoardScope,
  store: DeliveredSecretStore,
  meta: DeliveredSecretMeta,
) {
  const board = yield* ProjectBoardService;
  const id = `secret-${meta.id}`;
  const inbox = yield* withSecretNotice(
    meta.id,
    Effect.gen(function* () {
      const closed = yield* Effect.try(() => store.closed(meta.id)).pipe(Effect.result);
      if (closed._tag === "Failure" || closed.success) return false;
      const todo = yield* board
        .execute(scope, {
          command: "todo.create",
          key: id,
          id,
          title: `A secret is waiting: ${meta.label}`,
          ask: `Open Delivered secrets at the top of your Inbox to read the secret (${meta.length} characters).`,
          kind: "action",
          userOnly: true,
          where: "Delivered secrets, at the top of the Inbox",
        })
        .pipe(Effect.option);
      return Option.isSome(todo);
    }),
    false,
  );
  return {
    delivered: true as const,
    length: meta.length,
    shape: meta.shape,
    inbox,
  };
});

const execute = (scope: ProjectBoardScope, request: SecretRequest) =>
  Effect.gen(function* () {
    const command = request.command;
    const invocation = yield* McpInvocationContext;
    if (invocation.agentRunThreadId !== undefined)
      return refusal(command, "runtime_restricted", "Agent runs cannot use secret hand-over.");

    const restriction = secretShellRestriction(invocation.threadId, invocation.providerSessionId);
    if (restriction !== null) return refusal(command, "runtime_restricted", restriction);

    const board = yield* ProjectBoardService;
    const seat = yield* board.roster(scope, (store, principal) =>
      readRoster(
        store,
        principal.projectId,
        principal.rosterThreads,
        principal.attachedProjectIds,
      ).members.find(({ id }) => id === invocation.threadId),
    );
    if (seat === undefined)
      return refusal(
        command,
        "runtime_restricted",
        "Secret hand-over requires an active roster seat.",
      );

    const config = yield* Effect.serviceOption(ServerConfig);
    const store = Option.isSome(config)
      ? new DeliveredSecretStore(config.value.secretsDir, yield* HostProcessPlatform)
      : undefined;
    const id =
      request.command === "secret.deliver" ? secretDeliveryId(seat.id, request.key) : undefined;
    if (id !== undefined) {
      if (!store) return refusal(command, "store_failed");
      const existing = yield* Effect.try(() => ({
        active: store.find(id),
        closed: store.closed(id),
        full: store.isFull(),
      })).pipe(Effect.result);
      if (existing._tag === "Failure") return refusal(command, "store_failed");
      if (existing.success.closed) {
        const { length, shape } = existing.success.closed;
        return { delivered: true as const, length, shape, inbox: false };
      }
      if (existing.success.active) {
        return existing.success.active.unreadable
          ? refusal(command, "store_failed")
          : yield* notice(scope, store, existing.success.active);
      }
      if (existing.success.full) return refusal(command, "store_full");
      if (delivering.has(id)) return refusal(command, "rate_limited");
      const prepared = yield* Effect.try(() => store.prepareWrite()).pipe(Effect.result);
      if (prepared._tag === "Failure") return refusal(command, "store_failed");
    }

    // The credential may have been revoked or replaced while resolving the seat.
    const liveRestriction = secretShellRestriction(
      invocation.threadId,
      invocation.providerSessionId,
    );
    if (liveRestriction !== null) return refusal(command, "runtime_restricted", liveRestriction);
    const release = admit(seat.id, command);
    if (!release) return refusal(command, "rate_limited");
    if (id !== undefined) delivering.add(id);
    let success = false;
    try {
      const run = yield* Effect.promise(() => runSecretCommand(request.run));
      if (!run.ok)
        return refusal(
          command,
          run.code,
          run.code === "not_text"
            ? "Command output must be UTF-8 text. Encode binary output as base64."
            : undefined,
        );
      try {
        if (request.command === "secret.shape") {
          success = true;
          return describeSecret(run.value);
        }
        if (run.value.length >= 4 && Buffer.from(request.label).includes(run.value))
          return refusal(command, "label_contains_value");

        if (!store || !id) return refusal(command, "store_failed");
        const stored = yield* Effect.try({
          try: () =>
            store.add({
              id,
              projectId: scope.projectId,
              label: request.label,
              from: seat.title.slice(0, 80),
              value: run.value,
            }),
          catch: (error) =>
            error instanceof SecretStoreFull ? ("store_full" as const) : ("store_failed" as const),
        }).pipe(Effect.result);
        if (stored._tag === "Failure") return refusal(command, stored.failure);
        success = true;
        run.value.fill(0);
        return yield* notice(scope, store, stored.success);
      } finally {
        run.value.fill(0);
      }
    } finally {
      if (id !== undefined) delivering.delete(id);
      release(success);
    }
  });

export const secretCommand = (scope: ProjectBoardScope, request: SecretRequest) =>
  Effect.uninterruptible(
    execute(scope, request).pipe(
      Effect.tap((result) =>
        Effect.annotateCurrentSpan(
          "outcome",
          "error" in result
            ? result.error
            : request.command === "secret.deliver"
              ? "delivered"
              : "measured",
        ),
      ),
      Effect.withSpan(`turnless.${request.command}`),
    ),
  );
