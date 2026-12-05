// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import {
  type ChatAttachment,
  CommandId,
  EventId,
  MessageId,
  OrchestrationCommand,
  type OrchestrationMessage,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { isProjectProviderInstanceAllowed } from "../orchestration/ProjectProviderPolicy.ts";
import { isSessionBusy } from "../orchestration/IdleOnlyStart.ts";
import { ProviderRegistry } from "./Services/ProviderRegistry.ts";
import {
  capacityWaitKey,
  projectPool,
  selectPooledModel,
  type CapacityWait,
} from "./accountPool.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import { heldSeat } from "../coordination/heldSeat.ts";
import { accountCooldowns } from "./capacityWait.ts";
import { classifyQuotaEvidence, encodeQuotaEvidence } from "../turnless/QuotaEvidence.ts";

const decodeIntent = Schema.decodeUnknownEffect(
  Schema.Struct({ commandId: Schema.String, command: OrchestrationCommand }),
);

/** How long an account that refused a turn stays out of admission for other threads. */
const REJECTION_COOLDOWN_MS = 120_000;

const RESUME_TEXT =
  "Account capacity is available. Resume the same work, model and reasoning. Reconcile uncertain operations against receipts before retrying.";

/** A Claude turn refused before the CLI ran leaves the message out of the
 * transcript, so the next account would resume without it. Send it again. */
function heldClaudeMessage(
  driver: string,
  message: OrchestrationMessage | undefined,
): { readonly text: string; readonly attachments: readonly ChatAttachment[] } | undefined {
  if (driver !== "claudeAgent" || message?.role !== "user") return undefined;
  // A failed recovery already carries the held message.
  if (String(message.id).startsWith("pool-quota:"))
    return { text: message.text, attachments: message.attachments ?? [] };
  return {
    text: `${RESUME_TEXT}\n\nYour last message got no reply because the account ran out of usage. Here it is again:\n\n${message.text}`,
    attachments: message.attachments ?? [],
  };
}

/** Native event-driven recovery. The existing command admission owns the final
 * exact failed-turn, Stop, idle, model, account-policy and continuation checks.
 * Command receipts are durable; there is no second scheduler or send journal. */
