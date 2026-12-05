// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - the item test exercises a real Board SQLite file.
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { installCoordinationSource } from "../../../../turnless/modules/coordination/source-schema.mjs";
import { installRosterSchema } from "../../../../turnless/modules/coordination/roster.mjs";
import {
  bindTaskMembers,
  installTaskSchema,
  setTaskProjectEnabled,
} from "../../../../turnless/modules/coordination/tasks.mjs";
import { executeCommand } from "../../../../turnless/modules/coordination/commands.mjs";
import {
  doneAgentRun,
  endAgentRun,
  recordAgentRun,
} from "../../../../turnless/modules/coordination/ephemeral-workers.mjs";
import { linkWork } from "../../../../turnless/modules/coordination/issues.mjs";
import type { BoardFacts } from "./humanSnapshot.ts";
import { ServerRuntimeStartup } from "../serverRuntimeStartup.ts";
import { BoardViewFailure, BoardViewService } from "../board/BoardViewService.ts";
import * as MeetingLinkRelay from "../coordination/MeetingLinkRelay.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  HUMAN_EVENTS_INTERVAL,
  TurnlessHumanService,
  humanContextEpoch,
  make,
} from "./HumanSnapshotService.ts";

const { remoteStatus } = vi.hoisted(() => ({
  remoteStatus: vi.fn((): "login" | "api" => "login"),
}));
vi.mock(import("../coordination/BoatAvailability.ts"), async (original) => ({
  ...(await original()),
  refreshBoatAvailability: async () => ({
    available: false,
    reason: "Remote service unavailable in this fixture",
    failedCheck: remoteStatus(),
  }),
}));

// Snapshot projection tests do not depend on cron schedule parsing.
vi.mock("../../../../turnless/modules/coordination/schedules.mjs", () => ({
  activeScheduleRuns: () => [],
  releaseDueSchedules: () => Promise.resolve(),
}));

const emptyShells = Effect.succeed({
  snapshotSequence: 0,
  projects: [],
  threads: [],
  updatedAt: "2026-10-01T00:00:00.000Z",
});

/** A service over stub Board and projection reads; `readBoard` decides what each read sees. */
const serviceWith = (humanRead: (use: unknown) => Effect.Effect<unknown, BoardViewFailure>) =>
  Layer.effect(TurnlessHumanService, make).pipe(
    Layer.provide(Layer.succeed(BoardViewService, { humanRead } as never)),
    Layer.provide(
      Layer.succeed(ProjectionSnapshotQuery, {
        getShellSnapshot: () => emptyShells,
        getArchivedShellSnapshot: () => emptyShells,
      } as never),
    ),
  );

describe("humanContextEpoch", () => {
  const session = {
    sessionId: "s1",
    subject: "owner",
    scopes: ["orchestration:read", "orchestration:operate"],
    expiresAt: undefined,
  } as never;
  it("changes when the session, its scopes or its expiry change", () => {
    const base = humanContextEpoch(session);
    expect(humanContextEpoch({ ...(session as object), sessionId: "s2" } as never)).not.toBe(base);
    expect(
      humanContextEpoch({ ...(session as object), scopes: ["orchestration:read"] } as never),
    ).not.toBe(base);
    expect(
      humanContextEpoch({
        ...(session as object),
        expiresAt: DateTime.makeUnsafe("2026-10-02T00:00:00.000Z"),
      } as never),
    ).not.toBe(base);
    expect(
      humanContextEpoch({
        ...(session as object),
        scopes: ["orchestration:operate", "orchestration:read"],
      } as never),
    ).toBe(base);
  });
});

