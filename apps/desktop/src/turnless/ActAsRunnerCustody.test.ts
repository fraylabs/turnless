import { expect, it } from "vite-plus/test";
import {
  activeRunnerConnectionClient,
  parseRunnerGrants,
  reconcileRunnerCopyMap,
  requireRunnerCustodyWriter,
  scheduleRunnerRefresh,
  runnerCopyPathCanBeReplaced,
  runnerRefreshDelayMs,
  runnerRetryDelayMs,
  runnerFailureReason,
  runnerJobCeiling,
  RunnerStepFailure,
  type RunnerCopy,
  type RunnerGrant,
} from "./ActAsRunnerCustody.ts";

const connections = { shared: "client-1" };
const runners: Record<string, RunnerGrant> = {
  exporter: { connection: "shared", path: "/var/tmp/turnless/exporter.json", minutes: 10 },
};
const copy: RunnerCopy = {
  path: runners.exporter!.path,
  connection: "shared",
  expiresAt: 10_000,
  clientId: "runner-client-1",
  tokenHash: "a".repeat(64),
};

it("allows only Infrastructure to adopt or replace runner custody", () => {
  requireRunnerCustodyWriter("b0000000-0000-4000-8000-000000000001", "b0000000-0000-4000-8000-000000000001");
  expect(() => requireRunnerCustodyWriter("10000000-0000-4000-8000-000000000001")).toThrow(
    "Only the ActAs custody seat may change ActAs runner custody.",
  );
});

it("moves runner custody to the custody owner an administrator named", () => {
  const named = "c0d414df-0000-4000-8000-00000000000a";
  requireRunnerCustodyWriter(named, named);
  expect(() => requireRunnerCustodyWriter("b0000000-0000-4000-8000-000000000001", named)).toThrow(
    "Only the ActAs custody seat may change ActAs runner custody.",
  );
  expect(() => requireRunnerCustodyWriter(named, undefined)).toThrow("Only the ActAs custody seat may change ActAs runner custody.");
});

it("renews a long runner before each 15-minute credential expires", async () => {
  let now = 1_000_000;
  let issuedAt = now;
  let expiresAt = issuedAt + 15 * 60_000;
  let scheduled: (() => void) | undefined;
  let lastDelay = 0;
  let renewals = 0;
  const schedule = () => {
    scheduled = undefined;
    scheduleRunnerRefresh({
      issuedAt, expiresAt, now, configuredMinutes: 15,
      schedule: (delay, run) => { lastDelay = delay; scheduled = run; return run; },
      refresh: async () => {
        renewals++;
        issuedAt = now;
        expiresAt = issuedAt + 15 * 60_000;
      },
      failClosed: async () => { throw new Error("unexpected denied renewal"); },
    });
  };
  schedule();
  expect(lastDelay).toBe(14 * 60_000);
  now += lastDelay;
  const first = scheduled;
  first?.();
  await new Promise(resolve => setImmediate(resolve));
  expect(renewals).toBe(1);
  expect(now).toBeLessThan(expiresAt);
  schedule();
  expect(lastDelay).toBe(14 * 60_000);
  now += lastDelay;
  const second = scheduled;
  second?.();
  await new Promise(resolve => setImmediate(resolve));
  expect(renewals).toBe(2);
  expect(now).toBeLessThan(expiresAt);
  expect(scheduleRunnerRefresh({
    issuedAt: now, expiresAt: now + 30_000, now, configuredMinutes: 15,
    schedule: delay => delay,
    refresh: async () => {}, failClosed: async () => {},
  })).toBe(20_000);
});

it("fails closed and does not retry a denied renewal", async () => {
  let scheduled: (() => void) | undefined;
  let scheduleCount = 0;
  let removed = false;
  let issueCount = 0;
  scheduleRunnerRefresh({
    issuedAt: 0, expiresAt: 900_000, now: 0, configuredMinutes: 15,
    schedule: (_delay, run) => { scheduleCount++; scheduled = run; },
    refresh: async () => { issueCount++; throw new Error("agent_connection_denied"); },
    failClosed: async () => { removed = true; },
  });
  scheduled?.();
  await new Promise(resolve => setImmediate(resolve));
  expect(issueCount).toBe(1);
  expect(removed).toBe(true);
  expect(scheduleCount).toBe(1);
});

