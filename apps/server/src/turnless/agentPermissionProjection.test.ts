import { describe, expect, it, vi } from "vite-plus/test";
import { createAgentPermissionProjectionCache } from "./agentPermissionProjection.ts";

describe("createAgentPermissionProjectionCache", () => {
  it("returns immediately, serves stale data while refreshing, and refreshes after 60 seconds", async () => {
    let now = 0;
    let resolve!: (value: string) => void;
    let calls = 0;
    const cache = createAgentPermissionProjectionCache<string>(60_000, () => now);
    const load = () => {
      calls++;
      return new Promise<string>((done) => { resolve = done; });
    };

    expect(cache.get("team", load)).toBeUndefined();
    expect(calls).toBe(1);
    resolve("first");
    await vi.waitFor(() => expect(cache.get("team", load)).toBe("first"));

    now = 60_000;
    expect(cache.get("team", load)).toBe("first");
    expect(calls).toBe(2);
    resolve("second");
    await vi.waitFor(() => expect(cache.get("team", load)).toBe("second"));
  });

  it("keeps the last projection if a refresh fails", async () => {
    let now = 0;
    const cache = createAgentPermissionProjectionCache<string>(60_000, () => now);
    expect(cache.get("team", () => Promise.resolve("saved"))).toBeUndefined();
    await vi.waitFor(() => expect(cache.get("team", () => Promise.resolve("unused"))).toBe("saved"));
    now = 60_000;
    expect(cache.get("team", () => Promise.reject(new Error("offline")))).toBe("saved");
    await Promise.resolve();
    expect(cache.get("team", () => Promise.resolve("unused"))).toBe("saved");
  });
});