describe("TurnlessHumanService.snapshot", () => {
  it.effect("reads the Board once for one complete snapshot", () => {
    let boardReads = 0;
    return Effect.gen(function* () {
      const human = yield* TurnlessHumanService;
      yield* human.snapshot("e1");
      expect(boardReads).toBe(1);
    }).pipe(
      Effect.provide(
        serviceWith(() => {
          boardReads += 1;
          return Effect.succeed({ projects: [], runtimeStatus: { state: "running" } });
        }),
      ),
    );
  });

  it.live.each([
    { state: "login" as const, tools: ["Board"] },
    { state: "api" as const, tools: ["Board", "computer use"] },
  ])("#187 permissions retain computer use only for a signed-in outage ($state)", ({ state, tools }) =>
    Effect.acquireUseRelease(
      Effect.sync(() => remoteStatus.mockReturnValue(state)),
      () => Effect.gen(function* () {
        const human = yield* TurnlessHumanService;
        yield* human.snapshot(state);
        // Permission sources refresh behind the initial snapshot.
        yield* Effect.sleep("20 millis");
        const snapshot = yield* human.snapshot(state);
        expect(snapshot.status).toBe("ready");
        if (snapshot.status === "ready") {
          expect(snapshot.agents.map((agent) => agent.tools)).toEqual([tools]);
        }
      }),
      () => Effect.sync(() => { remoteStatus.mockReset(); }),
    ).pipe(
      Effect.provide(serviceWith(() => Effect.succeed({
        projects: [{
          projectId: "fixture-project",
          title: "Fixture project",
          value: {
            facts: {
              value: {
                members: [{
                  threadId: `fixture-seat-${state}`,
                  projectId: "fixture-project",
                  name: "Fixture seat",
                  role: null,
                  reportsTo: null,
                  off: false,
                }],
                tasks: [],
                queueOrder: new Map(),
                incidents: [],
                latestSummary: null,
              } satisfies BoardFacts,
            },
            integrations: { value: [] },
            schedules: { value: [] },
          },
        }],
        runtimeStatus: { state: "running" },
      }))),
    ),
  );

  it.effect("coalesces overlapping summary reads for the same authenticated context", () => {
    let boardReads = 0;
    let gate: Deferred.Deferred<void> | undefined;
    return Effect.gen(function* () {
      gate = yield* Deferred.make<void>();
      const human = yield* TurnlessHumanService;
      const first = yield* human.snapshot("e1", "summary").pipe(Effect.forkChild);
      const second = yield* human.snapshot("e1", "summary").pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      expect(boardReads).toBe(1);
      yield* Deferred.succeed(gate, undefined);
      const results = yield* Effect.all([Fiber.join(first), Fiber.join(second)]);
      expect(results[0]).toEqual(results[1]);
      expect(boardReads).toBe(1);
    }).pipe(
      Effect.provide(
        serviceWith(() => {
          boardReads += 1;
          // Hold the read open so the second request must join the first rather
          // than benefiting from the post-completion TTL.
          return (gate ? Deferred.await(gate) : Effect.void).pipe(
            Effect.as({ projects: [], runtimeStatus: { state: "running" } }),
          );
        }),
      ),
    );
  });

  it.effect(
    "health is Delivering or the first problem with its Fix, and counters stay out of revisions",
    () =>
      Effect.gen(function* () {
        const status = {
          state: "delivering" as "delivering" | "problem" | "off",
          problems: [] as Array<{ cause: string; fix: { id: string; label: string } | null }>,
          heartbeat: 0,
        };
        const read = make.pipe(
          Effect.provideService(ServerRuntimeStartup, {
            getDeliveryStatus: Effect.sync(() => ({ ...status })),
          } as unknown as ServerRuntimeStartup["Service"]),
          Effect.flatMap((human) => human.snapshot("e1")),
        );
        const first = yield* read;
        expect(first).toMatchObject({
          status: "ready",
          health: { summary: "Delivering", problem: false, known: true, fix: null },
        });
        status.heartbeat = 900;
        expect(yield* read).toMatchObject({
          revision: first.status === "ready" ? first.revision : "invalid",
        });
        Object.assign(status, {
          state: "problem",
          problems: [
            {
              cause: "Example Builder has work waiting but its last turn never finished",
              fix: { id: "stop:t", label: "Stop the stuck turn" },
            },
            { cause: "Second", fix: null },
          ],
        });
        expect(yield* read).toMatchObject({
          health: {
            summary:
              "Problem: Example Builder has work waiting but its last turn never finished (and 1 more)",
            problem: true,
            known: true,
            fix: { id: "stop:t", label: "Stop the stuck turn" },
          },
        });
        const absent = yield* make.pipe(Effect.flatMap((human) => human.snapshot("e1")));
        expect(absent).toMatchObject({
          status: "ready",
          health: { summary: "Delivery is off.", problem: false, known: true },
        });
      }).pipe(
        Effect.provideService(BoardViewService, {
          humanRead: () =>
            Effect.succeed({
              projects: [{ projectId: "p", title: "Product", cause: new Error("unreadable") }],
              runtimeStatus: { state: "running" },
            }),
        } as never),
        Effect.provideService(ProjectionSnapshotQuery, {
          getShellSnapshot: () => emptyShells,
          getArchivedShellSnapshot: () => emptyShells,
        } as never),
      ),
  );

  it.effect("is unavailable, never empty, when Turnless isn't set up", () =>
    Effect.gen(function* () {
      const human = yield* TurnlessHumanService;
      expect(yield* human.snapshot("e1")).toEqual({
        status: "unavailable",
        context: { epoch: "e1" },
        reason: "Turnless isn't set up for this environment.",
      });
    }).pipe(
      Effect.provide(
        serviceWith(() => Effect.fail(new BoardViewFailure({ reason: "not_configured" }))),
      ),
    ),
  );

  it.effect("turns an unexpected read failure into unavailable rather than failing", () =>
    Effect.gen(function* () {
      const human = yield* TurnlessHumanService;
      const result = yield* human.snapshot("e1");
      expect(result.status).toBe("unavailable");
    }).pipe(Effect.provide(serviceWith(() => Effect.die(new Error("disk gone"))))),
  );

  it.effect("reads through the Board's read-only path and keeps unreadable projects visible", () =>
    Effect.gen(function* () {
      const human = yield* TurnlessHumanService;
      const result = yield* human.snapshot("e1");
      expect(result.status).toBe("ready");
      if (result.status !== "ready") return;
      expect(result.projects).toMatchObject([
        { projectId: "p", name: "Product", unavailable: "This project's Board couldn't be read." },
      ]);
      expect(result.agents).toEqual([]);
    }).pipe(
      Effect.provide(
        serviceWith(() =>
          Effect.succeed({
            projects: [{ projectId: "p", title: "Product", cause: new Error("locked") }],
          }),
        ),
      ),
    ),
  );
});

