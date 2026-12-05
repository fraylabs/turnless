import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";

import {
  isProjectProviderInstanceAllowed,
  resolveTurnProviderInstanceId,
} from "./ProjectProviderPolicy.ts";

const personal = ProviderInstanceId.make("codex_personal");
const work = ProviderInstanceId.make("codex_work");

describe("project provider policy", () => {
  it("treats missing and null policies as all current and future instances", () => {
    expect(isProjectProviderInstanceAllowed(undefined, personal)).toBe(true);
    expect(isProjectProviderInstanceAllowed({}, work)).toBe(true);
    expect(isProjectProviderInstanceAllowed({ allowedProviderInstanceIds: null }, work)).toBe(true);
  });

  it("fails closed for an empty policy and matches exact configured instance IDs", () => {
    expect(isProjectProviderInstanceAllowed({ allowedProviderInstanceIds: [] }, personal)).toBe(
      false,
    );
    expect(
      isProjectProviderInstanceAllowed({ allowedProviderInstanceIds: [personal] }, personal),
    ).toBe(true);
    expect(isProjectProviderInstanceAllowed({ allowedProviderInstanceIds: [personal] }, work)).toBe(
      false,
    );
  });

  it("prefers an explicit selection, then a live session binding, then the thread selection", () => {
    const base = {
      modelSelection: { instanceId: personal, model: "gpt-5" },
      session: null,
    } as const;
    expect(resolveTurnProviderInstanceId(base, work)).toBe(work);
    expect(resolveTurnProviderInstanceId(base, undefined)).toBe(personal);
    expect(
      resolveTurnProviderInstanceId(
        {
          ...base,
          session: {
            threadId: "thread-1" as never,
            status: "ready",
            providerName: "codex",
            providerInstanceId: work,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: "2026-09-16T00:00:00.000Z" as never,
          },
        },
        undefined,
      ),
    ).toBe(work);
  });
});
