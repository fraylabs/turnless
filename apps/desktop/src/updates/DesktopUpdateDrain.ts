// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { DesktopUpdateDrainInput, DesktopUpdateDrainResult } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Schedule from "effect/Schedule";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";

export class DesktopUpdateDrainError extends Schema.TaggedErrorClass<DesktopUpdateDrainError>()(
  "DesktopUpdateDrainError",
  { cause: Schema.Defect() },
) {
  override get message() {
    if (this.cause === "Update cancelled.") return "Update cancelled. Agent work continues.";
    return "Could not safely wait for agent turns to finish. The update was not installed; try restarting to update again.";
  }
}
export class DesktopUpdateDrain extends Context.Service<
  DesktopUpdateDrain,
  {
    readonly cancel: Effect.Effect<boolean>;
    readonly wait: Effect.Effect<void, DesktopUpdateDrainError, Scope.Scope>;
  }
>()("@t3tools/desktop/updates/DesktopUpdateDrain") {}

export const make = Effect.gen(function* () {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  const crypto = yield* Crypto.Crypto;
  const httpClient = yield* HttpClient.HttpClient;
  const pendingToken = yield* Ref.make(Option.none<string>());
  const cancellation = yield* Ref.make(Option.none<Deferred.Deferred<void>>());
  const wait = Effect.gen(function* () {
    const signal = yield* Deferred.make<void>();
    yield* Ref.set(cancellation, Option.some(signal));
    yield* Effect.addFinalizer(() => Ref.set(cancellation, Option.none()));
    const instance = yield* pool.primary;
    const config = yield* instance.currentConfig;
    if (Option.isNone(config))
      return yield* new DesktopUpdateDrainError({ cause: "Backend is unavailable." });
    const bearer = yield* auth.getBearerToken;
    const prior = yield* Ref.get(pendingToken);
    const token = Option.isSome(prior) ? prior.value : yield* crypto.randomUUIDv4;
    yield* Ref.set(pendingToken, Option.some(token));
    const url = new URL("/api/orchestration/desktop-update-drain", config.value.httpBaseUrl);
    const request = (action: "begin" | "status" | "cancel") =>
      HttpClientRequest.post(url.href).pipe(
        HttpClientRequest.bearerToken(bearer),
        HttpClientRequest.schemaBodyJson(DesktopUpdateDrainInput)({ action, token }),
        Effect.flatMap(httpClient.execute),
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(DesktopUpdateDrainResult)),
        Effect.timeout("10 seconds"),
        Effect.mapError((cause) => new DesktopUpdateDrainError({ cause })),
      );
    // Register cleanup before beginning: an uncertain response may still have paused admission.
    yield* Effect.addFinalizer(() =>
      request("cancel").pipe(
        Effect.retry({ times: 2, schedule: Schedule.exponential("250 millis") }),
        Effect.andThen(Ref.set(pendingToken, Option.none())),
        // Retain the token if cleanup is uncertain, so the next attempt reconciles
        // the same pause instead of fighting an orphaned maintenance owner.
        Effect.ignore,
      ),
    );
    let status = yield* request("begin");
    const drained = yield* Effect.gen(function* () {
      while (status.activeTurns > 0) {
        yield* Effect.sleep(Duration.seconds(1));
        status = yield* request("status");
      }
    }).pipe(
      Effect.raceFirst(
        Deferred.await(signal).pipe(
          Effect.andThen(Effect.fail(new DesktopUpdateDrainError({ cause: "Update cancelled." }))),
        ),
      ),
      Effect.timeoutOption(Duration.minutes(30)),
    );
    yield* Ref.set(cancellation, Option.none());
    if (Option.isNone(drained))
      return yield* new DesktopUpdateDrainError({ cause: "Agent turns are still running." });
  }).pipe(
    Effect.mapError((cause) =>
      Schema.is(DesktopUpdateDrainError)(cause) ? cause : new DesktopUpdateDrainError({ cause }),
    ),
  );
  const cancel = Effect.gen(function* () {
    const signal = yield* Ref.get(cancellation);
    return Option.isSome(signal) ? yield* Deferred.succeed(signal.value, undefined) : false;
  });
  return DesktopUpdateDrain.of({ wait, cancel });
});
export const layer = Layer.effect(DesktopUpdateDrain, make);
