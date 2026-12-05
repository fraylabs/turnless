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
  TurnId,
  type OrchestrationClientOrigin,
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
import { modelWritePolicy, type ModelWriter, type ModelWriteGuard } from "./modelWritePolicy.ts";
const now = "2026-01-01T00:00:00.000Z";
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
    options: [{ id: "effort", value: "max" }],
  },
  {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "high" }],
  },
  { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra", options: [] },
];
const table = readFileSync(
  new URL("../../../../turnless/laws/model-save/table.csv", import.meta.url),
  "utf8",
)
  .trim()
  .split("\n")
  .slice(1)
  .map((line) => line.split(",").map(Number));
const save = (
  proposed: ModelSelection,
  expected?: ModelSelection,
): Extract<OrchestrationCommand, { type: "thread.meta.update" }> => ({
  type: "thread.meta.update",
  threadId,
  commandId: CommandId.make("cas-save"),
  modelSelection: proposed,
  ...(expected
    ? { modelChangeGuard: { sourceThreadId: threadId, expectedModelSelection: expected } }
    : {}),
});
it("checks writer/origin Bend laws and rejects regression mutations", () => {
  const output = execFileSync(
    "python3",
    [fileURLToPath(new URL("../../../../turnless/laws/model-save/check.py", import.meta.url))],
    { timeout: 600_000, encoding: "utf8" },
  );
  expect(output).toContain("Model-save native conformance table: 792 rows verified");
  for (const mutation of [
    "MobileMetadataWrite",
    "LegacyRefused",
    "StaleExpected",
    "RecoveryStale",
    "TurnWrite",
    "QueueWrite",
    "MissingNotice",
    "CreateRefused",
  ])
    expect(output).toContain(`Rejected regression mutation: ${mutation}`);
}, 600_000);
it.layer(NodeServices.layer)("Bend model-save conformance", (it) => {
  it.effect("fresh expected selections compare option values independently of order", () =>
    Effect.gen(function* () {
      const original = yield* seed;
      const current: ModelSelection = {
        ...selections[0]!,
        options: [
          { id: "effort", value: "max" },
          { id: "fastMode", value: false },
        ],
      };
      const expected: ModelSelection = {
        ...current,
        options: [
          { value: false, id: "fastMode" },
          { value: "max", id: "effort" },
        ],
      };
      const state = {
        ...original,
        threads: original.threads.map((t) => ({ ...t, modelSelection: current })),
      };
      const event = yield* decideOrchestrationCommand({
        readModel: state,
        command: save(selections[1]!, expected),
      });
      const next = yield* apply(state, Array.isArray(event) ? event : [event]);
      expect(next.threads[0]!.modelSelection).toEqual(selections[1]);
    }),
  );

  it.effect("all 792 writer/origin/guard rows drive the real decider and projector", () =>
    Effect.gen(function* () {
      expect(table).toHaveLength(792);
      const writers: ModelWriter[] = [
        "create",
        "bootstrap",
        "metadata",
        "settings-sync",
        "admin",
        "turn",
        "queued-turn",
        "queue-drain",
        "server-turn",
        "recovery",
        "recovery",
      ];
      const guards: ModelWriteGuard[] = ["missing", "fresh", "stale"];
      const actions = ["save", "keep", "refuse"];
      for (const [w, o, g, a, b, action, note] of table) {
        const label = `${w}/${o}/${g}/${a}/${b}`;
        const origin: OrchestrationClientOrigin | undefined =
          o === 0 ? undefined : { surface: o === 1 ? "mobile" : "desktop", appVersion: "1.1.0" };
        expect(modelWritePolicy(writers[w!]!, o === 1, guards[g!]!), label).toBe(actions[action!]!);
        const original = yield* seed;
        const current = selections[Math.max(a!, 0)]!;
        const proposed = selections[b!]!;
        const expected =
          g === 0 ? undefined : g === 1 ? current : selections[(a! + 1) % selections.length]!;
        let state: OrchestrationReadModel = {
          ...original,
          threads: original.threads.map((t) => ({ ...t, modelSelection: current })),
        };
        const base = { commandId: CommandId.make(`row-${label}`), threadId };
        const turn: Extract<OrchestrationCommand, { type: "thread.turn.start" }> = {
          ...base,
          type: "thread.turn.start",
          message: {
            messageId: MessageId.make(`row-${label}`),
            role: "user",
            text: "conformance",
            attachments: [],
          },
          modelSelection: proposed,
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: now,
        };
        let command: OrchestrationCommand;
        if (w === 0 || w === 1) {
          state = { ...state, threads: [] };
          command = {
            ...base,
            type: "thread.create",
            projectId,
            title: "New",
            modelSelection: proposed,
            runtimeMode: "approval-required",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
            createdAt: now,
          };
        } else if (w === 5 || w === 6 || w === 8) {
          command = { ...turn, ...(w === 6 ? { queueIfBusy: true as const } : {}) };
        } else if (w === 7) {
          state = {
            ...state,
            threads: state.threads.map((t) => ({
              ...t,
              queuedMessages: [
                {
                  messageId: turn.message.messageId,
                  text: turn.message.text,
                  attachments: [],
                  modelSelection: proposed,
                  queuedAt: now,
                },
              ],
            })),
          };
          command = { ...base, type: "thread.queue.drain", createdAt: now };
        } else if (w === 10) {
          command = {
            ...turn,
            requireIdle: true,
            quotaRecovery: {
              expectedFailedTurnId: TurnId.make("failed-turn"),
              sourceModelSelection: expected!,
            },
          };
        } else {
          command = {
            ...save(proposed, w === 9 ? undefined : expected),
            commandId: base.commandId,
            ...(w === 9
              ? { quotaRecovery: { expectedFailedTurnId: null, sourceModelSelection: expected! } }
              : {}),
          };
        }
        const result = yield* Effect.exit(
          decideOrchestrationCommand({
            readModel: state,
            command,
            threadBusy: w === 6,
            ...(origin ? { origin } : {}),
          }),
        );
        expect(result._tag, label).toBe(action === 2 ? "Failure" : "Success");
        let next = state;
        if (result._tag === "Success") {
          const events = Array.isArray(result.value) ? result.value : [result.value];
          next = yield* apply(state, events);
          expect(
            events.filter((event) => event.type === "thread.activity-appended").length,
            label,
          ).toBe(note);
          if (note === 1) {
            const activity = events.find((event) => event.type === "thread.activity-appended");
            expect(activity?.payload).toMatchObject({
              activity: {
                kind: "thread.model-change-ignored",
                summary: expect.stringContaining("Update Turnless on the phone"),
              },
            });
          }
          expect(next.threads[0]!.modelSelection, label).toEqual(action === 0 ? proposed : current);
        } else expect(state.threads[0]!.modelSelection, label).toEqual(current);
        // Ignoring a write, or refusing a guarded write, leaves a later ordinary send legal.
        if (w === 2 || w === 3 || w === 4) {
          const later = yield* decideOrchestrationCommand({
            readModel: next,
            command: {
              ...turn,
              commandId: CommandId.make(`next-${label}`),
              message: { ...turn.message, messageId: MessageId.make(`next-${label}`) },
            },
          });
          const events = Array.isArray(later) ? later : [later];
          expect(
            events.find((e) => e.type === "thread.turn-start-requested")?.payload,
            label,
          ).not.toHaveProperty("modelSelection");
          const afterSend = yield* apply(next, events);
          expect(afterSend.threads[0]!.modelSelection, label).toEqual(
            next.threads[0]!.modelSelection,
          );
        }
      }
    }),
  );
  it.effect(
    "a second writer cannot overwrite a completed fresh save with its older expected value",
    () =>
      Effect.gen(function* () {
        const original = yield* seed;
        const before = {
          ...original,
          threads: original.threads.map((t) => ({ ...t, modelSelection: selections[0]! })),
        };
        const first = yield* decideOrchestrationCommand({
          readModel: before,
          command: save(selections[1]!, selections[0]!),
        });
        const after = yield* apply(before, Array.isArray(first) ? first : [first]);
        const stale = yield* Effect.exit(
          decideOrchestrationCommand({
            readModel: after,
            command: save(selections[2]!, selections[0]!),
          }),
        );
        expect(stale._tag).toBe("Failure");
        expect(after.threads[0]!.modelSelection).toEqual(selections[1]);
      }),
  );
});