it("stops scheduling refresh near expiry and retries temporary failures with backoff", () => {
  expect(runnerRefreshDelayMs(10_000, 5_001, 15)).toBeNull();
  expect(runnerRetryDelayMs(0, 50_000, 1_000)).toBe(1_000);
  expect(runnerRetryDelayMs(4, 50_000, 1_000)).toBe(16_000);
  expect(runnerRetryDelayMs(20, 5_000, 1_000)).toBe(4_000);
});

it("refuses to replace an untracked file at a runner destination", () => {
  expect(runnerCopyPathCanBeReplaced(false, undefined, runners.exporter!.path)).toBe(true);
  expect(runnerCopyPathCanBeReplaced(true, undefined, runners.exporter!.path)).toBe(false);
  expect(runnerCopyPathCanBeReplaced(true, copy, runners.exporter!.path)).toBe(true);
  expect(runnerCopyPathCanBeReplaced(true, { ...copy, path: "/other/path" }, runners.exporter!.path)).toBe(false);
});

it("validates runner definitions against named host connections", () => {
  const parsed = parseRunnerGrants(runners, connections);
  expect(parsed).toEqual(runners);
  expect(() =>
    parseRunnerGrants(
      {
        ...runners,
        another: { connection: "shared", path: runners.exporter!.path, minutes: 5 },
      },
      connections,
    ),
  ).toThrow("An ActAs runner grant is invalid");
  expect(() =>
    parseRunnerGrants(
      { ...runners, bad: { connection: "missing", path: "/tmp/bad", minutes: 1 } },
      connections,
    ),
  ).toThrow("An ActAs runner grant is invalid");
});

it("writes, refreshes and revokes runner copies from encrypted custody", async () => {
  const events: string[] = [];
  const create = (expiresAt: number): RunnerCopy => ({
    ...copy,
    expiresAt,
    clientId: `runner-${expiresAt}`,
  });
  const reconcile = (
    configs: Record<string, RunnerGrant>,
    copies: Record<string, RunnerCopy>,
    current = true,
  ) =>
    reconcileRunnerCopyMap({
      runners: configs,
      copies,
      isCurrent: async () => current,
      keep: (name) => events.push(`refresh:${name}`),
      removeAndRevoke: async (name) => {
        events.push(`revoke:${name}`);
      },
      write: async (name) => {
        events.push(`write:${name}`);
        return create(events.length + 100);
      },
    });

  let stored = await reconcile(runners, {});
  expect(events).toEqual(["write:exporter"]);
  expect(Object.keys(stored)).toEqual(["exporter"]);

  events.length = 0;
  stored = await reconcile(runners, stored, true);
  expect(events).toEqual(["refresh:exporter"]);

  events.length = 0;
  stored = await reconcile(runners, stored, false);
  expect(events).toEqual(["write:exporter"]);

  events.length = 0;
  stored = await reconcile({}, stored);
  expect(events).toEqual(["revoke:exporter"]);
  expect(stored).toEqual({});
});

it("removes and revokes an old file before refusing a runner denied by ActAs", async () => {
  const denied = activeRunnerConnectionClient([{ id: "client-1", revokedAt: "now" }], "client-1");
  expect(denied).toBeUndefined();
  const events: string[] = [];
  let failure: unknown;
  try {
    await reconcileRunnerCopyMap({
      runners,
      copies: { exporter: copy },
      isCurrent: async () => false,
      keep: () => {
        throw new Error("denied runner must not be kept");
      },
      removeAndRevoke: async (name) => {
        events.push(`revoke:${name}`);
      },
      write: async () => {
        events.push("write");
        throw new Error(
          "ActAs denied this runner because its parent connection is revoked or unavailable.",
        );
      },
    });
  } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).errors[0]).toMatchObject({ message: expect.stringContaining("ActAs denied this runner") });
  expect(events).toEqual(["write"]);
});

