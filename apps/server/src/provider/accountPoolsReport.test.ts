import { expect, it } from "vite-plus/test";
import {
  DEFAULT_AI_ACCOUNT_PRESETS,
  type OrchestrationProjectShell,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { buildAccountPoolsReport, maskLabelEmails } from "./accountPoolsReport.ts";

const now = Date.parse("2026-10-27T12:00:00Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const provider = (
  instanceId: string,
  patch: Record<string, unknown> = {},
  usedPercent = 20,
): ServerProvider =>
  ({
    instanceId,
    driver: "claudeAgent",
    displayName: `${instanceId} label`,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", type: "subscription", email: `${instanceId}@example.test` },
    models: [],
    usageLimits: {
      checkedAt: iso(now),
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent,
          resetsAt: iso(now + 3_600_000),
        },
      ],
    },
    ...patch,
  }) as unknown as ServerProvider;
const project = (id: string, workspaceRoot: string, allowed: string[] | null) =>
  ({
    id,
    title: id,
    workspaceRoot,
    defaultModelSelection: null,
    allowedProviderInstanceIds: allowed,
    legacyAllowedProviderInstanceIds: null,
    scripts: [],
    createdAt: iso(now),
    updatedAt: iso(now),
  }) as unknown as OrchestrationProjectShell;

it("orders a project's accounts by its folder priority and reports states by label", () => {
  const report = buildAccountPoolsReport({
    now,
    presets: {
      ...DEFAULT_AI_ACCOUNT_PRESETS,
      defaultPreset: "work",
      work: ["claudeAgent", "claudeAgent_2", "claudeAgent_3"] as never,
    },
    providers: [
      provider("claudeAgent", { priority: 1 }),
      provider("claudeAgent_2", { projectPriorities: [{ path: "/work/northwind", priority: 5 }] }),
      provider("claudeAgent_3", {}, 100),
      provider("personal_codex", { driver: "codex" }),
    ],
    projects: [
      project("northwind", "/work/northwind/app", ["claudeAgent", "claudeAgent_2", "claudeAgent_3"]),
      project("acme", "/work/acme", ["claudeAgent", "claudeAgent_2", "claudeAgent_3"]),
    ],
  });
  expect(report.pools).toHaveLength(1);
  const [work] = report.pools;
  expect(work!.pool).toBe("work");
  expect(work!.isDefault).toBe(true);
  expect(work!.accounts).toEqual(["claudeAgent", "claudeAgent_2", "claudeAgent_3"]);
  const northwind = work!.projects.find((p) => p.projectId === "northwind")!;
  expect(northwind.accounts).toEqual([
    { instanceId: "claudeAgent_2", priority: 5, projectPriority: true },
    { instanceId: "claudeAgent", priority: 1, projectPriority: false },
    { instanceId: "claudeAgent_3", priority: 0, projectPriority: false },
  ]);
  const acme = work!.projects.find((p) => p.projectId === "acme")!;
  expect(acme.accounts.map((a) => a.instanceId)).toEqual([
    "claudeAgent",
    "claudeAgent_2",
    "claudeAgent_3",
  ]);
  const byId = new Map(report.accounts.map((a) => [a.instanceId, a]));
  expect(byId.get(ProviderInstanceId.make("claudeAgent_3"))).toMatchObject({
    state: "out-of-quota",
    resetsAt: iso(now + 3_600_000),
  });
  expect(byId.get(ProviderInstanceId.make("claudeAgent"))).toMatchObject({
    state: "ready",
    label: "claudeAgent label",
  });
  expect(JSON.stringify(report)).not.toContain("@example.test");
});

it("reports signed-out and disabled accounts and shows custom lists as their own pool", () => {
  const report = buildAccountPoolsReport({
    now,
    presets: DEFAULT_AI_ACCOUNT_PRESETS,
    providers: [
      provider("claudeAgent", { auth: { status: "unauthenticated", type: "subscription" } }),
      provider("claudeAgent_2", { enabled: false }),
    ],
    projects: [
      {
        ...project("legacy", "/work/legacy", ["claudeAgent"]),
        legacyAllowedProviderInstanceIds: ["claudeAgent"],
      } as never,
      project("open", "/work/open", null),
    ],
  });
  expect(report.pools.map((p) => p.pool)).toEqual(["any", "custom"]);
  expect(report.pools[1]!.accounts).toEqual(["claudeAgent"]);
  expect(report.pools[0]!.projects.map((p) => p.projectId)).toEqual(["open"]);
  const states = Object.fromEntries(report.accounts.map((a) => [a.instanceId, a.state]));
  expect(states).toEqual({ claudeAgent: "signed-out", claudeAgent_2: "disabled" });
});

it("hides emails in account labels for seats and keeps the rest of the label", () => {
  const report = maskLabelEmails(
    buildAccountPoolsReport({
      now,
      presets: DEFAULT_AI_ACCOUNT_PRESETS,
      projects: [],
      providers: [
        provider("a", { displayName: "alex@work.example (Claude)" }),
        provider("b", { displayName: "someone_x@example.invalid" }),
        provider("c", { displayName: "Alex Claude" }),
      ],
    }),
  );
  expect(report.accounts.map((account) => account.label)).toEqual([
    "(email hidden) (Claude)",
    "(email hidden)",
    "Alex Claude",
  ]);
  expect(JSON.stringify(report)).not.toContain("@");
});
