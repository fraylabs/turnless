// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - isolated local Board fixture.
// @effect-diagnostics globalDate:off - the fake clock drives Board and delivery wall-clock time.
// @effect-diagnostics preferSchemaOverJson:off - write small serialized remote-job fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { BoardStore } from "@turnless/board-engine";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS, type OrchestrationShellSnapshot } from "@t3tools/contracts";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ensureProjectBoards } from "../board/AutoProjectBoards.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  assignTask,
  bindTaskMembers,
  disposeTask,
} from "../../../../turnless/modules/coordination/tasks.mjs";
import { workspacePath } from "./workspaceDir.ts";
import { NOTES_UNCHANGED, writeNotes } from "../../../../turnless/modules/coordination/notes.mjs";
import {
  beginDelivery,
  nextDeliveries,
} from "../../../../turnless/modules/coordination/delivery.mjs";
import { installRosterSchema } from "../../../../turnless/modules/coordination/roster.mjs";
import { queueDigest, queueMessage, sendMessage } from "../../../../turnless/modules/coordination/messages.mjs";
import { ANNOUNCEMENT_COPY_PREFIX } from "../../../../turnless/modules/coordination/announcements.mjs";
import { make } from "./TaskDelivery.ts";
import { readTreeShown, treeShownNote } from "./ViewShown.ts";
import { processRemoteRunner } from "./RemoteRun.ts";
import { acceptDirectTree, directTree } from "./DirectTree.ts";

const T0 = Date.parse("2026-10-09T09:00:00.000Z");
const MINUTE = 60_000;
const iso = (at: number) => new Date(at).toISOString();

afterEach(() => {
  vi.useRealTimers();
});

type Command = {
  type: string;
  commandId: string;
  createdAt: string;
  failedStartSupersession?: unknown;
  message?: { messageId: string; text: string };
};
type Seat = {
  root: string;
  store: BoardStore;
  thread: Record<string, any>;
  dispatched: Command[];
  refusals: string[];
  service: Effect.Success<typeof make>;
  tick: (count?: number) => Effect.Effect<void>;
  at: (ms: number) => void;
  /** A message sent outside delivery whose start failed now. */
  failElsewhere: (commandId: string) => void;
  /** Runs once as the next tick reads the app's state, e.g. the Mac sleeping. */
  duringNextShell: (effect: () => void) => void;
  /** The provider took the latest user message in, at `acceptedAt`, with no turn row for it. */
  adopt: (adopted: { messageAt: string; acceptedAt: string }) => void;
};

/**
 * One Board seat, Builder, run by the real delivery loop over a fake event log and
 * engine. `start` decides each turn start: refuse it (no write), fail it after its
 * message is written (as the provider does before sending), accept it, accept it and
 * have the provider take it in, or hold it for account capacity because the account
 * couldn't be checked. The fake engine keeps the
 * real engine's rule that a failed start is superseded only on a stopped or errored
 * session, and a failed live session comes back to ready.
 */