export const reconcilePooledQuota = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const query = yield* ProjectionSnapshotQuery;
  const registry = yield* ProviderRegistry;
  const settings = yield* (yield* ServerSettingsService).getSettings;
  const shell = yield* query.getShellSnapshot();
  const providers = yield* registry.getProviders;
  const now = yield* DateTime.now;
  const nowMs = DateTime.toEpochMillis(now);
  const blockedUntil = yield* accountCooldowns;
  const waits: (Pick<CapacityWait, "reason" | "accounts" | "nextCheckAt"> & {
    readonly key: string;
  })[] = [];
  // A recently rejected account cannot immediately be chosen from an old
  // positive snapshot by another thread. After the cooldown, unknown usage
  // can start while a fresh probe runs in the background.
  for (const thread of shell.threads) {
    const session = thread.session;
    if (
      session?.providerInstanceId &&
      session.lastError &&
      thread.latestTurn?.state === "error" &&
      session.updatedAt >= thread.latestTurn.requestedAt &&
      classifyQuotaEvidence(
        [],
        encodeQuotaEvidence({ provider: session.providerName ?? "", message: session.lastError }),
      ) === 1
    ) {
      const until = Date.parse(session.updatedAt) + REJECTION_COOLDOWN_MS;
      blockedUntil.set(
        session.providerInstanceId,
        Math.max(blockedUntil.get(session.providerInstanceId) ?? 0, until),
      );
    }
  }
  const root = (yield* HostProcessEnvironment).TURNLESS_EXPERIMENT_ROOT;
  for (const thread of shell.threads) {
    const failed = thread.latestTurn;
    if (
      heldSeat(root, thread.id) ||
      !failed ||
      failed.state !== "error" ||
      isSessionBusy(thread.session)
    )
      continue;
    const source = providers.find((p) => p.instanceId === thread.modelSelection.instanceId);
    // The guarded quota admission covers Codex and pooled Claude accounts. Never
    // bypass it to substitute a different provider or unverified continuation.
    if (source?.driver !== "codex" && source?.driver !== "claudeAgent") continue;
    const project = shell.projects.find((p) => p.id === thread.projectId);
    if (!project || !isProjectProviderInstanceAllowed(project, source.instanceId)) continue;
    const detail = yield* query.getThreadDetailSnapshot(thread.id, { turnLimit: 1 });
    if (Option.isNone(detail)) continue;
    const evidence = detail.value.turns?.find((turn) => turn.turnId === failed.turnId);
    if (evidence === undefined || evidence.stopRequested === 1) continue;
    // A usage limit or a signed-out account ends the turn without finishing its
    // work; both move it to another ready account in the pool.
    const cause =
      evidence.quotaFailure === 1
        ? ("usage-limit" as const)
        : evidence.signInFailure === 1
          ? ("signed-out" as const)
          : undefined;
    if (cause === undefined) continue;
    const failedAccount = thread.session?.providerInstanceId ?? source.instanceId;
    const failedAt = Date.parse(failed.completedAt ?? failed.requestedAt);
    const until = failedAt + REJECTION_COOLDOWN_MS;
    yield* engine.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make(`server:pool-exhausted:${failed.turnId}`),
      threadId: thread.id,
      createdAt: DateTime.formatIso(now),
      activity: {
        id: EventId.make(`pool-exhausted:${failed.turnId}`),
        kind: "provider.capacity.exhausted",
        tone: "info",
        summary: cause === "signed-out" ? "Account signed out" : "Account capacity exhausted",
        turnId: failed.turnId,
        createdAt: DateTime.formatIso(now),
        payload: { accountId: failedAccount, until, cause },
      },
    });
    blockedUntil.set(failedAccount, Math.max(blockedUntil.get(failedAccount) ?? 0, until));
    // The account that refused the sign-in counts as signed out until the
    // registry checks it again after the failure; the wait re-probes it, so an
    // account a person signs in again takes the work back.
    const recoveryProviders =
      cause === "signed-out"
        ? providers.map((p) =>
            p.instanceId === failedAccount && !(Date.parse(p.checkedAt) > failedAt)
              ? { ...p, auth: { ...p.auth, status: "unauthenticated" as const } }
              : p,
          )
        : providers;
    const choice = selectPooledModel({
      providers: recoveryProviders,
      selection: thread.modelSelection,
      ...projectPool(project, settings),
      now: nowMs,
      hasHistory: true,
      cwd: thread.worktreePath ?? project.workspaceRoot,
      blockedUntil,
      rejected: { instanceId: failedAccount, at: failedAt },
    });
    if (choice.kind === "unmanaged") continue;
    if (choice.kind === "waiting") {
      waits.push({
        key: failed.turnId,
        reason: choice.reason,
        accounts:
          cause === "signed-out" && !choice.accounts.includes(failedAccount)
            ? [...choice.accounts, failedAccount]
            : choice.accounts,
        nextCheckAt: choice.nextCheckAt,
      });
      // A recovery already sent for this failure is starting on another
      // account; its session is briefly idle before the turn begins.
      const recovering = detail.value.thread.messages.some((m) =>
        String(m.id).startsWith(`pool-quota:${failed.turnId}:`),
      );
      if (recovering) continue;
      const blocker =
        cause === "signed-out"
          ? { kind: "signed-out" as const, providerInstanceId: failedAccount }
          : choice.blocker;
      const waitKey = `${failed.turnId}:${capacityWaitKey({
        reason: choice.reason,
        blocker,
        nextCheckAt: choice.nextCheckAt,
      })}`;
      yield* engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(`server:pool-quota-wait:${waitKey}`),
        threadId: thread.id,
        createdAt: DateTime.formatIso(now),
        activity: {
          id: EventId.make(`pool-quota-wait:${waitKey}`),
          kind: "provider.capacity.waiting",
          tone: "info",
          // The reset time rides in the payload; clients show it in their own time zone.
          summary:
            choice.reason === "capacity-unknown"
              ? "Work preserved; choosing an account with capacity..."
              : cause === "signed-out"
                ? "Work preserved; the account is signed out"
                : choice.reason === "no-compatible-account"
                  ? "Work preserved; no compatible account is available"
                  : "Work preserved; waiting for subscription quota",
          turnId: failed.turnId,
          createdAt: DateTime.formatIso(now),
          payload: {
            reason: choice.reason,
            nextCheckAt: choice.nextCheckAt,
            ...(blocker ? { blocker } : {}),
            failedTurnId: failed.turnId,
            // Why the turn stopped, for the seat's notice.
            cause,
          },
        },
      });
      continue;
    }
    const key = `pool-quota:${failed.turnId}:${choice.selection.instanceId}`;
    const held = heldClaudeMessage(
      source.driver,
      detail.value.thread.messages.find((m) => m.id === evidence.userMessageId),
    );
    const prior = detail.value.thread.activities.find(
      (activity) => activity.id === `intent:${key}`,
    );
    const command = prior
      ? (yield* decodeIntent(prior.payload)).command
      : ({
          type: "thread.turn.start",
          commandId: CommandId.make(key),
          threadId: thread.id,
          requireIdle: true,
          quotaRecovery: {
            expectedFailedTurnId: failed.turnId,
            sourceModelSelection: thread.modelSelection,
          },
          modelSelection: choice.selection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: DateTime.formatIso(now),
          message: {
            messageId: MessageId.make(key),
            role: "user",
            attachments: held?.attachments ?? [],
            text: held?.text ?? RESUME_TEXT,
          },
        } satisfies OrchestrationCommand);
    if (!prior) {
      yield* engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(`server:intent:${key}`),
        threadId: thread.id,
        createdAt: DateTime.formatIso(now),
        activity: {
          id: EventId.make(`intent:${key}`),
          kind: "provider.capacity.recovery.intent",
          tone: "info",
          summary: "Account recovery prepared",
          turnId: failed.turnId,
          createdAt: DateTime.formatIso(now),
          payload: { commandId: key, command },
        },
      });
    }
    yield* engine
      .dispatch(command)
      .pipe(Effect.catchTag("OrchestrationQuotaRecoveryRejectedError", () => Effect.void));
  }
  return waits;
});
