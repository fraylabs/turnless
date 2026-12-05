import { expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { systemResumeWakeups } from "./systemWakeups.ts";

it("reconnects after a native system resume even if visibility did not change", async () => {
  let resume: (() => void) | undefined;
  let unsubscribed = false;
  const fiber = Effect.runFork(
    systemResumeWakeups((listener) => {
      resume = listener;
      return () => {
        unsubscribed = true;
      };
    }).pipe(Stream.take(1), Stream.runCollect),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(resume).toBeTypeOf("function");
  resume!();
  expect(await Effect.runPromise(Fiber.join(fiber))).toEqual(["application-active-reconnect"]);
  expect(unsubscribed).toBe(true);
});

it("remains compatible with older shells without a native resume event", async () => {
  expect(await Effect.runPromise(Stream.runCollect(systemResumeWakeups(undefined)))).toEqual([]);
});