const withSeat = async (
  options: {
    start: (command: Command) => "fail" | "accept" | "taken" | "hold" | { refuse: string };
    failure?: { safe: 1 | null; toolReadiness: 1 | null; code?: string; detail: string };
    turn?: { startedAt: string; runningSince: string };
    /** The seat's CLI conversation: its resume cursor and latest compaction. */
    conversation?: () => { cursor: string | null; compacted: string | null };
    threadId?: string;
  },
  body: (seat: Seat) => Effect.Effect<void>,
) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-retry-")),
  );
  NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "test");
  ensureProjectBoards(root, [{ id: "p", title: "Project" }]);
  const profile = JSON.parse(NodeFS.readFileSync(NodePath.join(root, "board-view.json"), "utf8"));
  const store = new BoardStore({ path: profile.projects[0].database });
  const earlier = iso(T0 - 60 * MINUTE);
  const thread: Record<string, any> = {
    id: options.threadId ?? "owner",
    projectId: "p",
    title: "Builder",
    modelSelection: { instanceId: "claudeAgent", model: "test" },
    archivedAt: null,
    latestUserMessageAt: null,
    latestTurn: {
      turnId: "turn-0",
      state: "completed",
      requestedAt: earlier,
      startedAt: earlier,
      completedAt: earlier,
    },
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    backgroundLiveness: null,
    session: { status: "ready", activeTurnId: null, updatedAt: earlier },
  };
  const snapshot = {
    snapshotSequence: 1,
    projects: [{ id: "p", title: "Project", workspaceRoot: root }],
    threads: [thread],
  } as unknown as OrchestrationShellSnapshot;
  // The failed starts in the event log, oldest first; nothing is ever taken in.
  const failures: Array<{ commandId: string; activityId: string; createdAt: string }> = [];
  // Messages whose start waits for account capacity.
  const held = new Set<string>();
  // Messages the provider took in.
  const taken = new Set<string>();
  const dispatched: Command[] = [];
  const refusals: string[] = [];
  let duringShell: (() => void) | null = null;
  let adopted: { messageAt: string; acceptedAt: string } | null = null;
  const adoptedId = "turnless-delivery:messages:steered";
  const sql: any = (parts: TemplateStringsArray, ...values: unknown[]) =>
    Effect.sync(() => {
      const query = parts.join("?");
      if (query.includes('AS "latestMessageId"'))
        return adopted ? [{ latestMessageId: adoptedId, messageAt: adopted.messageAt }] : [];
      if (
        query.includes("kind='provider.turn.input.accepted'") &&
        adopted &&
        values.includes(adoptedId)
      )
        return [{ turnId: "turn-a", acceptedAt: adopted.acceptedAt }];
      if (query.includes("AS attempts"))
        return [
          {
            attempts: failures.length,
            firstAt: failures[0]?.createdAt ?? null,
            lastAt: failures.at(-1)?.createdAt ?? null,
          },
        ];
      if (query.includes('AS "safe"')) {
        const latest = failures.at(-1);
        const messageId = values[1];
        return latest &&
          latest.createdAt === thread.latestUserMessageAt &&
          (messageId === null || messageId === latest.commandId)
          ? [
              {
                commandId: latest.commandId,
                messageId: latest.commandId,
                activityId: latest.activityId,
                createdAt: latest.createdAt,
                safe: options.failure!.safe,
                toolReadiness: options.failure!.toolReadiness,
                code: options.failure!.code ?? null,
                detail: options.failure!.detail,
              },
            ]
          : [];
      }
      if (
        query.includes("kind='provider.turn.input.accepted'") &&
        values.some((value) => taken.has(value as string))
      )
        return [{ turnId: null }];
      const isHeld = values.some((value) => held.has(value as string));
      if (query.includes("AS held")) return isHeld ? [{ held: 1 }] : [];
      if (query.includes('AS "blockerKind"') && isHeld)
        return [
          {
            kind: "provider.capacity.waiting",
            reason: "capacity-unknown",
            summary: "Choosing an account with capacity...",
            sequence: 1,
            blockerKind: "probe-failed",
            blockerDetail: "workspace routing discovery failed",
          },
        ];
      if (query.includes("FROM projection_turns") && options.turn)
        return [
          {
            turnId: "turn-1",
            state: "running",
            startedAt: options.turn.startedAt,
            requestedAt: options.turn.startedAt,
          },
        ];
      if (query.includes("event_type='thread.session-set'") && options.turn)
        return [{ at: options.turn.runningSince }];
      if (query.includes("MAX(created_at) FROM projection_thread_activities"))
        return [{ activity: null, message: null, openToolSince: null }];
      if (query.includes("resume_cursor_json") && options.conversation)
        return [options.conversation()];
      return [];
    });
  sql.unsafe = () => Effect.succeed([]);
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* make;
          yield* service.prepare;
          store.register([
            { id: "author", title: "Author" },
            { id: "owner", title: "Builder" },
          ]);
          bindTaskMembers(store, "p", [
            { actor: "author", nativeThreadId: "author" },
            { actor: "owner", nativeThreadId: options.threadId ?? "owner" },
          ]);
          // Builder joins the roster as an active agent.
          installRosterSchema(store);
          yield* body({
            root,
            store,
            thread,
            dispatched,
            refusals,
            service,
            tick: (count = 1) =>
              Effect.gen(function* () {
                for (let i = 0; i < count; i++) yield* service.fix("reload:p");
              }),
            at: (ms) => vi.setSystemTime(ms),
            failElsewhere: (commandId) => {
              const createdAt = iso(Date.now());
              failures.push({ commandId, activityId: `failure-${commandId}`, createdAt });
              thread.latestUserMessageAt = createdAt;
              thread.session = { status: "error", activeTurnId: null, updatedAt: createdAt };
            },
            duringNextShell: (effect) => {
              duringShell = effect;
            },
            adopt: (next) => {
              adopted = next;
            },
          });
        }),
      ).pipe(
        Effect.provideService(HostProcessEnvironment, { TURNLESS_EXPERIMENT_ROOT: root }),
        Effect.provideService(ProjectionSnapshotQuery, {
          getShellSnapshot: () =>
            Effect.sync(() => {
              const effect = duringShell;
              duringShell = null;
              effect?.();
              return snapshot;
            }),
        } as unknown as ProjectionSnapshotQuery["Service"]),
        Effect.provideService(OrchestrationEngineService, {
          bootSequence: 0,
          dispatch: (command: Command) =>
            Effect.suspend(() => {
              dispatched.push(command);
              if (command.type === "thread.session.stop") {
                thread.session = { ...thread.session, status: "stopped", activeTurnId: null };
                return Effect.succeed({ sequence: 1 });
              }
              if (command.type !== "thread.turn.start") return Effect.succeed({ sequence: 1 });
              const outcome = options.start(command);
              const refusal =
                typeof outcome === "object"
                  ? outcome.refuse
                  : command.failedStartSupersession &&
                      !["stopped", "error"].includes(thread.session.status)
                    ? "unknown"
                    : null;
              if (refusal) {
                refusals.push(refusal);
                return Effect.fail({
                  _tag: "OrchestrationThreadNotIdleError",
                  noWrite: true,
                  reason: refusal,
                });
              }
              thread.latestUserMessageAt = command.createdAt;
              if (outcome === "hold") held.add(command.commandId);
              if (outcome === "taken") taken.add(command.message!.messageId);
              if (outcome === "fail") {
                failures.push({
                  commandId: command.commandId,
                  activityId: `failure-${failures.length + 1}`,
                  createdAt: command.createdAt,
                });
                thread.session = {
                  status: "ready",
                  activeTurnId: null,
                  updatedAt: command.createdAt,
                };
              }
              return Effect.succeed({ sequence: 1 });
            }),
        } as unknown as OrchestrationEngineService["Service"]),
        Effect.provideService(ProviderService, {
          listSessions: () =>
            Effect.sync(() =>
              thread.session?.status === "stopped" ? [] : [{ threadId: options.threadId ?? "owner" }],
            ),
          getInstanceInfo: () => Effect.succeed({ enabled: true }),
          getTurnlessToolReadiness: () => Effect.succeed({ state: "verified" }),
        } as unknown as ProviderService["Service"]),
        Effect.provideService(ServerSettingsService, {} as ServerSettingsService["Service"]),
        Effect.provideService(SqlClient.SqlClient, sql as SqlClient.SqlClient),
        Effect.provide(NodeServices.layer),
      ),
    );
  } finally {
    store.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
};

const send = (store: BoardStore) =>
  sendMessage(
    store,
    { actor: "author", projectId: "p", memberIds: ["author", "owner"] },
    { to: "owner", body: "Update" },
  );
const starts = (dispatched: Command[]) =>
  dispatched.filter((command) => command.type === "thread.turn.start");
const undelivered = (service: Seat["service"]) =>
  Effect.map(service.getStatus, (status) =>
    status.problems.find((problem) => problem.cause.includes("hasn't received")),
  );

