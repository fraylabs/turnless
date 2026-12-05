// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import type { AdmissionBarrierState } from "../orchestration/MaintenanceAdmissions.ts";
import { handleDesktopUpdateDrain } from "./updateDrain.ts";

function fixture() {
  let barrier: AdmissionBarrierState = {
    generation: 0,
    paused: false,
    ownerToken: null,
    lastAdmittedSequence: 0,
    changedAt: "now",
  };
  const engine = {
    readAdmissions: Effect.sync(() => barrier),
    pauseAdmissions: (ownerToken: string) =>
      Effect.sync(() => {
        if (barrier.paused && barrier.ownerToken !== ownerToken) throw new Error("Pause conflict");
        if (!barrier.paused)
          barrier = { ...barrier, generation: barrier.generation + 1, paused: true, ownerToken };
        return barrier;
      }),
    resumeAdmissions: (generation: number, ownerToken: string) =>
      Effect.sync(() => {
        expect(generation).toBe(barrier.generation);
        expect(ownerToken).toBe(barrier.ownerToken);
        barrier = { ...barrier, paused: false, ownerToken: null };
        return barrier;
      }),
  };
  let threads = [
    { session: { activeTurnId: "turn", status: "ready" } },
    { session: { activeTurnId: null, status: "starting" } },
    { session: { activeTurnId: null, status: "running" } },
    { session: { activeTurnId: null, status: "ready" } },
    { session: { activeTurnId: "stale", status: "closed" } },
  ];
  let work = { parked: 0, drained: true };
  const reactor = { readMaintenanceWork: Effect.sync(() => work) };
  const providers = {
    listSessions: () =>
      Effect.succeed(
        threads.map((t) => ({
          ...t.session,
          status: t.session.status === "starting" ? "connecting" : t.session.status,
        })) as never,
      ),
  };
  return {
    run: (action: "begin" | "status" | "cancel", token = "update") =>
      Effect.runPromise(handleDesktopUpdateDrain(engine, { action, token }, reactor, providers)),
    barrier: () => barrier,
    setWork: (next: typeof work) => {
      work = next;
    },
    finish: () => {
      threads = [];
    },
  };
}

it("keeps admission paused until every running and starting turn has finished", async () => {
  const f = fixture();
  expect(await f.run("begin")).toEqual({ activeTurns: 3, generation: 1 });
  expect(await f.run("begin")).toEqual({ activeTurns: 3, generation: 1 });
  f.finish();
  expect(await f.run("status")).toEqual({ activeTurns: 0, generation: 1 });
  expect(f.barrier().paused).toBe(true);
  await f.run("cancel");
  expect(f.barrier().paused).toBe(false);
  await f.run("cancel");
});
it("does not let another update release or observe the pause", async () => {
  const f = fixture();
  await f.run("begin");
  await expect(f.run("cancel", "other")).rejects.toThrow("Another maintenance");
  await expect(f.run("status", "other")).rejects.toThrow("Another maintenance");
  expect(f.barrier().paused).toBe(true);
});
it("refuses to install after the drain lease has been cancelled", async () => {
  const f = fixture();
  await f.run("begin");
  await f.run("cancel");
  await expect(f.run("status")).rejects.toThrow("no longer active");
});

it("waits for in-flight provider requests without stalling on parked intents even with no running sessions", async () => {
  const f = fixture();
  f.finish();
  f.setWork({ parked: 0, drained: false });
  expect((await f.run("begin")).activeTurns).toBeGreaterThan(0);
  f.setWork({ parked: 2, drained: true });
  expect((await f.run("status")).activeTurns).toBe(0);
  f.setWork({ parked: 0, drained: true });
  expect((await f.run("status")).activeTurns).toBe(0);
});