it("continues to later runner writes after one runner fails", async () => {
  const configs = {
    first: { connection: "shared", path: "/var/tmp/first.json", minutes: 5 },
    second: { connection: "shared", path: "/var/tmp/second.json", minutes: 5 },
  };
  const written: string[] = [];
  await expect(reconcileRunnerCopyMap({
    runners: configs, copies: {}, isCurrent: async () => false, keep: () => {}, removeAndRevoke: async () => {},
    write: async name => {
      written.push(name);
      if (name === "first") throw new Error("first write failed");
      return { ...copy, path: configs.second.path };
    },
  })).rejects.toThrow("ActAs runner copies could not be reconciled: unexpected error");
  expect(written).toEqual(["first", "second"]);
});

it("names each failed runner step with status and code only", async () => {
  const configs = {
    first: { connection: "shared", path: "/var/tmp/first.json", minutes: 5 },
    second: { connection: "shared", path: "/var/tmp/second.json", minutes: 5 },
  };
  const issueFailure = Object.assign(new Error("ActAs seat authorization failed."), { status: 422, code: "invalid_agent_job", transport: false });
  const writeFailure = Object.assign(new Error("EACCES: permission denied, open '/var/tmp/second.json'"), { code: "EACCES" });
  const fixed = (error: Error) => error.message.startsWith("ActAs ");
  await expect(reconcileRunnerCopyMap({
    runners: configs, copies: {}, isCurrent: async () => false, keep: () => {}, removeAndRevoke: async () => {},
    write: async name => {
      if (name === "first") throw new RunnerStepFailure(name, "job issue", runnerFailureReason(issueFailure, fixed));
      throw new RunnerStepFailure(name, "write", runnerFailureReason(writeFailure, fixed));
    },
  })).rejects.toThrow("ActAs runner copies could not be reconciled: runner first failed at job issue (HTTP 422 invalid_agent_job); " +
    "runner second failed at write (EACCES)");
  expect(runnerFailureReason(Object.assign(new Error("x"), { transport: true }), fixed)).toBe("ActAs unreachable");
  expect(runnerFailureReason(new Error("ActAs did not return the current seat policy revision."), fixed))
    .toBe("ActAs did not return the current seat policy revision");
  expect(runnerFailureReason(new Error("token actas_j_secret leaked"), fixed)).toBe("unexpected error");
});

it("requests the seat rule's ceiling, narrowed by the source client like ActAs", () => {
  const self = (rule: Record<string, unknown>) => ({ rules: { vault: [], connections: [
    { clientId: "other", status: "active", actions: ["resources:read"], resourceIds: ["*"] },
    { clientId: "client-1", status: "active", ...rule }] } });
  const template = { scopes: ["resources:read", "resources:write", "secrets:reveal"], resourceIds: ["*"] };
  // Source-only: the rule's actions within the client's scopes; the client allows every resource.
  expect(runnerJobCeiling(self({ mode: "source-only", actions: ["secrets:reveal", "emails:read"], resourceIds: ["vault-1"] }),
    template, "client-1")).toEqual({ actions: ["secrets:reveal"], resourceIds: ["vault-1"] });
  // A wildcard rule takes the client's own resources; otherwise only the shared ones.
  expect(runnerJobCeiling(self({ mode: "source-only", actions: ["secrets:reveal"], resourceIds: ["*"] }),
    { ...template, resourceIds: ["vault-1", "vault-2"] }, "client-1")?.resourceIds).toEqual(["vault-1", "vault-2"]);
  expect(runnerJobCeiling(self({ mode: "source-only", actions: ["secrets:reveal"], resourceIds: ["vault-2", "vault-3"] }),
    { ...template, resourceIds: ["vault-1", "vault-2"] }, "client-1")?.resourceIds).toEqual(["vault-2"]);
  // A constrained rule is used as is.
  expect(runnerJobCeiling(self({ actions: ["resources:read"], resourceIds: ["vault-9"], constraints: {} }), template, "client-1"))
    .toEqual({ actions: ["resources:read"], resourceIds: ["vault-9"] });
  // No active rule, or nothing left after narrowing: no job.
  expect(runnerJobCeiling(self({ status: "revoked", actions: ["secrets:reveal"], resourceIds: ["*"] }), template, "client-1")).toBeUndefined();
  expect(runnerJobCeiling(self({ mode: "source-only", actions: ["emails:send"], resourceIds: ["*"] }), template, "client-1")).toBeUndefined();
  expect(runnerJobCeiling({ policyRevision: 1 }, template, "client-1")).toBeUndefined();
});