describe("failed starts of Board deliveries", () => {
  it("retries an interrupted app quit immediately on the next delivery after the session stops", () =>
    withSeat(
      {
        start: (() => {
          let attempts = 0;
          return () => (++attempts === 1 ? "fail" : "taken");
        })(),
        failure: {
          safe: null,
          toolReadiness: null,
          detail: "The app quit before this turn started",
        },
      },
      ({ store, dispatched, tick }) =>
        Effect.gen(function* () {
          send(store);
          yield* tick(2);
          expect(dispatched.map((command) => command.type)).toEqual([
            "thread.turn.start",
            "thread.session.stop",
          ]);
          yield* tick();
          expect(starts(dispatched)).toHaveLength(2);
          expect(starts(dispatched).at(-1)?.failedStartSupersession).toBeDefined();
        }),
    ));

  it("stops the session, retries after 15 s, 1, 5 and 15 minutes, and reports the seat at the second attempt", () =>
    withSeat(
      {
        start: () => "fail",
        failure: {
          safe: 1,
          toolReadiness: 1,
          code: "turnless-server-connecting",
          detail: "turnless-server-connecting",
        },
      },
      ({ store, dispatched, service, tick, at }) =>
        Effect.gen(function* () {
          send(store);
          yield* tick(6);
          // The first attempt failed. Its live session is stopped and nothing is resent yet.
          expect(dispatched.map((command) => command.type)).toEqual([
            "thread.turn.start",
            "thread.session.stop",
          ]);
          // Noted, with no action: Restart agent acts only on incidents.
          expect(yield* undelivered(service)).toMatchObject({
            informational: true,
            cause: expect.stringMatching(
              /^Builder hasn't received a message since .+ \(1 attempt\)\.$/,
            ),
            fix: null,
            instruction: "Turnless retries it automatically.",
          });
          // Each retry waits out its step after the attempt before it.
          const retryAfter = (from: number, wait: number, attempts: number) =>
            Effect.gen(function* () {
              at(from + wait - 1_000);
              yield* tick(3);
              expect(starts(dispatched)).toHaveLength(attempts - 1);
              at(from + wait);
              yield* tick(3);
              expect(starts(dispatched)).toHaveLength(attempts);
              expect(starts(dispatched).at(-1)?.failedStartSupersession).toBeDefined();
              return from + wait;
            });
          let last = yield* retryAfter(T0, 15_000, 2);
          // The once-a-minute sweep makes the second attempt an incident.
          at(T0 + MINUTE);
          yield* tick();
          expect(starts(dispatched)).toHaveLength(2);
          expect(yield* undelivered(service)).toMatchObject({
            informational: false,
            cause: expect.stringMatching(/ \(2 attempts\)\.$/),
            code: "turnless-server-connecting",
            detail: "turnless-server-connecting",
            fix: { id: "session:owner", label: "Restart agent" },
            incident: expect.objectContaining({
              id: "delivery:undelivered:owner:undelivered",
              threadId: "owner",
            }),
          });
          expect((yield* service.getStatus).state).toBe("problem");
          last = yield* retryAfter(last, MINUTE, 3);
          last = yield* retryAfter(last, 5 * MINUTE, 4);
          last = yield* retryAfter(last, 15 * MINUTE, 5);
          yield* retryAfter(last, 15 * MINUTE, 6);
          // Every retry ran on a session stopped after the failure before it.
          const types = dispatched.map((command) => command.type);
          expect(types).toEqual(
            starts(dispatched).flatMap(() => ["thread.turn.start", "thread.session.stop"]),
          );
        }),
    ));

  it("retries at once after Restart agent instead of waiting out the backoff", () =>
    withSeat(
      {
        start: () => "fail",
        failure: { safe: 1, toolReadiness: 1, detail: "turnless-server-unavailable" },
      },
      ({ store, dispatched, service, tick, at }) =>
        Effect.gen(function* () {
          send(store);
          yield* tick(3);
          at(T0 + 15_000);
          yield* tick(3);
          at(T0 + MINUTE);
          yield* tick();
          expect(starts(dispatched)).toHaveLength(2);
          // Legacy rows carry the readiness code as their detail.
          expect(yield* undelivered(service)).toMatchObject({
            informational: false,
            code: "turnless-server-unavailable",
          });
          expect(yield* service.fix("session:owner")).toMatchObject({ fixed: true });
          yield* tick(2);
          expect(starts(dispatched)).toHaveLength(3);
          // Then the backoff applies again.
          yield* tick(3);
          expect(starts(dispatched)).toHaveLength(3);
        }),
    ));

  it("stops a session back at ready after a non-tool failure, then supersedes without refusals", () =>
    withSeat(
      {
        start: () => "fail",
        failure: {
          safe: 1,
          toolReadiness: null,
          detail: "Stopped while waiting for account capacity",
        },
      },
      ({ store, dispatched, refusals, tick, at }) =>
        Effect.gen(function* () {
          send(store);
          yield* tick(6);
          expect(refusals).toEqual([]);
          expect(dispatched.map((command) => command.type)).toEqual([
            "thread.turn.start",
            "thread.session.stop",
          ]);
          at(T0 + 15_000);
          yield* tick(2);
          expect(refusals).toEqual([]);
          expect(starts(dispatched)).toHaveLength(2);
          expect(starts(dispatched)[1]?.failedStartSupersession).toBeDefined();
        }),
    ));

  it("leaves a newer attempt held for capacity to its own report", () => {
    let attempts = 0;
    return withSeat(
      {
        start: () => (++attempts < 3 ? "fail" : "hold"),
        failure: { safe: 1, toolReadiness: 1, detail: "turnless-server-unavailable" },
      },
      ({ store, dispatched, service, tick, at }) =>
        Effect.gen(function* () {
          send(store);
          yield* tick(3);
          at(T0 + 15_000);
          yield* tick(3);
          at(T0 + MINUTE);
          yield* tick();
          expect(yield* undelivered(service)).toMatchObject({
            informational: false,
            cause: expect.stringMatching(/ \(2 attempts\)\.$/),
          });
          // The third attempt waits for account capacity: no attempt has failed since.
          at(T0 + 75_000);
          yield* tick(3);
          expect(starts(dispatched)).toHaveLength(3);
          at(T0 + 2 * MINUTE + 15_000);
          yield* tick();
          expect(yield* undelivered(service)).toBeUndefined();
          // Two minutes into the hold, the hold is the one report, with its own advice.
          at(T0 + 75_000 + 2 * MINUTE);
          yield* tick();
          expect((yield* service.getStatus).problems).toEqual([
            expect.objectContaining({
              cause: "Builder can't start: Turnless couldn't verify provider usage.",
              fix: null,
            }),
          ]);
        }),
    );
  });

  it("offers no restart once the Board has stopped retrying the work", () =>
    withSeat(
      {
        start: () => "fail",
        failure: { safe: null, toolReadiness: null, detail: "Claude process exited" },
      },
      ({ store, dispatched, service, tick, at }) =>
        Effect.gen(function* () {
          const sent = send(store);
          for (let ms = T0; ms <= T0 + 10 * MINUTE; ms += 5_000) {
            at(ms);
            yield* tick();
          }
          // An fyi team message waits in the seat's digest: it isn't work to retry.
          queueDigest(store, {
            id: `${ANNOUNCEMENT_COPY_PREFIX}fyi:owner`,
            title: "Announcement: FYI",
            body: "FYI",
            author: "author",
            recipient: "owner",
            projectId: "p",
            senderProjectId: "p",
          });
          const attempts = starts(dispatched).length;
          at(T0 + 12 * MINUTE);
          yield* tick();
          expect(starts(dispatched)).toHaveLength(attempts);
          // Three attempts failed after sending began, so the message went back to its sender.
          expect(
            store.db
              .prepare("SELECT state FROM turnless_message_deliveries WHERE message_id=?")
              .get(sent.id),
          ).toEqual({ state: "bounced" });
          expect(yield* undelivered(service)).toMatchObject({
            informational: false,
            cause: expect.stringMatching(/ \(3 attempts\)\.$/),
            fix: null,
            instruction:
              "Turnless has stopped retrying it. Open this agent’s chat to check what it missed.",
          });
          // Nothing would retry, so no problem offers a restart that does nothing.
          expect(
            (yield* service.getStatus).problems.filter((problem) => problem.fix !== null),
          ).toEqual([]);
        }),
    ));

  it("treats the engine's unconfirmed tool check as temporary: the message never bounces", () =>
    withSeat(
      { start: () => ({ refuse: "inbox-source-changed" }) },
      ({ store, refusals, service, tick, at }) =>
        Effect.gen(function* () {
          const sent = send(store);
          for (let minute = 0; minute <= 12; minute += 4) {
            at(T0 + minute * MINUTE);
            yield* tick();
          }
          expect(refusals).toEqual([
            "inbox-source-changed",
            "inbox-source-changed",
            "inbox-source-changed",
            "inbox-source-changed",
          ]);
          expect(
            store.db
              .prepare("SELECT state,attempts FROM turnless_message_deliveries WHERE message_id=?")
              .get(sent.id),
          ).toEqual({ state: "queued", attempts: 0 });
          const refused = (yield* service.getStatus).problems.find((problem) =>
            problem.cause.includes("keeps refusing"),
          );
          expect(refused).toMatchObject({ informational: true, code: "inbox-source-changed" });
          expect(refused?.cause).not.toContain("inbox-source-changed");
        }),
    ));
});

