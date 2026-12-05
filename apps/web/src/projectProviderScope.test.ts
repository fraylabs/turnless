import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  filterProviderInstancesForProject,
  isExistingThreadProviderScopeBlocked,
  isProjectProviderInstanceAllowed,
  projectProviderScopeEquals,
  nextThreadProviderInstanceId,
} from "./projectProviderScope";

const codex = { instanceId: ProviderInstanceId.make("codex") };
const work = { instanceId: ProviderInstanceId.make("codex_work") };
const personal = { instanceId: ProviderInstanceId.make("codex_personal") };

describe("project provider scope", () => {
  it("uses the saved next account after stop without changing the historical binding", () => {
    const session = { status: "stopped", providerInstanceId: personal.instanceId };
    const next = nextThreadProviderInstanceId(session, work.instanceId);
    expect(next).toBe(work.instanceId);
    expect(
      isExistingThreadProviderScopeBlocked({
        allowedProviderInstanceIds: [work.instanceId],
        existingInstanceId: next ?? null,
        selectedInstanceId: work.instanceId,
        explicitSelectedInstanceId: null,
      }),
    ).toBe(false);
    expect(session.providerInstanceId).toBe(personal.instanceId);
  });

  it("retains an active runtime binding and does not invent an account when stopped", () => {
    expect(
      nextThreadProviderInstanceId(
        { status: "running", providerInstanceId: personal.instanceId },
        work.instanceId,
      ),
    ).toBe(personal.instanceId);
    expect(
      nextThreadProviderInstanceId(
        { status: "stopped", providerInstanceId: personal.instanceId },
        undefined,
      ),
    ).toBeUndefined();
  });
  it("treats an absent scope as all current and future instances", () => {
    expect(filterProviderInstancesForProject([codex, work], null)).toEqual([codex, work]);
    expect(isProjectProviderInstanceAllowed(undefined, personal.instanceId)).toBe(true);
  });

  it("limits new selections to the explicitly selected instances", () => {
    expect(filterProviderInstancesForProject([codex, work, personal], [work.instanceId])).toEqual([
      work,
    ]);
    expect(filterProviderInstancesForProject([codex, work], [])).toEqual([]);
  });

  it("retains an existing thread instance without making other excluded instances visible", () => {
    expect(
      filterProviderInstancesForProject(
        [codex, work, personal],
        [work.instanceId],
        personal.instanceId,
      ),
    ).toEqual([work, personal]);
    expect(isProjectProviderInstanceAllowed([work.instanceId], personal.instanceId)).toBe(false);
  });

  it("compares selected scopes without making checkbox order meaningful", () => {
    expect(
      projectProviderScopeEquals(
        [work.instanceId, personal.instanceId],
        [personal.instanceId, work.instanceId],
      ),
    ).toBe(true);
    expect(projectProviderScopeEquals(null, undefined)).toBe(true);
    expect(projectProviderScopeEquals([], null)).toBe(false);
  });

  it("blocks an excluded existing account until the user explicitly chooses an allowed account", () => {
    const base = {
      allowedProviderInstanceIds: [work.instanceId],
      existingInstanceId: personal.instanceId,
    } as const;

    expect(
      isExistingThreadProviderScopeBlocked({
        ...base,
        selectedInstanceId: work.instanceId,
        explicitSelectedInstanceId: null,
      }),
    ).toBe(true);
    expect(
      isExistingThreadProviderScopeBlocked({
        ...base,
        selectedInstanceId: work.instanceId,
        explicitSelectedInstanceId: work.instanceId,
      }),
    ).toBe(false);
    expect(
      isExistingThreadProviderScopeBlocked({
        ...base,
        selectedInstanceId: personal.instanceId,
        explicitSelectedInstanceId: personal.instanceId,
      }),
    ).toBe(true);
  });

  it("does not treat an automatic fallback as an explicit allowed handoff", () => {
    expect(
      isExistingThreadProviderScopeBlocked({
        allowedProviderInstanceIds: [work.instanceId],
        existingInstanceId: personal.instanceId,
        selectedInstanceId: work.instanceId,
        explicitSelectedInstanceId: personal.instanceId,
      }),
    ).toBe(true);
  });
});
