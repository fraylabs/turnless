// @effect-diagnostics nodeBuiltinImport:off
import { describe, expect, it, vi } from "vite-plus/test";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { reconcilePooledQuota } from "./pooledQuotaRecovery.ts";
import { ProviderRegistry } from "./Services/ProviderRegistry.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { OrchestrationCommand, OrchestrationThreadActivity } from "@t3tools/contracts";
import { ServerSettingsService } from "../serverSettings.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";

function fixture(
  input: {
    apiKeys?: boolean;
    stopped?: boolean;
    quota?: number | null;
    restricted?: boolean;
    busy?: boolean;
    spareUsage?: number;
    allowCredits?: boolean;
    differentHistory?: boolean;
    staleCredits?: boolean;
    driver?: "codex" | "claudeAgent";
    recovering?: boolean;
    unreadable?: boolean;
    rejectionAgeMs?: number;
    signedOut?: boolean;
  } = {},
) {
  const now = DateTime.formatIso(DateTime.nowUnsafe());
  const rejected = DateTime.formatIso(
    DateTime.makeUnsafe(DateTime.toEpochMillis(DateTime.nowUnsafe()) - (input.rejectionAgeMs ?? 0)),
  );
  const model = {
    instanceId: "codex",
    model: "gpt-6-astra",
    options: [{ id: "reasoningEffort", value: "medium" }],
  };
  const activities: OrchestrationThreadActivity[] = [];
  const dispatch = vi.fn((command: OrchestrationCommand) =>
    Effect.sync(() => {
      if (command.type === "thread.activity.append") activities.push(command.activity);
      return { sequence: 1 };
    }),
  );
  const driver = input.driver ?? "codex";
  const providers = ["codex", "spare"].map((id) => ({
    instanceId: id,
    driver,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", ...(input.apiKeys ? { type: "apiKey" } : {}) },
    models: [{ slug: model.model }],
    continuation: { groupKey: input.differentHistory && id === "spare" ? "other" : "shared" },
    usageLimits:
      input.unreadable && id === "codex"
        ? {
            checkedAt: now,
            windows: [],
            unavailable: { reason: "probeFailed" },
          }
        : {
            checkedAt: now,
            credits: { hasCredits: true, unlimited: false },
            creditsCheckedAt: input.staleCredits ? "2020-01-01T00:00:00Z" : now,
            windows: [
              {
                id: "primary",
                usedPercent: id === "codex" ? 100 : (input.spareUsage ?? 10),
                resetsAt: DateTime.formatIso(DateTime.add(DateTime.nowUnsafe(), { hours: 1 })),
              },
            ],
          },
  }));
  const thread = {
    id: "thread",
    projectId: "project",
    modelSelection: model,
    runtimeMode: "approval-required",
    interactionMode: "default",
    latestTurn: { turnId: "failed", state: "error", requestedAt: rejected },
    session: {
      providerName: driver,
      providerInstanceId: "codex",
      status: input.busy ? "running" : "error",
      activeTurnId: input.busy ? "active" : null,
      updatedAt: rejected,
      lastError: "You've hit your usage limit. Try again later.",
    },
  };
  const layer = Layer.mergeAll(
    SqlitePersistenceMemory,
    ServerSettingsService.layerTest({
      allowSubscriptionAccountPooling: !input.apiKeys,
      codexSubscriptionPolicy: { allowCredits: input.allowCredits ?? false },
    }),
    Layer.mock(OrchestrationEngineService)({ dispatch }),
    Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed(providers as never) }),
    Layer.mock(ProjectionSnapshotQuery)({
      getShellSnapshot: () =>
        Effect.succeed({
          projects: [
            { id: "project", allowedProviderInstanceIds: input.restricted ? ["codex"] : null },
          ],
          threads: [thread],
        } as never),
      getThreadDetailSnapshot: () =>
        Effect.succeed(
          Option.some({
            thread: {
              activities,
              messages: [
                {
                  id: "held",
                  role: "user",
                  text: "What is the codeword?",
                  attachments: [{ type: "image", id: "photo" }],
                },
                ...(input.recovering
                  ? [{ id: "pool-quota:failed:spare", role: "user", text: "resume" }]
                  : []),
              ],
            },
            turns: [
              {
                turnId: "failed",
                userMessageId: "held",
                quotaFailure: input.signedOut ? 0 : input.quota === undefined ? 1 : input.quota,
                signInFailure: input.signedOut ? 1 : null,
                stopRequested: input.stopped ? 1 : 0,
              },
            ],
          } as never),
        ),
    }),
  );
  return {
    dispatch,
    model,
    run: (environment: Record<string, string> = {}) =>
      Effect.runPromise(
        reconcilePooledQuota.pipe(
          Effect.provide(layer),
          Effect.provideService(HostProcessEnvironment, environment),
        ),
      ),
  };
}