describe("failed starts with no Board item", () => {
  it("are reported within a minute, cleared once a turn takes the input in, and dropped after a day", () =>
    withSeat(
      {
        start: () => "accept",
        failure: { safe: null, toolReadiness: null, detail: "Claude process exited" },
      },
      ({ thread, service, tick, at, failElsewhere }) =>
        Effect.gen(function* () {
          // A person's message in Builder's chat failed to start; nothing will resend it.
          failElsewhere("client:message-1");
          yield* tick();
          expect(yield* undelivered(service)).toMatchObject({ informational: true });
          at(T0 + 2 * MINUTE);
          yield* tick();
          expect(yield* undelivered(service)).toMatchObject({
            informational: false,
            detail: "Claude process exited",
            fix: null,
            instruction: "Open this agent’s chat and send the message again.",
            incident: expect.objectContaining({ id: "delivery:undelivered:owner:undelivered" }),
          });
          // The person sends again and a turn takes it in: cleared on the next tick.
          thread.latestTurn = {
            turnId: "turn-2",
            state: "completed",
            requestedAt: thread.latestUserMessageAt,
            startedAt: thread.latestUserMessageAt,
            completedAt: iso(T0 + 3 * MINUTE),
          };
          at(T0 + 3 * MINUTE);
          yield* tick();
          expect(yield* undelivered(service)).toBeUndefined();
          // A failure nobody followed up for a day is logged, not reported.
          at(T0 + 4 * MINUTE);
          failElsewhere("client:message-2");
          at(T0 + 5 * MINUTE);
          yield* tick();
          expect(yield* undelivered(service)).toMatchObject({ informational: false });
          at(T0 + 5 * MINUTE + 24 * 60 * MINUTE);
          yield* tick();
          expect(yield* undelivered(service)).toBeUndefined();
        }),
    ));

  it("leaves chats off the roster to show their own failure", () =>
    withSeat(
      {
        start: () => "accept",
        failure: { safe: null, toolReadiness: null, detail: "Claude process exited" },
      },
      ({ store, service, tick, at, failElsewhere }) =>
        Effect.gen(function* () {
          store.db
            .prepare(
              "UPDATE turnless_agent_roster SET lifecycle='archived' WHERE native_thread_id=?",
            )
            .run("owner");
          failElsewhere("client:message-1");
          yield* tick();
          at(T0 + 2 * MINUTE);
          yield* tick();
          // Not even noted: it would stand in for the Inbox's "Delivering" health line.
          expect((yield* service.getStatus).problems).toEqual([]);
        }),
    ));
});

describe("a message steered into a live turn", () => {
  it("counts as adopted once the session settles after the provider took it in", () =>
    withSeat({ start: () => "accept" }, ({ store, thread, dispatched, tick, at, adopt }) =>
      Effect.gen(function* () {
        // A send failed the account-switch guard while turn A ran and
        // settled A as error; the next message was steered into A and ran, but no turn
        // row ends after it, so the seat read busy for good.
        thread.latestTurn = {
          turnId: "turn-a",
          state: "error",
          requestedAt: iso(T0 - 8_000),
          startedAt: iso(T0 - 8_000),
          completedAt: iso(T0 - 5_000),
        };
        thread.latestUserMessageAt = iso(T0);
        thread.session = { status: "ready", activeTurnId: null, updatedAt: iso(T0 + MINUTE) };
        at(T0 + 2 * MINUTE);
        send(store);
        // Never taken in, or taken in after the session last settled: still busy.
        yield* tick();
        adopt({ messageAt: iso(T0), acceptedAt: iso(T0 + 90_000) });
        yield* tick();
        expect(starts(dispatched)).toEqual([]);
        adopt({ messageAt: iso(T0), acceptedAt: iso(T0) });
        yield* tick();
        expect(starts(dispatched)).toHaveLength(1);
      }),
    ));
});

