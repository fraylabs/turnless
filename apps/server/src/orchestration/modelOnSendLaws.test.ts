// @effect-diagnostics nodeBuiltinImport:off - compiler-emitted conformance fixture.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { decideOrchestrationCommand } from "./decider.ts";
import { createEmptyReadModel, projectEvent } from "./projector.ts";
import {
  guardClientTurnStartModelSelection,
  guardSavedTurnStartModelSelection,
  guardTurnStartEventModelSelection,
} from "./clientModelSelectionGuard.ts";
const now = "2026-01-01T00:00:00.000Z";
it("checks the Bend laws, native table and rejected regression mutations", () => {
  const output = execFileSync(
    "python3",
    [fileURLToPath(new URL("../../../../turnless/laws/model-on-send/check.py", import.meta.url))],
    { timeout: 600_000, encoding: "utf8" },
  );
  expect(output).toContain("Model-on-send native conformance table: 99 rows verified");
  for (const mutation of [
    "PickedSend",
    "CoreSend",
    "Execution",
    "RecoveryExecution",
    "ExistingSessionBuilder",
  ]) {
    expect(output).toContain(`Rejected regression mutation: ${mutation}`);
  }
}, 600_000);
const projectId = ProjectId.make("project-queue");
const threadId = ThreadId.make("thread-queue");

let sequence = 0;
const apply = (readModel: OrchestrationReadModel, events: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    let next = readModel;
    for (const event of events) {
      sequence += 1;
      next = yield* projectEvent(next, {
        ...(event as Omit<OrchestrationEvent, "sequence">),
        sequence,
      } as OrchestrationEvent);
    }
    return next;
  });

const seed = Effect.gen(function* () {
  return yield* apply(createEmptyReadModel(now), [
    {
      eventId: EventId.make("evt-project"),
      aggregateKind: "project",
      aggregateId: projectId,
      type: "project.created",
      occurredAt: now,
      commandId: CommandId.make("cmd-project"),
      causationEventId: null,
      correlationId: CommandId.make("cmd-project"),
      metadata: {},
      payload: {
        projectId,
        title: "Queue",
        workspaceRoot: "/tmp/queue",
        defaultModelSelection: null,
        scripts: [],
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      eventId: EventId.make("evt-thread"),
      aggregateKind: "thread",
      aggregateId: threadId,
      type: "thread.created",
      occurredAt: now,
      commandId: CommandId.make("cmd-thread"),
      causationEventId: null,
      correlationId: CommandId.make("cmd-thread"),
      metadata: {},
      payload: {
        threadId,
        projectId,
        title: "Agent",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  ]);
});

const selections: ModelSelection[] = [
  {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "max" }],
  },
  {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-5",
    options: [{ id: "effort", value: "medium" }],
  },
  {
    instanceId: ProviderInstanceId.make("codex"),
    model: "custom-model",
    options: [{ id: "effort", value: "high" }],
  },
];
const table = readFileSync(
  new URL("../../../../turnless/laws/model-on-send/table.csv", import.meta.url),
  "utf8",
)
  .trim()
  .split("\n")
  .slice(1)
  .map((line) => line.split(","));
const send = (
  hint: ModelSelection,
): Extract<OrchestrationCommand, { type: "thread.turn.start" }> => ({
  type: "thread.turn.start",
  commandId: CommandId.make("model-send"),
  threadId,
  message: {
    messageId: MessageId.make("model-message"),
    role: "user",
    text: "verify",
    attachments: [],
  },
  runtimeMode: "approval-required",
  interactionMode: "default",
  createdAt: now,
  modelSelection: hint,
});
it.layer(NodeServices.layer)("Bend model-on-send conformance", (it) => {
  it.effect(
    "all 99 emitted rows drive real guard, execution selection and metadata decisions",
    () =>
      Effect.gen(function* () {
        expect(table).toHaveLength(99);
        for (const [operation, a, b, result] of table) {
          const saved = selections[+a!]!,
            hint = selections[+b!]!,
            expected = selections[+result!]!;
          const command = send(hint);
          let actual: ModelSelection;
          if (operation === "ExistingSessionBuilder") {
            actual = guardTurnStartEventModelSelection(
              {} as { modelSelection?: ModelSelection },
              saved,
            ).modelSelection!;
          } else if (operation === "Execution" || operation === "RecoveryExecution") {
            actual = guardTurnStartEventModelSelection(
              {
                modelSelection: hint,
                ...(operation === "RecoveryExecution" ? { quotaRecovery: {} } : {}),
              },
              saved,
            ).modelSelection!;
          } else if (operation === "ExplicitSave") {
            let state = yield* seed;
            state = {
              ...state,
              threads: state.threads.map((t) => ({ ...t, modelSelection: saved })),
            };
            const decision = yield* decideOrchestrationCommand({
              readModel: state,
              command: {
                type: "thread.meta.update",
                commandId: CommandId.make("save-model"),
                threadId,
                modelSelection: hint,
                modelChangeGuard: { sourceThreadId: threadId, expectedModelSelection: saved },
              },
            });
            state = yield* apply(state, Array.isArray(decision) ? decision : [decision]);
            actual = state.threads[0]!.modelSelection;
          } else if (
            operation === "ClientSend" ||
            operation === "PickedSend" ||
            operation === "BootstrapIngress" ||
            operation === "RecoveryIngress"
          ) {
            const client = {
              ...command,
              ...(operation === "PickedSend" ? { modelSelectionPicked: true as const } : {}),
              ...(operation === "BootstrapIngress" ? { bootstrap: {} as never } : {}),
              ...(operation === "RecoveryIngress" ? { quotaRecovery: {} as never } : {}),
            };
            actual = guardClientTurnStartModelSelection(client).modelSelection ?? saved;
          } else {
            actual =
              guardSavedTurnStartModelSelection({
                ...command,
                ...(operation === "BootstrapCore" ? { bootstrap: {} as never } : {}),
                ...(operation === "RecoveryCore" ? { quotaRecovery: {} as never } : {}),
              }).modelSelection ?? saved;
          }
          expect(actual, `${operation}/${a}/${b}`).toEqual(expected);
        }
      }),
  );
  it.effect(
    "normal and busy queued sends cannot retain the Opus 5 override or mutate saved Opus 5.5",
    () =>
      Effect.gen(function* () {
        for (const busy of [false, true]) {
          let state = yield* seed;
          state = {
            ...state,
            threads: state.threads.map((t) => ({ ...t, modelSelection: selections[0]! })),
          };
          const decision = yield* decideOrchestrationCommand({
            readModel: state,
            threadBusy: busy,
            command: { ...send(selections[1]!), queueIfBusy: true },
          });
          const events = Array.isArray(decision) ? decision : [decision];
          const request = events.find(
            (e) => e.type === (busy ? "thread.message-queued" : "thread.turn-start-requested"),
          );
          expect(request).toBeDefined();
          expect(request!.payload).not.toHaveProperty("modelSelection");
          state = yield* apply(state, events);
          expect(state.threads[0]!.modelSelection).toEqual(selections[0]);
        }
      }),
  );
});
