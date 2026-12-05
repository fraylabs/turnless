import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { decideOrchestrationCommand, MAX_THREAD_QUEUED_MESSAGES } from "./decider.ts";
import { createEmptyReadModel, projectEvent } from "./projector.ts";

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

const send = (
  id: string,
  extra?: Partial<Extract<OrchestrationCommand, { type: "thread.turn.start" }>>,
): Extract<OrchestrationCommand, { type: "thread.turn.start" }> => ({
  type: "thread.turn.start",
  commandId: CommandId.make(`cmd-${id}`),
  threadId,
  message: { messageId: MessageId.make(id), role: "user", text: `text ${id}`, attachments: [] },
  interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
  runtimeMode: "approval-required",
  createdAt: now,
  queueIfBusy: true,
  ...extra,
});

const decide = (
  readModel: OrchestrationReadModel,
  command: OrchestrationCommand,
  threadBusy = false,
) =>
  decideOrchestrationCommand({ command, readModel, threadBusy }).pipe(
    Effect.map((result) => (Array.isArray(result) ? result : [result])),
  );

const queueTwo = Effect.gen(function* () {
  let readModel = yield* seed;
  for (const id of ["first", "second"]) {
    readModel = yield* apply(readModel, yield* decide(readModel, send(id), true));
  }
  return readModel;
});

const queueOf = (readModel: OrchestrationReadModel) =>
  (readModel.threads.find((thread) => thread.id === threadId)?.queuedMessages ?? []).map(
    (entry) => `${entry.messageId}:${entry.text}`,
  );

it.layer(NodeServices.layer)("decider message queue", (it) => {
  it.effect("starts a turn on an idle thread", () =>
    Effect.gen(function* () {
      const events = yield* decide(yield* seed, send("idle"));
      expect(events.map((event) => event.type)).toEqual([
        "thread.message-sent",
        "thread.turn-start-requested",
      ]);
    }),
  );

  it.effect("queues a person's send to a busy thread, in order", () =>
    Effect.gen(function* () {
      const readModel = yield* queueTwo;
      expect(queueOf(readModel)).toEqual(["first:text first", "second:text second"]);
    }),
  );

  it.effect("never queues automatic deliveries or sends that did not ask to queue", () =>
    Effect.gen(function* () {
      const readModel = yield* seed;
      const delivery = yield* decide(readModel, send("delivery", { requireIdle: true }), true);
      expect(delivery.map((event) => event.type)).not.toContain("thread.message-queued");
      const { queueIfBusy: _queue, ...steer } = send("steer");
      const steered = yield* decide(readModel, steer, true);
      expect(steered.map((event) => event.type)).not.toContain("thread.message-queued");
    }),
  );

  it.effect("edits and cancels queued messages", () =>
    Effect.gen(function* () {
      let readModel = yield* queueTwo;
      readModel = yield* apply(
        readModel,
        yield* decide(readModel, {
          type: "thread.queue.update",
          commandId: CommandId.make("cmd-edit"),
          threadId,
          messageId: MessageId.make("second"),
          text: "edited",
          createdAt: now,
        }),
      );
      readModel = yield* apply(
        readModel,
        yield* decide(readModel, {
          type: "thread.queue.remove",
          commandId: CommandId.make("cmd-remove"),
          threadId,
          messageId: MessageId.make("first"),
          createdAt: now,
        }),
      );
      expect(queueOf(readModel)).toEqual(["second:edited"]);
    }),
  );

  it.effect("drains the head only when the thread is idle", () =>
    Effect.gen(function* () {
      const readModel = yield* queueTwo;
      const drain = {
        type: "thread.queue.drain",
        commandId: CommandId.make("cmd-drain"),
        threadId,
        createdAt: now,
      } as const;
      const busy = yield* decide(readModel, drain, true).pipe(Effect.flip);
      expect(busy._tag).toBe("OrchestrationCommandInvariantError");

      const events = yield* decide(readModel, drain);
      expect(events.map((event) => event.type)).toEqual([
        "thread.queued-message-removed",
        "thread.message-sent",
        "thread.turn-start-requested",
      ]);
      const sent = events[1];
      expect(sent?.type === "thread.message-sent" && sent.payload.text).toBe("text first");
      expect(queueOf(yield* apply(readModel, events))).toEqual(["second:text second"]);
    }),
  );

  it.effect("steers a chosen queued message now, even while busy", () =>
    Effect.gen(function* () {
      const readModel = yield* queueTwo;
      const events = yield* decide(
        readModel,
        {
          type: "thread.queue.steer",
          commandId: CommandId.make("cmd-steer"),
          threadId,
          messageId: MessageId.make("second"),
          createdAt: now,
        },
        true,
      );
      expect(events.map((event) => event.type)).toEqual([
        "thread.queued-message-removed",
        "thread.message-sent",
        "thread.turn-start-requested",
      ]);
      expect(queueOf(yield* apply(readModel, events))).toEqual(["first:text first"]);
    }),
  );

  it.effect("caps the queue", () =>
    Effect.gen(function* () {
      let readModel = yield* seed;
      for (let index = 0; index < MAX_THREAD_QUEUED_MESSAGES; index += 1) {
        readModel = yield* apply(readModel, yield* decide(readModel, send(`m${index}`), true));
      }
      const error = yield* decide(readModel, send("overflow"), true).pipe(Effect.flip);
      expect(error._tag).toBe("OrchestrationCommandInvariantError");
    }),
  );
});

it.effect.each(["interrupted", "error", "stopped"] as const)(
  "returns queued messages durably after %s",
  (status) =>
    Effect.gen(function* () {
      const model = yield* queueTwo;
      const command = {
        type: "thread.session.set" as const,
        commandId: CommandId.make(`recover-${status}`),
        threadId,
        session: {
          threadId,
          status,
          providerName: "codex",
          runtimeMode: "full-access" as const,
          activeTurnId: null,
          lastError: status === "error" ? "failed" : null,
          updatedAt: now,
        },
        createdAt: now,
      };
      const events = yield* decide(model, command);
      expect(events.map((event) => event.type)).toEqual([
        "thread.session-set",
        "thread.queued-message-removed",
        "thread.queued-message-removed",
        "thread.activity-appended",
      ]);
      const recovered = yield* apply(model, events);
      expect(queueOf(recovered)).toEqual([]);
      const activity = recovered.threads[0]?.activities.find(
        (entry) => entry.kind === "queued-messages.restored",
      );
      expect(activity?.payload).toMatchObject({
        messages: [{ text: "text first" }, { text: "text second" }],
      });
      expect((yield* decide(recovered, command)).map((event) => event.type)).toEqual([
        "thread.session-set",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);