describe("TurnlessHumanService.events", () => {
  it.effect("keeps a company-scoped summary epoch aligned with its stream", () =>
    Effect.gen(function* () {
      const human = yield* TurnlessHumanService;
      const snapshot = yield* human.snapshot("e1", "summary", "company-7");
      const fiber = yield* human
        .events({
          epoch: "e1",
          companyId: "company-7",
          view: "summary",
          resets: Stream.empty,
        })
        .pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
      yield* TestClock.adjust(HUMAN_EVENTS_INTERVAL);
      const [event] = yield* Fiber.join(fiber);
      expect(snapshot.context.epoch).toBe("e1:company-7");
      expect(event).toMatchObject({ kind: "changed", epoch: snapshot.context.epoch });
    }).pipe(
      Effect.provide(
        serviceWith(() =>
          Effect.succeed({ projects: [], runtimeStatus: { state: "running" } }),
        ),
      ),
    ),
  );

  it.effect("ends with context-reset as soon as access changes", () =>
    Effect.gen(function* () {
      const human = yield* TurnlessHumanService;
      const resets = yield* Queue.unbounded<void>();
      const fiber = yield* human
        .events({ epoch: "e1", resets: Stream.fromQueue(resets) })
        .pipe(Stream.runCollect, Effect.forkChild);
      yield* TestClock.adjust(HUMAN_EVENTS_INTERVAL);
      yield* Queue.offer(resets, undefined);
      yield* TestClock.adjust(HUMAN_EVENTS_INTERVAL);
      const events = yield* Fiber.join(fiber);
      expect(events.at(-1)).toEqual({ kind: "context-reset", epoch: "e1" });
      expect(events.filter((event) => event.kind === "context-reset")).toHaveLength(1);
    }).pipe(
      Effect.provide(
        serviceWith(() => Effect.fail(new BoardViewFailure({ reason: "not_configured" }))),
      ),
    ),
  );

  it.effect("announces a change once per new revision, not on every poll", () =>
    Effect.gen(function* () {
      const human = yield* TurnlessHumanService;
      const resets = yield* Queue.unbounded<void>();
      const fiber = yield* human
        .events({ epoch: "e1", resets: Stream.fromQueue(resets) })
        .pipe(Stream.runCollect, Effect.forkChild);
      for (let tick = 0; tick < 4; tick++) yield* TestClock.adjust(HUMAN_EVENTS_INTERVAL);
      yield* Queue.offer(resets, undefined);
      yield* TestClock.adjust(HUMAN_EVENTS_INTERVAL);
      const changed = (yield* Fiber.join(fiber)).filter((event) => event.kind === "changed");
      // The stub never changes, so four polls give one notice.
      expect(changed).toHaveLength(1);
    }).pipe(
      Effect.provide(
        serviceWith(() => Effect.fail(new BoardViewFailure({ reason: "not_configured" }))),
      ),
    ),
  );
});

