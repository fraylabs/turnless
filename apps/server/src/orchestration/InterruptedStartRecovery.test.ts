// @effect-diagnostics nodeBuiltinImport:off - in-memory SQLite verifies the recovery query.
import { DatabaseSync } from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { expect, it } from "vite-plus/test";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import {
  latestStartCapacity,
  providerStartIsHeld,
  recoverInterruptedProviderStart,
} from "./InterruptedStartRecovery.ts";

it("preserves a resumable capacity hold, but recovers it after explicit cancellation", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE orchestration_events(sequence INTEGER, event_id TEXT, aggregate_kind TEXT,
      stream_id TEXT, event_type TEXT, command_id TEXT, payload_json TEXT);
      CREATE TABLE projection_turns(thread_id TEXT, pending_message_id TEXT, turn_id TEXT);`);
    const add = (sequence: number, id: string, type: string, payload: unknown) =>
      db
        .prepare(
          "INSERT INTO orchestration_events VALUES(?,?,'thread','t',?,'turnless-delivery:task:1',?)",
        )
        .run(sequence, id, type, JSON.stringify(payload));
    add(1, "message", "thread.message-sent", { messageId: "m", role: "user", text: "Do the work" });
    add(2, "start", "thread.turn-start-requested", { messageId: "m" });
    add(3, "wait", "thread.activity-appended", {
      activity: {
        kind: "provider.capacity.waiting",
        payload: { eventId: "start", requestId: "m" },
      },
    });
    const sql = Object.assign(
      (parts: TemplateStringsArray, ...params: string[]) =>
        Effect.sync(() => db.prepare(parts.join("?")).all(...params)),
      {
        unsafe: (query: string, params: string[]) =>
          Effect.sync(() => db.prepare(query).all(...params)),
      },
    ) as unknown as SqlClient.SqlClient;
    add(3, "missing-wait", "thread.activity-appended", {
      activity: { kind: "provider.capacity.waiting", payload: { requestId: "missing" } },
    });
    expect(
      await Effect.runPromise(
        providerStartIsHeld(ThreadId.make("t"), "missing").pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        ),
      ),
    ).toBe(false);
    const held = () =>
      Effect.runPromise(
        providerStartIsHeld(ThreadId.make("t"), "m").pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        ),
      );
    let failures = 0;
    const recover = (cutoff = 1000) =>
      Effect.runPromise(
        recoverInterruptedProviderStart(ThreadId.make("t"), cutoff).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.provideService(OrchestrationEngineService, {
            dispatch: () =>
              Effect.sync(() => {
                failures++;
                return { sequence: 5 };
              }),
          } as unknown as OrchestrationEngineService["Service"]),
          Effect.provide(NodeServices.layer),
        ),
      );
    expect(await held()).toBe(true);
    expect(await recover()).toBe(false);
    expect(failures).toBe(0);
    add(4, "stop-wait", "thread.session-stop-requested", {});
    expect(await recover(0)).toBe(true);
    failures = 0;
    add(4, "claim", "thread.activity-appended", {
      activity: { kind: "provider.capacity.claimed", payload: { requestId: "m" } },
    });
    expect(await held()).toBe(true);
    expect(await recover()).toBe(false);
    expect(failures).toBe(0);
    expect(await recover(0)).toBe(false);
    add(5, "stop", "thread.session-stop-requested", {});
    expect(await held()).toBe(false);
    expect(await recover(3)).toBe(false);
    expect(await recover()).toBe(true);
    expect(failures).toBe(1);
    add(6, "adopted", "thread.activity-appended", {
      activity: { kind: "provider.turn.input.accepted", payload: { requestId: "m" } },
    });
    expect(await recover()).toBe(false);
    expect(failures).toBe(1);
  } finally {
    db.close();
  }
});

it.each([300, 1000])(
  "bounds recovery to the latest message in a %i-turn history and never fails a start from this boot",
  async (turns) => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`CREATE TABLE orchestration_events(sequence INTEGER, event_id TEXT, aggregate_kind TEXT,
      stream_id TEXT, event_type TEXT, command_id TEXT, payload_json TEXT);
      CREATE INDEX event_stream_sequence ON orchestration_events(aggregate_kind,stream_id,sequence);
      CREATE TABLE projection_turns(thread_id TEXT, pending_message_id TEXT, turn_id TEXT);`);
      const insert = db.prepare("INSERT INTO orchestration_events VALUES(?,?,'thread','t',?,?,?)");
      for (let i = 1; i <= turns; i++) {
        const messageId = `m${i}`;
        insert.run(
          i * 3,
          `message${i}`,
          "thread.message-sent",
          `cmd${i}`,
          JSON.stringify({ messageId, role: "user", text: "Work" }),
        );
        insert.run(i * 3 + 1, `start${i}`, "thread.turn-start-requested", `cmd${i}`, "{}");
        if (i < turns)
          insert.run(
            i * 3 + 2,
            `accepted${i}`,
            "thread.activity-appended",
            `receipt${i}`,
            JSON.stringify({
              activity: { kind: "provider.turn.input.accepted", payload: { requestId: messageId } },
            }),
          );
      }
      let extracted = 0;
      db.function("json_extract", (value, path) => {
        extracted++;
        let item: unknown = JSON.parse(String(value));
        for (const key of String(path).slice(2).split("."))
          item = (item as Record<string, unknown>)?.[key];
        return item === undefined ? null : (item as string | number);
      });
      const sql = Object.assign(
        (parts: TemplateStringsArray, ...params: unknown[]) =>
          Effect.sync(() => db.prepare(parts.join("?")).all(...(params as string[]))),
        {
          unsafe: (query: string, params: unknown[]) =>
            Effect.sync(() => db.prepare(query).all(...(params as string[]))),
        },
      ) as unknown as SqlClient.SqlClient;
      const commands: { commandId: string }[] = [];
      const recover = (throughSequence: number) =>
        Effect.runPromise(
          // The explicit cutoff must fence starts queued after boot.
          recoverInterruptedProviderStart(ThreadId.make("t"), throughSequence).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.provideService(OrchestrationEngineService, {
              dispatch: (command: { commandId: string }) =>
                Effect.sync(() => {
                  commands.push(command);
                  return { sequence: 1000 };
                }),
            } as unknown as OrchestrationEngineService["Service"]),
            Effect.provide(NodeServices.layer),
          ),
        );
      expect.soft(await recover(turns * 3 - 1)).toBe(false);
      expect.soft(commands).toHaveLength(0);
      commands.length = 0;
      extracted = 0;
      expect(await recover(turns * 3 + 1)).toBe(true);
      expect.soft(extracted).toBeLessThan(50);
      expect.soft(commands[0]?.commandId).toBe(`interrupted-start:m${turns}`);
      expect(await recover(turns * 3 + 1)).toBe(true);
      expect(commands[1]?.commandId).toBe(commands[0]?.commandId);
    } finally {
      db.close();
    }
  },
);

effectIt.effect("reads a start's own latest capacity state, after its latest send", () =>
  Effect.gen(function* () {
    const db = new DatabaseSync(":memory:");
    yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
    db.exec(`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind TEXT,
      stream_id TEXT, event_type TEXT, payload_json TEXT)`);
    let sequence = 0;
    const add = (stream: string, type: string, payload: unknown) =>
      db
        .prepare("INSERT INTO orchestration_events VALUES(?,'thread',?,?,?)")
        .run(++sequence, stream, type, JSON.stringify(payload));
    const row = (kind: string, requestId: string, payload: object = {}, stream = "t") =>
      add(stream, "thread.activity-appended", {
        activity: { kind, summary: `${kind} summary`, payload: { requestId, ...payload } },
      });
    const sql = ((parts: TemplateStringsArray, ...params: string[]) =>
      Effect.sync(() =>
        db.prepare(parts.join("?")).all(...params),
      )) as unknown as SqlClient.SqlClient;
    const latest = latestStartCapacity(ThreadId.make("t"), "m").pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    add("t", "thread.message-sent", { messageId: "m" });
    row("provider.capacity.waiting", "m", { reason: "capacity-unknown" });
    // Sent again: what the earlier send met is not this start's.
    add("t", "thread.message-sent", { messageId: "m" });
    expect(yield* latest).toBeUndefined();
    row("provider.capacity.waiting", "m", {
      eventId: "start",
      reason: "no-compatible-account",
      nextCheckAt: 5,
      blocker: { kind: "signed-out", detail: "signed out", providerInstanceId: "codex" },
    });
    // Another request, another thread and another kind of activity are not its state.
    row("provider.capacity.claimed", "other");
    row("provider.capacity.claimed", "m", {}, "other-thread");
    row("provider.capacity.exhausted", "m");
    expect(yield* latest).toEqual({
      kind: "provider.capacity.waiting",
      eventId: "start",
      summary: "provider.capacity.waiting summary",
      sequence: 4,
      reason: "no-compatible-account",
      blockerKind: "signed-out",
      blockerDetail: "signed out",
      blockerAccount: "codex",
      nextCheckAt: 5,
    });
    row("provider.capacity.claimed", "m");
    expect(yield* latest).toMatchObject({ kind: "provider.capacity.claimed", sequence: 8 });
  }),
);
