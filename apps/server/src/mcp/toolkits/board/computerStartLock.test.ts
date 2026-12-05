import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { withComputerStartLock } from "./computerStartLock.ts";

describe("computer start lock", () => {
  it("releases the seat lock after a failed start so the next start can run", async () => {
    const locks = new Set<string>();
    const conflict = () => "A desktop start is already in progress for this seat.";

    await expect(
      Effect.runPromise(
        withComputerStartLock(locks, "seat-1", Effect.fail("Boat preflight failed"), conflict),
      ),
    ).rejects.toThrow("Boat preflight failed");

    await expect(
      Effect.runPromise(withComputerStartLock(locks, "seat-1", Effect.succeed("started"), conflict)),
    ).resolves.toBe("started");
    expect(locks.has("seat-1")).toBe(false);
  });
});
