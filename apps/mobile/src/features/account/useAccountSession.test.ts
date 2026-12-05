// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { AtomRegistry } from "effect/unstable/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const SESSION = { session: "session-1", accountId: "acc_1", expiresAt: "2099-01-01T00:00:00Z" };
const published: unknown[] = [];
const reported: Array<[unknown, string]> = [];

vi.mock("@effect/atom-react", () => ({ useAtomValue: vi.fn() }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: AtomRegistry.make() }));
vi.mock("../../lib/faults", () => ({
  reportFault: (error: unknown, where: string) => {
    reported.push([error, where]);
  },
}));
vi.mock("./accountClient", () => ({
  readAccountSession: () => Promise.resolve(SESSION),
  publishPhoneKey: (session: unknown) => {
    published.push(session);
    return Promise.reject(new Error("offline"));
  },
}));

describe("ensureAccountSessionLoaded", () => {
  it("publishes the phone's key for a session saved by an earlier run, and a failed publish leaves the session in place", async () => {
    const { currentAccountSession, ensureAccountSessionLoaded } =
      await import("./useAccountSession");
    await ensureAccountSessionLoaded();
    expect(published).toEqual([SESSION]);
    expect(currentAccountSession()).toEqual(SESSION);
    await Promise.resolve();
    expect(reported).toEqual([[new Error("offline"), "publish phone key"]]);
  });
});