describe("hung delivered turns", () => {
  const working = (seat: Seat, requestedAt: number) => {
    vi.setSystemTime(requestedAt);
    assignTask(
      seat.store,
      { actor: "author", projectId: "p", memberIds: ["author", "owner"] },
      { key: "work", id: "work", owner: "owner", title: "Work", body: "Do it" },
    );
    beginDelivery(seat.store, nextDeliveries(seat.store, "p")[0]!.eventId);
    Object.assign(seat.thread, {
      latestUserMessageAt: iso(requestedAt),
      latestTurn: {
        turnId: "turn-1",
        state: "running",
        requestedAt: iso(requestedAt),
        startedAt: iso(requestedAt),
        completedAt: null,
      },
      session: { status: "running", activeTurnId: "turn-1", updatedAt: iso(requestedAt) },
    });
  };
  const interrupts = (seat: Seat) =>
    seat.dispatched.filter((command) => command.type === "thread.turn.interrupt");

  it("measures a turn held 42 minutes for capacity from when it really started", () =>
    withSeat(
      {
        start: () => "accept",
        // Projected as started at the request; its session ran it a second ago.
        turn: { startedAt: iso(T0 - 42 * MINUTE), runningSince: iso(T0 - 1_000) },
      },
      (seat) =>
        Effect.gen(function* () {
          working(seat, T0 - 42 * MINUTE);
          seat.at(T0);
          yield* seat.tick();
          expect(interrupts(seat)).toEqual([]);
          expect((yield* seat.service.getStatus).problems).toEqual([]);
        }),
    ));

  it("doesn't count 15 minutes of sleep as a turn making no progress", () =>
    withSeat(
      { start: () => "accept", turn: { startedAt: iso(T0), runningSince: iso(T0) } },
      (seat) =>
        Effect.gen(function* () {
          working(seat, T0);
          seat.at(T0 + MINUTE);
          yield* seat.tick();
          // The Mac sleeps: no ticks for 15 minutes.
          seat.at(T0 + 16 * MINUTE);
          yield* seat.tick();
          expect(interrupts(seat)).toEqual([]);
          // Awake (ticking) and still silent: the watchdog counts on from where it stopped,
          // so 1 minute before the sleep and 9 after make the 10 quiet minutes.
          for (let at = T0 + 16 * MINUTE; at < T0 + 25 * MINUTE; at += 20_000) {
            seat.at(at);
            yield* seat.tick();
          }
          expect(interrupts(seat)).toEqual([]);
          seat.at(T0 + 25 * MINUTE);
          yield* seat.tick();
          expect(interrupts(seat).map((command) => command.type)).toEqual([
            "thread.turn.interrupt",
          ]);
        }),
    ));

  it("doesn't count a sleep that ends partway through a tick as no progress", () =>
    withSeat(
      { start: () => "accept", turn: { startedAt: iso(T0), runningSince: iso(T0) } },
      (seat) =>
        Effect.gen(function* () {
          working(seat, T0);
          seat.at(T0 + MINUTE);
          yield* seat.tick();
          // The next tick starts, then the Mac sleeps for 15 minutes while it reads the app.
          seat.duringNextShell(() => seat.at(T0 + 16 * MINUTE));
          yield* seat.tick();
          expect(interrupts(seat)).toEqual([]);
          for (let at = T0 + 16 * MINUTE + 20_000; at < T0 + 25 * MINUTE; at += 20_000) {
            seat.at(at);
            yield* seat.tick();
          }
          expect(interrupts(seat)).toEqual([]);
          seat.at(T0 + 25 * MINUTE);
          yield* seat.tick();
          expect(interrupts(seat).map((command) => command.type)).toEqual([
            "thread.turn.interrupt",
          ]);
        }),
    ));
});

it("0349: a busy recipient drains 78 mixed messages in order within the provider limit", () =>
  withSeat({ start: () => "taken" }, (seat) =>
    Effect.gen(function* () {
      const queued = Array.from({ length: 78 }, (_, i) => {
        const title = `item-${String(i).padStart(2, "0")}`;
        const bodyLength = i === 0 ? 15_489 : i === 77 ? 1_452 : 1_377;
        const body = title.padEnd(bodyLength, "x");
        const kind = i % 4;
        if (kind === 0)
          return sendMessage(
            seat.store,
            { actor: "author", projectId: "p", memberIds: ["author", "owner"] },
            { to: "owner", title, body },
          ).id;
        const prefix = kind === 1 ? "agent-run-result" : kind === 2 ? "agent-run-ask" : "meeting-start";
        const id = `${prefix}:${title}`;
        queueMessage(seat.store, {
          id, title, body, author: "author", recipient: "owner",
          projectId: "p", senderProjectId: "p",
          ...(kind === 3 ? { metadata: { meeting: "synthetic-room", system: "started" } } : {}),
        });
        return id;
      });
      expect(queued.reduce((total, id) => total + seat.store.get(id).body.length, 0)).toBe(121_593);
      seat.thread.session = { status: "running", activeTurnId: "busy", updatedAt: iso(T0) };
      yield* seat.tick();
      expect(starts(seat.dispatched)).toHaveLength(0);

      seat.thread.session = { status: "ready", activeTurnId: null, updatedAt: iso(T0 + MINUTE) };
      for (let tick = 1; tick <= 4; tick++) {
        const at = iso(T0 + tick * MINUTE);
        seat.at(T0 + tick * MINUTE);
        seat.thread.latestTurn = { state: "completed", turnId: `done-${tick}`, completedAt: at };
        yield* seat.tick();
      }
      const commands = starts(seat.dispatched);
      expect(commands.length).toBeGreaterThan(0);
      const heard: string[] = [];
      for (const command of commands) {
        const text = command.message!.text;
        expect(text.length, "queued delivery exceeds the provider input limit").toBeLessThan(
          PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
        );
        heard.push(...Array.from(text.matchAll(/^> (item-\d{2})/gm), (match) => match[1]!));
      }
      expect(heard).toEqual(queued.map((id) => seat.store.get(id).title));
      expect(seat.store.db.prepare(`SELECT count(*) AS n FROM turnless_message_deliveries
        WHERE recipient='owner' AND state='delivered' AND settled_at IS NOT NULL`).get())
        .toMatchObject({ n: 78 });
    }),
  ));

