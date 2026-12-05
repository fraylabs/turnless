import type { TurnlessHumanSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isFresh, refreshDelay, REFRESH_INTERVAL_MS, sameSnapshot } from "./refresh";

const ready = (epoch: string, revision: string, lastActiveAt = "t0", name = "Builder") =>
  ({
    status: "ready",
    context: { epoch },
    revision,
    capturedAt: revision,
    agents: [{ threadId: "a", name, lastActiveAt }],
    inbox: [],
  }) as unknown as TurnlessHumanSnapshot;

describe("refreshDelay", () => {
  it("reads at once the first time and after the interval", () => {
    expect(refreshDelay(null, 10_000)).toBe(0);
    expect(refreshDelay(1_000, 1_000 + REFRESH_INTERVAL_MS + 1)).toBe(0);
  });

  it("waits out the rest of the interval after a recent read", () => {
    expect(refreshDelay(1_000, 2_000)).toBe(REFRESH_INTERVAL_MS - 1_000);
  });
});

it("isFresh", () => {
  expect(isFresh(null, 0)).toBe(false);
  expect(isFresh(1_000, 2_000)).toBe(true);
  expect(isFresh(1_000, 9_000)).toBe(false);
});

describe("sameSnapshot", () => {
  it("matches only the same revision under the same session", () => {
    expect(sameSnapshot(ready("e1", "7"), ready("e1", "7"))).toBe(true);
    expect(sameSnapshot(ready("e1", "7"), ready("e1", "8", "t0", "Renamed"))).toBe(false);
    expect(sameSnapshot(ready("e1", "7"), ready("e2", "7"))).toBe(false);
    expect(sameSnapshot(null, ready("e1", "7"))).toBe(false);
  });

  it("ignores a new revision that only moved lastActiveAt", () => {
    expect(sameSnapshot(ready("e1", "7", "t0"), ready("e1", "8", "t1"))).toBe(true);
  });
});