describe("native pooled quota reconciliation", () => {
  it("does not automatically resend a rejected turn while its usage is unreadable", async () => {
    const f = fixture({ unreadable: true, restricted: true, rejectionAgeMs: 300_000 });
    await f.run();
    await f.run();
    expect(
      f.dispatch.mock.calls
        .map(([command]) => command)
        .filter((command) => command.type === "thread.turn.start"),
    ).toEqual([]);
  });
  it("starts nothing in a seat held for the new app, and recovers it once given back", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-held-seat-"));
    try {
      const held = NodePath.join(root, "held-seats", "thread");
      NodeFS.mkdirSync(NodePath.dirname(held));
      NodeFS.writeFileSync(held, "");
      const f = fixture();
      await f.run({ TURNLESS_EXPERIMENT_ROOT: root });
      expect(f.dispatch).not.toHaveBeenCalled();
      NodeFS.rmSync(held);
      await f.run({ TURNLESS_EXPERIMENT_ROOT: root });
      expect(f.dispatch.mock.calls.some(([c]) => c.type === "thread.turn.start")).toBe(true);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
  it("uses stable exact-failure recovery and preserves model options on a healthy allowed account", async () => {
    const f = fixture();
    await f.run();
    await f.run();
    const starts = f.dispatch.mock.calls
      .map(([command]) => command)
      .filter((command) => command.type === "thread.turn.start");
    const first = starts[0]!;
    expect(first).toMatchObject({
      type: "thread.turn.start",
      requireIdle: true,
      modelSelection: { ...f.model, instanceId: "spare" },
      quotaRecovery: { expectedFailedTurnId: "failed", sourceModelSelection: f.model },
    });
    expect(starts[1]).toEqual(first);
    expect(
      f.dispatch.mock.calls.filter(
        ([command]) =>
          command.type === "thread.activity.append" &&
          command.activity.kind === "provider.capacity.recovery.intent",
      ),
    ).toHaveLength(1);
  });
  it("recovers a Claude turn that hit its usage limit on another pooled account", async () => {
    const f = fixture({ driver: "claudeAgent" });
    await f.run();
    expect(
      f.dispatch.mock.calls.map(([command]) => command).find((c) => c.type === "thread.turn.start"),
    ).toMatchObject({
      modelSelection: { ...f.model, instanceId: "spare" },
      quotaRecovery: { expectedFailedTurnId: "failed", sourceModelSelection: f.model },
      // The refused turn may never have reached the transcript, so it is sent again.
      message: {
        text: expect.stringMatching(
          /^Account capacity is available\.[\s\S]*What is the codeword\?$/,
        ),
        attachments: [{ type: "image", id: "photo" }],
      },
    });
  });
  it("keeps the plain resume prompt for Codex, whose history holds the held message", async () => {
    const f = fixture();
    await f.run();
    expect(
      f.dispatch.mock.calls.map(([command]) => command).find((c) => c.type === "thread.turn.start"),
    ).toMatchObject({
      message: { text: expect.not.stringContaining("codeword"), attachments: [] },
    });
  });
  for (const input of [{ stopped: true }, { quota: null }, { quota: 0 }, { busy: true }]) {
    it(`does not recover stopped, uncertain, nonquota or active work: ${JSON.stringify(input)}`, async () => {
      const f = fixture(input);
      await f.run();
      expect(f.dispatch).not.toHaveBeenCalled();
    });
  }
  it("persists a capacity wait instead of crossing a project account restriction", async () => {
    const f = fixture({ restricted: true });
    await f.run();
    expect(f.dispatch).toHaveBeenCalledTimes(2);
    expect(f.dispatch.mock.calls[1]![0]).toMatchObject({
      type: "thread.activity.append",
      activity: { kind: "provider.capacity.waiting" },
    });
  });
});

describe("subscription policy during quota recovery", () => {
  for (const input of [
    { spareUsage: 95 },
    { spareUsage: 100 },
    { differentHistory: true },
    { spareUsage: 100, allowCredits: true, staleCredits: true },
  ]) {
    it(`preserves work instead of unapproved credit/history recovery: ${JSON.stringify(input)}`, async () => {
      const f = fixture(input);
      const waits = await f.run();
      expect(waits).toHaveLength(1);
      expect(f.dispatch.mock.calls.some(([command]) => command.type === "thread.turn.start")).toBe(
        false,
      );
    });
  }
  it("records what the preserved work waits on, with the reset left to the client", async () => {
    const f = fixture({ spareUsage: 100 });
    const [wait] = await f.run();
    // The known reset is the next check; no account needs a probe before it.
    expect(wait).toMatchObject({ key: "failed", accounts: [] });
    expect(wait!.nextCheckAt).toBeTypeOf("number");
    const waiting = f.dispatch.mock.calls
      .map(([command]) => command)
      .find(
        (command) =>
          command.type === "thread.activity.append" &&
          command.activity.kind === "provider.capacity.waiting",
      );
    expect(waiting).toMatchObject({
      activity: {
        summary: "Work preserved; waiting for subscription quota",
        payload: {
          reason: "waiting-for-subscription-quota",
          nextCheckAt: wait!.nextCheckAt,
          blocker: { kind: "over-quota" },
          failedTurnId: "failed",
        },
      },
    });
  });
  it("adds no wait row while a sent recovery is starting on another account", async () => {
    const f = fixture({ spareUsage: 100, recovering: true });
    await f.run();
    expect(
      f.dispatch.mock.calls.some(
        ([command]) =>
          command.type === "thread.activity.append" &&
          command.activity.kind === "provider.capacity.waiting",
      ),
    ).toBe(false);
  });
  it("allows explicit fresh-credit recovery only after compatible subscriptions are exhausted", async () => {
    const f = fixture({ spareUsage: 100, allowCredits: true });
    await f.run();
    expect(f.dispatch.mock.calls.map(([command]) => command)).toContainEqual(
      expect.objectContaining({
        type: "thread.turn.start",
        requireIdle: true,
        modelSelection: { ...f.model, instanceId: "spare" },
      }),
    );
  });
});

it("recovers API-key work through a compatible API key while subscription pooling is off", async () => {
  const f = fixture({ apiKeys: true });
  await f.run();
  expect(f.dispatch.mock.calls.map(([command]) => command)).toContainEqual(
    expect.objectContaining({
      type: "thread.turn.start",
      requireIdle: true,
      modelSelection: { ...f.model, instanceId: "spare" },
    }),
  );
});

describe("recovery from a signed-out account", () => {
  const waitingRow = (f: ReturnType<typeof fixture>) =>
    f.dispatch.mock.calls
      .map(([command]) => command)
      .find(
        (command) =>
          command.type === "thread.activity.append" &&
          command.activity.kind === "provider.capacity.waiting",
      );
  it("moves a turn its account refused to sign in to another ready pooled account", async () => {
    const f = fixture({ driver: "claudeAgent", signedOut: true });
    await f.run();
    expect(
      f.dispatch.mock.calls.map(([command]) => command).find((c) => c.type === "thread.turn.start"),
    ).toMatchObject({
      modelSelection: { ...f.model, instanceId: "spare" },
      quotaRecovery: { expectedFailedTurnId: "failed", sourceModelSelection: f.model },
    });
    expect(f.dispatch.mock.calls.map(([command]) => command)).toContainEqual(
      expect.objectContaining({
        activity: expect.objectContaining({
          kind: "provider.capacity.exhausted",
          summary: "Account signed out",
          payload: expect.objectContaining({ accountId: "codex", cause: "signed-out" }),
        }),
      }),
    );
  });
  it("waits as signed out, and re-probes that account, when no other account can take it", async () => {
    const f = fixture({ driver: "claudeAgent", signedOut: true, restricted: true });
    const [wait] = await f.run();
    expect(f.dispatch.mock.calls.some(([command]) => command.type === "thread.turn.start")).toBe(
      false,
    );
    expect(wait).toMatchObject({ key: "failed" });
    expect(wait!.accounts).toContain("codex");
    expect(waitingRow(f)).toMatchObject({
      activity: {
        summary: "Work preserved; the account is signed out",
        payload: {
          blocker: { kind: "signed-out", providerInstanceId: "codex" },
          failedTurnId: "failed",
          cause: "signed-out",
        },
      },
    });
  });
  it("says a usage-limit wait was caused by the usage limit", async () => {
    const f = fixture({ spareUsage: 100 });
    await f.run();
    expect(waitingRow(f)).toMatchObject({ activity: { payload: { cause: "usage-limit" } } });
  });
});