describe("notes in task deliveries", () => {
  const members = { projectId: "p", memberIds: ["author", "owner"] };
  const NOTES = "Release blocks on notarization.";
  const opening = (command: Command) =>
    [
      command.message!.text.includes("Where you are (from your Board record")
        ? "view"
        : command.message!.text.includes("Where you are: changes since")
          ? "changes"
          : command.message!.text.includes("Where you are: nothing changed")
            ? "same"
            : "",
      command.message!.text.includes(NOTES)
        ? "notes"
        : command.message!.text.includes(NOTES_UNCHANGED)
          ? "unchanged"
          : "none",
    ]
      .filter(Boolean)
      .join("+");
  // The provider took the task's start in, a tick saw that, and the owner finished it
  // a minute later.
  const finish = (seat: Seat, clock: { now: number }, id: string) =>
    Effect.gen(function* () {
      yield* seat.tick();
      const version = (
        seat.store.db.prepare("SELECT version FROM turnless_tasks WHERE id=?").get(id) as {
          version: number;
        }
      ).version;
      disposeTask(
        seat.store,
        { actor: "owner", ...members },
        { id, key: `done-${id}`, expectedVersion: version, disposition: "done", result: "Done" },
      );
      const at = iso(clock.now);
      seat.thread.latestTurn = {
        turnId: `turn-${id}`,
        state: "completed",
        requestedAt: at,
        startedAt: at,
        completedAt: at,
      };
      seat.thread.session = { status: "ready", activeTurnId: null, updatedAt: at };
      clock.now += MINUTE;
      seat.at(clock.now);
    });
  const assign = (seat: Seat, id: string) =>
    assignTask(
      seat.store,
      { actor: "author", ...members },
      { key: id, id, owner: "owner", title: id, body: "Go" },
    );

  it("0349 review: a long task and notes leave overflowing messages queued in order", () =>
    withSeat({ start: () => "taken" }, (seat) =>
      Effect.gen(function* () {
        const body = "Assignment starts " + "t".repeat(70_000) + " assignment ends";
        const notes = "Seat notes " + "n".repeat(15_900) + " end of notes";
        writeNotes(seat.root, "owner", notes);
        assignTask(seat.store, { actor: "author", ...members }, {
          key: "work", id: "work", owner: "owner", title: "Work", body,
        });
        const ids = Array.from({ length: 4 }, (_, i) => sendMessage(
          seat.store, { actor: "author", ...members },
          { to: "owner", title: `Report ${i}`, body: `Report body ${i} ` + "m".repeat(15_980) },
        ).id);
        yield* seat.tick();
        const commands = starts(seat.dispatched);
        expect(commands).toHaveLength(1);
        const text = commands[0]!.message!.text;
        expect(text.length).toBeLessThan(PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
        expect(text.includes(body)).toBe(true);
        expect(text.includes(notes)).toBe(true);
        expect(text.includes("Report body 0")).toBe(true);
        expect(text.indexOf("Report body 0")).toBeLessThan(text.indexOf("task.dispose"));
        expect(text.includes("Report body 1")).toBe(false);
        expect(seat.store.db.prepare(`SELECT message_id AS id FROM turnless_message_deliveries
          WHERE recipient='owner' AND state='queued' ORDER BY rowid`).all())
          .toEqual(ids.slice(1).map((id) => ({ id })));
      }),
    ));

  it("0349 review: an oversized task keeps a read pointer and its disposition instructions", () =>
    withSeat({ start: () => "taken" }, (seat) =>
      Effect.gen(function* () {
        const body = "Start of assignment " + "t".repeat(130_000) + " end of assignment";
        assignTask(seat.store, { actor: "author", ...members }, {
          key: "large", id: "large", owner: "owner", title: "Large assignment", body,
        });
        yield* seat.tick();
        const text = starts(seat.dispatched)[0]?.message?.text ?? "";
        expect(text.length).toBeLessThan(PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
        expect(text.includes("Start of assignment")).toBe(true);
        expect(text.includes('Task shortened. Use read {id: "large"}')).toBe(true);
        expect(text.includes("task.dispose")).toBe(true);
        expect(seat.store.get("large").body.length).toBe(body.length);
      }),
    ));

  it("carries a due tree on a message and records it only after provider acceptance", () => {
    const threadId = "f0000008-0000-4000-8000-000000000001";
    const conversation = { cursor: `{"threadId":"${threadId}","resume":"claude-session-1"}`, compacted: iso(T0) };
    return withSeat({ threadId, start: () => "taken", conversation: () => conversation }, (seat) =>
      Effect.gen(function* () {
        NodeFS.writeFileSync(NodePath.join(seat.root, "history-tree-seats.json"), JSON.stringify([threadId]));
        const dir = NodePath.join(seat.root, "history-tree");
        NodeFS.mkdirSync(dir, { recursive: true });
        const leaves = Array.from({ length: 2 }, (_, i) => ({ src: `m:${i}`, at: `2026-10-09T0${i}:00:00Z`, kind: "agent" }));
        NodeFS.writeFileSync(NodePath.join(dir, `${threadId}.v2.json`), JSON.stringify({ version: 2, leaves, view: { parts: leaves.map((_, i) => [0, i]), batch: false }, seen: { parts: [], batch: false } }));
        NodeFS.writeFileSync(NodePath.join(dir, `${threadId}.v3.lines.jsonl`), JSON.stringify({ l: 0, i: 0, text: "agent: earlier memory" }) + "\n");
        send(seat.store);
        yield* seat.tick();
        const text = starts(seat.dispatched).at(-1)!.message!.text;
        expect(text).toContain("Your long memory");
        expect(text).toContain("agent: earlier memory");
        expect(text).not.toContain("Where you are");
        expect(readTreeShown(seat.store, threadId)).toBeUndefined();
        yield* seat.tick();
        expect(readTreeShown(seat.store, threadId)?.compacted).toBe(conversation.compacted);
        assign(seat, "after-message");
        seat.thread.session = { status: "ready", activeTurnId: null, updatedAt: iso(T0 + MINUTE) };
        seat.thread.latestTurn = { turnId: "complete", state: "completed", requestedAt: iso(T0), startedAt: iso(T0), completedAt: iso(T0) };
        seat.at(T0 + MINUTE);
        yield* seat.tick();
        const taskText = starts(seat.dispatched).at(-1)!.message!.text;
        expect(taskText).toContain("Where you are");
        expect(taskText).not.toContain("Your long memory");
      }),
    );
  });

  it("does not repeat a tree accepted by a direct provider prompt", () => {
    const threadId = "f0000008-0000-4000-8000-000000000004";
    const conversation = { cursor: `{"threadId":"${threadId}","resume":"claude-session-1"}`, compacted: iso(T0) };
    return withSeat({ threadId, start: () => "taken", conversation: () => conversation }, (seat) =>
      Effect.gen(function* () {
        NodeFS.writeFileSync(NodePath.join(seat.root, "history-tree-seats.json"), JSON.stringify([threadId]));
        const dir = NodePath.join(seat.root, "history-tree");
        NodeFS.mkdirSync(dir, { recursive: true });
        const leaves = [{ src: "m:0", at: "2026-10-09T00:00:00Z", kind: "agent" }];
        NodeFS.writeFileSync(NodePath.join(dir, `${threadId}.v2.json`), JSON.stringify({ version: 2, leaves, view: { parts: [[0, 0]], batch: false }, seen: { parts: [], batch: false } }));
        NodeFS.writeFileSync(NodePath.join(dir, `${threadId}.v3.lines.jsonl`), JSON.stringify({ l: 0, i: 0, text: "agent: earlier" }) + "\n");
        const memory = directTree(seat.store, seat.root, threadId, { conversation: "claude-session-1", compacted: conversation.compacted }, 110_000);
        expect(memory?.text).toContain("Your long memory");
        acceptDirectTree(seat.store, memory!.note);
        acceptDirectTree(seat.store, treeShownNote(threadId, { conversation: "claude-session-1", compacted: iso(T0 - MINUTE) }));
        expect(readTreeShown(seat.store, threadId)?.compacted).toBe(conversation.compacted);
        send(seat.store);
        yield* seat.tick();
        expect(starts(seat.dispatched).at(-1)!.message!.text).not.toContain("Your long memory");
      }),
    );
  });

  it("keeps an unavailable tree due for a later message", () => {
    const threadId = "f0000008-0000-4000-8000-000000000002";
    const conversation = { cursor: `{"threadId":"${threadId}","resume":"claude-session-1"}`, compacted: iso(T0) };
    return withSeat({ threadId, start: () => "taken", conversation: () => conversation }, (seat) =>
      Effect.gen(function* () {
        NodeFS.writeFileSync(NodePath.join(seat.root, "history-tree-seats.json"), JSON.stringify([threadId]));
        const dir = NodePath.join(seat.root, "history-tree");
        NodeFS.mkdirSync(dir, { recursive: true });
        const leaves = Array.from({ length: 5 }, (_, i) => ({ src: `m:${i}`, at: `2026-10-09T0${i}:00:00Z`, kind: "agent" }));
        NodeFS.writeFileSync(NodePath.join(dir, `${threadId}.v2.json`), JSON.stringify({ version: 2, leaves, view: { parts: leaves.map((_, i) => [0, i]), batch: false }, seen: { parts: [], batch: false } }));
        const lines = NodePath.join(dir, `${threadId}.v3.lines.jsonl`);
        NodeFS.writeFileSync(lines, JSON.stringify({ l: 0, i: 4, text: "agent: newest" }) + "\n");
        expect(directTree(seat.store, seat.root, threadId, { conversation: "claude-session-1", compacted: conversation.compacted }, 110_000)).toBeUndefined();
        send(seat.store);
        yield* seat.tick(2);
        expect(starts(seat.dispatched).at(-1)!.message!.text).not.toContain("Your long memory");
        expect(readTreeShown(seat.store, threadId)).toBeUndefined();
        NodeFS.appendFileSync(lines, [0, 1, 2].map((i) => JSON.stringify({ l: 0, i, text: `agent: available memory ${i}` })).join("\n") + "\n");
        seat.thread.session = { status: "ready", activeTurnId: null, updatedAt: iso(T0 + MINUTE) };
        seat.thread.latestTurn = { turnId: "complete", state: "completed", requestedAt: iso(T0), startedAt: iso(T0), completedAt: iso(T0) };
        seat.at(T0 + MINUTE);
        sendMessage(seat.store, { actor: "author", projectId: "p", memberIds: ["author", "owner"] }, { to: "owner", body: "A later update" });
        yield* seat.tick();
        expect(starts(seat.dispatched)).toHaveLength(2);
        expect(starts(seat.dispatched).at(-1)!.message!.text).toContain("agent: available memory");
      }),
    );
  });

  it("leaves a message for a non-tree seat unchanged", () =>
    withSeat({ start: () => "taken" }, (seat) => Effect.gen(function* () {
      send(seat.store);
      yield* seat.tick();
      expect(starts(seat.dispatched).at(-1)!.message!.text).not.toContain("Your long memory");
      expect(readTreeShown(seat.store, "owner")).toBeUndefined();
    })));

  it("does not repeat a tree already accepted in a task on a later message", () => {
    const threadId = "f0000008-0000-4000-8000-000000000003";
    const conversation = { cursor: `{"threadId":"${threadId}","resume":"claude-session-1"}`, compacted: iso(T0) };
    const clock = { now: T0 };
    return withSeat({ threadId, start: () => "taken", conversation: () => conversation }, (seat) =>
      Effect.gen(function* () {
        NodeFS.writeFileSync(NodePath.join(seat.root, "history-tree-seats.json"), JSON.stringify([threadId]));
        const dir = NodePath.join(seat.root, "history-tree");
        NodeFS.mkdirSync(dir, { recursive: true });
        const leaves = Array.from({ length: 2 }, (_, i) => ({ src: `m:${i}`, at: `2026-10-09T0${i}:00:00Z`, kind: "agent" }));
        NodeFS.writeFileSync(NodePath.join(dir, `${threadId}.v2.json`), JSON.stringify({ version: 2, leaves, view: { parts: leaves.map((_, i) => [0, i]), batch: false }, seen: { parts: [], batch: false } }));
        NodeFS.writeFileSync(NodePath.join(dir, `${threadId}.v3.lines.jsonl`), JSON.stringify({ l: 0, i: 0, text: "agent: task memory" }) + "\n");
        assign(seat, "tree-first");
        yield* seat.tick();
        expect(starts(seat.dispatched).at(-1)!.message!.text).toContain("agent: task memory");
        yield* finish(seat, clock, "tree-first");
        send(seat.store);
        yield* seat.tick();
        expect(starts(seat.dispatched)).toHaveLength(2);
        expect(starts(seat.dispatched).at(-1)!.message!.text).not.toContain("Your long memory");
      }),
    );
  });

  it("delivers covered memory after compaction with a new unfinished tail and retries an unavailable tree", () => {
    const threadId = "f0000008-0000-4000-8000-000000000001";
    const conversation = { cursor: `{"threadId":"${threadId}","resume":"claude-session-1"}`, compacted: null as string | null };
    const clock = { now: T0 };
    return withSeat({ threadId, start: () => "taken", conversation: () => conversation }, (seat) =>
      Effect.gen(function* () {
        const deliver = (id: string) => Effect.gen(function* () {
          assign(seat, id);
          yield* seat.tick();
          const text = starts(seat.dispatched).at(-1)!.message!.text;
          yield* finish(seat, clock, id);
          return text;
        });
        NodeFS.writeFileSync(NodePath.join(seat.root, "history-tree-seats.json"), JSON.stringify([threadId]));
        const dir = NodePath.join(seat.root, "history-tree");
        NodeFS.mkdirSync(dir, { recursive: true });
        const leaves = Array.from({ length: 5 }, (_, i) => ({ src: `m:${i}`, at: `2026-10-09T0${i}:00:00Z`, kind: "agent" }));
        NodeFS.writeFileSync(NodePath.join(dir, `${threadId}.v2.json`), JSON.stringify({ version: 2, leaves, view: { parts: leaves.map((_, i) => [0, i]), batch: false }, seen: { parts: [], batch: false } }));
        const lines = NodePath.join(dir, `${threadId}.v3.lines.jsonl`);
        NodeFS.writeFileSync(lines, [0, 1, 2, 4].map((i) => JSON.stringify({ l: 0, i, text: `agent: memory ${i}` })).join("\n") + "\n");
        conversation.compacted = iso(clock.now);
        const after = yield* deliver("after-compact");
        expect(after).toContain("Your long memory");
        expect(after).toContain("agent: memory 2");
        expect(after).toContain("Newest messages are still being summarised");
        expect(after).not.toContain("agent: memory 4");
        conversation.compacted = iso(clock.now);
        NodeFS.writeFileSync(lines, JSON.stringify({ l: 0, i: 4, text: "agent: memory 4" }) + "\n");
        expect(yield* deliver("unavailable")).not.toContain("Your long memory");
        NodeFS.appendFileSync(lines, [0, 1, 2].map((i) => JSON.stringify({ l: 0, i, text: `agent: memory ${i}` })).join("\n") + "\n");
        expect(yield* deliver("retry")).toContain("agent: memory 2");
        expect(yield* deliver("once")).not.toContain("Your long memory");
      }),
    );
  });

  it("go in full once per conversation, and again after a change, a compaction or a new conversation", () => {
    const conversation = {
      cursor: '{"threadId":"owner","resume":"claude-session-1"}',
      compacted: null as string | null,
    };
    const clock = { now: T0 };
    return withSeat({ start: () => "taken", conversation: () => conversation }, (seat) =>
      Effect.gen(function* () {
        const deliver = (id: string) =>
          Effect.gen(function* () {
            assign(seat, id);
            yield* seat.tick();
            const start = starts(seat.dispatched).at(-1)!;
            expect(start.message!.text).toContain(`Turnless assignment · ${id} v1`);
            yield* finish(seat, clock, id);
            return opening(start);
          });
        writeNotes(seat.root, "owner", NOTES);
        const shown = [yield* deliver("first"), yield* deliver("second")];
        writeNotes(seat.root, "owner", `${NOTES} Ship Fridays.`);
        shown.push(yield* deliver("third"), yield* deliver("fourth"));
        conversation.compacted = iso(clock.now);
        shown.push(yield* deliver("fifth"));
        conversation.cursor = '{"threadId":"owner","resume":"claude-session-2"}';
        shown.push(yield* deliver("sixth"), yield* deliver("seventh"));
        // Each delivery brings a new open task and the last one's result: only those.
        expect(shown).toEqual([
          "view+notes",
          "changes+unchanged",
          "changes+notes",
          "changes+unchanged",
          "view+notes",
          "view+notes",
          "changes+unchanged",
        ]);
      }),
    );
  });

  it("aren't counted as seen when the start never got in, so its retry gives them again", () => {
    let fail = false;
    const clock = { now: T0 };
    const conversation = {
      cursor: '{"threadId":"owner","resume":"claude-session-1"}',
      compacted: null as string | null,
    };
    return withSeat(
      {
        start: () => (fail ? ((fail = false), "fail") : "taken"),
        // The Turnless tool was still connecting: nothing reached the CLI.
        failure: {
          safe: 1,
          toolReadiness: 1,
          code: "turnless-server-connecting",
          detail: "turnless-server-connecting",
        },
        conversation: () => conversation,
      },
      (seat) =>
        Effect.gen(function* () {
          writeNotes(seat.root, "owner", NOTES);
          assign(seat, "first");
          yield* seat.tick();
          yield* finish(seat, clock, "first");
          // The CLI compacts; the next delivery's first start fails before sending.
          conversation.compacted = iso(clock.now);
          fail = true;
          const before = starts(seat.dispatched).length;
          assign(seat, "second");
          for (let i = 0; i < 60 && starts(seat.dispatched).length < before + 2; i++) {
            yield* seat.tick();
            clock.now += 5_000;
            seat.at(clock.now);
          }
          const second = starts(seat.dispatched).slice(before);
          expect(second.map((start) => Boolean(start.failedStartSupersession))).toEqual([
            false,
            true,
          ]);
          yield* finish(seat, clock, "second");
          assign(seat, "third");
          yield* seat.tick();
          expect([...second, starts(seat.dispatched).at(-1)!].map(opening)).toEqual([
            "view+notes",
            "view+notes",
            "changes+unchanged",
          ]);
        }),
    );
  });
});

describe("tasks waiting for a remote job", () => {
  it.each(["done", "failed"] as const)("resumes the owner when the job reaches %s", (finalState) =>
    withSeat({ start: () => "taken" }, (seat) =>
      Effect.gen(function* () {
        const members = { projectId: "p", memberIds: ["author", "owner"] };
        assignTask(
          seat.store,
          { actor: "author", ...members },
          {
            key: "wait-job",
            id: "wait-job",
            owner: "owner",
            title: "Wait for build",
            body: "Run it",
          },
        );
        yield* seat.tick();
        const jobId = "rj-20261022-abc123";
        const waiting = disposeTask(
          seat.store,
          { actor: "owner", ...members },
          {
            key: "park-job",
            id: "wait-job",
            expectedVersion: 1,
            disposition: "waiting",
            waitForJob: jobId,
            nextAction: "Review the validation output and report the result.",
          },
        );
        expect(waiting).toMatchObject({
          state: "waiting",
          version: 2,
          waitForJob: jobId,
          question: null,
        });
        const parkedAt = iso(T0 + MINUTE);
        seat.thread.latestUserMessageAt = parkedAt;
        seat.thread.latestTurn = {
          turnId: "turn-wait",
          state: "completed",
          requestedAt: parkedAt,
          startedAt: parkedAt,
          completedAt: parkedAt,
        };
        seat.thread.session = { status: "ready", activeTurnId: null, updatedAt: parkedAt };

        const jobFile = workspacePath(seat.root, "work", "remote", jobId, "job.json");
        NodeFS.mkdirSync(NodePath.dirname(jobFile), { recursive: true });
        NodeFS.writeFileSync(jobFile, JSON.stringify({ id: jobId, state: "running" }));
        const startsBefore = seat.dispatched.filter(
          (command) => command.type === "thread.turn.start",
        ).length;
        yield* seat.tick();
        expect(
          seat.dispatched.filter((command) => command.type === "thread.turn.start"),
        ).toHaveLength(startsBefore);
        expect(
          seat.store.db.prepare("SELECT state FROM turnless_tasks WHERE id='wait-job'").get(),
        ).toMatchObject({ state: "waiting" });

        NodeFS.writeFileSync(
          jobFile,
          JSON.stringify({ id: jobId, state: finalState, exitCode: finalState === "done" ? 0 : 1 }),
        );
        const runner = processRemoteRunner(seat.root);
        const originalGet = runner.get;
        try {
          runner.get = (id) => id === jobId ? ({ id, state: finalState, cleanupPending: true } as ReturnType<typeof runner.get>) : originalGet(id);
          yield* seat.tick();
          expect(seat.store.db.prepare("SELECT state FROM turnless_tasks WHERE id='wait-job'").get()).toMatchObject({ state: "waiting" });
          expect(seat.dispatched.filter((command) => command.type === "thread.turn.start")).toHaveLength(startsBefore);
        } finally {
          runner.get = originalGet;
        }
        yield* seat.tick();
        const resume = seat.dispatched
          .filter((command) => command.type === "thread.turn.start")
          .at(-1)!;
        expect(resume.message?.text).toContain(`Remote job ${jobId} finished (${finalState}`);
        expect(resume.message?.text).toContain("Inspect it with remote.get");
        expect(
          seat.store.db.prepare("SELECT state FROM turnless_tasks WHERE id='wait-job'").get(),
        ).toMatchObject({ state: "working" });
      }),
    ),
  );
});