describe("TurnlessHumanService meeting and issue lists", () => {
  // A Board store with no tables: every list reads as empty.
  const emptyStore = { db: { prepare: () => ({ get: () => undefined, all: () => [] }) } };
  const projects = [
    ...["p1", "p2", "p3", "p4", "p5"].map((projectId) => ({
      projectId,
      title: projectId,
      database: "/a.sqlite",
    })),
    { projectId: "q1", title: "q1", database: "/b.sqlite" },
  ];
  const counting = () => {
    const counts = { shells: 0, boardReads: 0 };
    const layer = Layer.effect(TurnlessHumanService, make).pipe(
      Layer.provide(
        Layer.succeed(BoardViewService, {
          listProjects: () => Effect.succeed(projects),
          humanReadProject: (_projectId: string, use: (store: unknown) => unknown) =>
            Effect.sync(() => {
              counts.boardReads += 1;
              return use(emptyStore);
            }),
          humanWrite: () => Effect.succeed({}),
        } as never),
      ),
      Layer.provide(
        Layer.succeed(ProjectionSnapshotQuery, {
          getShellSnapshot: () =>
            Effect.sync(() => (counts.shells += 1)).pipe(Effect.andThen(emptyShells)),
          getArchivedShellSnapshot: () => emptyShells,
        } as never),
      ),
    );
    return { counts, layer };
  };

  it.effect(
    "cost one snapshot and one Board read per database per poll, not one per project",
    () => {
      const { counts, layer } = counting();
      return Effect.gen(function* () {
        const human = yield* TurnlessHumanService;
        const poll = (read: (projectId: string) => Effect.Effect<{ status: string }>) =>
          Effect.all(
            projects.map((project) => read(project.projectId)),
            { concurrency: "unbounded" },
          );

        const meetings = yield* poll((projectId) => human.meetingList({ projectId } as never));
        expect(meetings.map((result) => result.status)).toEqual(Array(6).fill("ready"));
        expect(counts).toEqual({ shells: 2, boardReads: 2 });

        const issues = yield* poll((projectId) =>
          human.issueList({ projectId, state: "open" } as never),
        );
        expect(issues.map((result) => result.status)).toEqual(Array(6).fill("ready"));
        expect(counts).toEqual({ shells: 2, boardReads: 4 });

        // The next 10 s poll reads again; data is never older than one poll.
        yield* TestClock.adjust("10 seconds");
        yield* poll((projectId) => human.meetingList({ projectId } as never));
        expect(counts).toEqual({ shells: 4, boardReads: 6 });

        // Alex's own write drops the shared read at once.
        yield* human.meetingTranscript({ projectId: "p1", meeting: "m" } as never);
        yield* human.meetingList({ projectId: "p2" } as never);
        expect(counts).toEqual({ shells: 5, boardReads: 7 });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("uses a generic role only when a meeting link is configured", () => {
    const { layer } = counting();
    return Effect.gen(function* () {
      const human = yield* TurnlessHumanService;
      const link = vi.spyOn(MeetingLinkRelay, "meetingLinkForBoard");
      link.mockReturnValueOnce({ alias: "peer", actor: "peer-actor", title: "Linked board" });
      link.mockReturnValueOnce(undefined);
      const previousRoot = process.env.TURNLESS_EXPERIMENT_ROOT;
      process.env.TURNLESS_EXPERIMENT_ROOT = NodeOS.tmpdir();
      try {
        const input = { projectId: "p1" } as const;
        const linked = yield* human.meetingList(input);
        expect(linked).toMatchObject({
          status: "ready",
          options: [{ id: "peer", title: "Linked board", role: "Meeting link" }],
        });
        const unlinked = yield* human.meetingList(input);
        expect(unlinked).toMatchObject({ status: "ready", options: [] });
      } finally {
        link.mockRestore();
        if (previousRoot === undefined) delete process.env.TURNLESS_EXPERIMENT_ROOT;
        else process.env.TURNLESS_EXPERIMENT_ROOT = previousRoot;
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps an unknown project unavailable", () => {
    const { layer } = counting();
    return Effect.gen(function* () {
      const human = yield* TurnlessHumanService;
      expect((yield* human.meetingList({ projectId: "nope" } as never)).status).toBe("unavailable");
      expect((yield* human.issueList({ projectId: "nope" } as never)).status).toBe("unavailable");
    }).pipe(Effect.provide(layer));
  });
});

describe("TurnlessHumanService issue items", () => {
  it.effect("shows an item's fields, outcomes, work and timeline, masked", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-human-items-"));
    const store = new BoardStore({ path: NodePath.join(dir, "board.sqlite") });
    store.register([{ id: "lead", title: "lead" }, { id: "coder", title: "coder" }]);
    // Not installWorkSchema: this file mocks the schedules module it uses.
    installCoordinationSource(store);
    installTaskSchema(store);
    installRosterSchema(store);
    setTaskProjectEnabled(store, "p1", true);
    const threads = ["lead", "coder"].map((title) => ({
      id: `native-${title}`,
      projectId: "p1",
      title,
    }));
    for (const thread of threads) {
      bindTaskMembers(store, "p1", [{ actor: thread.title, nativeThreadId: thread.id }]);
      store.db
        .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
        .run("p1", thread.id);
    }
    const as = (actor: string) => ({
      actor,
      projectId: "p1",
      nativeThreadId: `native-${actor}`,
      rosterThreads: threads,
      attachedProjectIds: new Set(["p1"]),
      memberIds: ["lead", "coder"],
      issueLead: "native-lead",
    });
    const secret = "sk_live_abcdefghijklmnop";
    executeCommand(store, as("lead"), {
      command: "outcome.create",
      key: "o",
      title: "Alpha ships",
      measure: `10 users, key ${secret}`,
    });
    executeCommand(store, as("coder"), {
      command: "issue.open",
      key: "i",
      title: "Checkout",
      body: "Build it",
      wanted: `Pay with ${secret}`,
      doneMeans: "A real payment",
      outcome: 1,
    });
    executeCommand(store, as("lead"), {
      command: "task.assign",
      key: "t",
      id: "task-1",
      title: `Try ${secret}`,
      body: "b",
      owner: "coder",
      summary: "Try the payment",
      issue: 1,
    });
    recordAgentRun(store, {
      runId: "run-1",
      projectId: "p1",
      owner: "native-coder",
      skillId: "fixture",
      skillName: "fixture",
      issue: 1,
      stays: true,
      deadlineAt: "2026-12-01T00:00:00.000Z",
    });
    linkWork(store, as("coder"), { issue: 1, via: "explicit" }, "run", "run-1");
    doneAgentRun(store, "run-1", {
      output: `Found ${secret}`,
      evidence: [`Checked ${secret}`],
    });
    const recordStage = (runId: string) => {
      recordAgentRun(store, {
        runId,
        projectId: "p1",
        owner: "native-coder",
        skillId: "fixture",
        skillName: "fixture",
        issue: 1,
        stays: true,
        deadlineAt: "2026-12-01T00:00:00.000Z",
        chain: {
          role: "make",
          round: 0,
          brief: "",
          staged: {
            id: runId,
            skill: "fixture-list",
            version: 1,
            makers: [{ skill: "fixture", name: "fixture", hash: "fixture", number: 1 }],
            total: 1,
            index: 0,
            instructions: "",
          },
        },
      });
      linkWork(store, as("coder"), { issue: 1, via: "explicit" }, "run", runId);
    };
    recordStage("stopped-stage");
    endAgentRun(store, {
      runId: "stopped-stage",
      finished: false,
      text: "Could not start.",
      silent: true,
    });
    recordStage("refused-stage");
    doneAgentRun(store, "refused-stage", { refused: "Could not complete the step." });
    const layer = Layer.effect(TurnlessHumanService, make).pipe(
      Layer.provide(
        Layer.succeed(BoardViewService, {
          listProjects: () =>
            Effect.succeed([{ projectId: "p1", title: "p1", database: "/items.sqlite" }]),
          humanReadProject: (_projectId: string, use: (board: unknown) => unknown) =>
            Effect.sync(() => use(store)),
          humanWrite: () => Effect.succeed({}),
        } as never),
      ),
      Layer.provide(
        Layer.succeed(ProjectionSnapshotQuery, {
          getShellSnapshot: () => emptyShells,
          getArchivedShellSnapshot: () => emptyShells,
        } as never),
      ),
    );
    return Effect.gen(function* () {
      const human = yield* TurnlessHumanService;
      const list = yield* human.issueList({ projectId: "p1", state: "open" } as never);
      if (list.status !== "ready") throw Error("list unavailable");
      expect(list.issues.map((issue) => [issue.number, issue.outcome, issue.stage])).toEqual([
        [1, 1, "working"],
      ]);
      expect(list.outcomes?.map((outcome) => outcome.title)).toEqual(["Alpha ships"]);
      expect(list.outcomes?.[0]?.measure).not.toContain(secret);
      const read = yield* human.issueRead({ projectId: "p1", issue: "1" } as never);
      if (read.status !== "ready") throw Error("read unavailable");
      expect(read.issue.doneMeans).toBe("A real payment");
      expect(read.issue.outcomeTitle).toBe("Alpha ships");
      expect(read.issue.wanted).toMatch(/^Pay with sk_l/);
      expect(read.issue.wanted).not.toContain(secret);
      expect(read.issue.work?.map((work) => [work.kind, work.ref, work.via])).toEqual([
        ["task", "task-1", "explicit"],
        ["run", "run-1", "explicit"],
        ["run", "stopped-stage", "explicit"],
        ["run", "refused-stage", "explicit"],
      ]);
      expect(read.issue.work?.[0]?.title).not.toContain(secret);
      expect(read.issue.work?.[1]?.output).toMatch(/^Found sk_l/);
      expect(read.issue.work?.[1]?.evidence?.[0]).toMatch(/^Checked sk_l/);
      const stopped = read.issue.work?.find((work) => work.ref === "stopped-stage");
      expect(stopped).toMatchObject({ state: "stopped", result: "Could not start." });
      const refused = read.issue.work?.find((work) => work.ref === "refused-stage");
      expect(refused?.state).toBe("running");
      for (const work of [stopped, refused]) {
        expect(work).not.toHaveProperty("output");
        expect(work).not.toHaveProperty("evidence");
      }
      expect(read.issue.timeline?.map((entry) => entry.kind).sort()).toEqual([
        "opened",
        "run",
        "run",
        "run",
        "run-done",
        "run-refused",
        "run-stopped",
        "task",
      ]);
      const strings = (value: unknown): string[] =>
        typeof value === "string"
          ? [value]
          : value !== null && typeof value === "object"
            ? Object.values(value).flatMap(strings)
            : [];
      expect(strings(read.issue).filter((text) => text.includes(secret))).toEqual([]);
    }).pipe(
      Effect.provide(layer),
      Effect.ensuring(
        Effect.sync(() => {
          store.close();
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      ),
    );
  });
});

it.effect("#240 R1-7 keeps only messages when merging two Boards", () =>
  Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-memory-kind-"))),
    (dir) => {
      const boards = ["project-a", "project-b"].map((projectId) => ({
        projectId,
        store: new BoardStore({ path: NodePath.join(dir, projectId + ".sqlite") }),
      }));
      const close = Effect.sync(() => boards.forEach(({ store }) => store.close()));
      return Effect.gen(function* () {
        for (const [index, { projectId, store }] of boards.entries()) {
          store.register([
            { id: "writer", title: "Writer" },
            { id: "reader", title: "Reader" },
          ]);
          installCoordinationSource(store);
          installTaskSchema(store);
          setTaskProjectEnabled(store, projectId, true);
          const principal = { actor: "writer", projectId, memberIds: ["writer", "reader"] };
          store.post({
            id: "synthetic-message-" + index,
            title: "A message",
            author: "writer",
            recipients: ["reader"],
            body: "Synthetic message",
          });
          if (index === 1) {
            executeCommand(store, principal, {
              command: "task.assign",
              key: "synthetic-task",
              id: "synthetic-task",
              title: "A separate task",
              body: "Synthetic work",
              owner: "reader",
              summary: "Synthetic work",
            });
          }
        }
        const human = yield* TurnlessHumanService;
        const page = yield* human.memorySearch("", undefined, "message");
        expect(page.results.map(({ kind }) => kind)).toEqual(["message", "message"]);
      }).pipe(
        Effect.provide(
          serviceWith((readBoard) =>
            Effect.sync(() => ({
              projects: boards.map(({ projectId, store }) => ({
                projectId,
                value: (readBoard as (projectId: string, store: BoardStore) => unknown)(
                  projectId,
                  store,
                ),
              })),
            })),
          ),
        ),
        Effect.ensuring(close),
      );
    },
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true })),
  ),
);
