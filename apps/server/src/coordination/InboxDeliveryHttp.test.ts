import { ServerRuntimeStartup } from "../serverRuntimeStartup.ts";
// @effect-diagnostics unsafeEffectTypeAssertion:off - tests inspect registered handlers after supplying their runtime services.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  AuthSessionId,
  EnvironmentHttpApi,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import { inboxDeliveryHttpApiLayer } from "./InboxDeliveryHttp.ts";
import { ServerConfig } from "../config.ts";

// Exercise the actual registered endpoint effects with an authenticated principal,
// filesystem and secret store. Transport authentication is tested by auth/http tests.
const fixture = Effect.gen(function* () {
  const context = yield* Layer.build(
    inboxDeliveryHttpApiLayer.pipe(
      Layer.provide(
        Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
          effect.pipe(
            Effect.provideService(EnvironmentAuthenticatedPrincipal, {
              sessionId: AuthSessionId.make("middleware"),
              subject: "test",
              method: "bearer-access-token",
              scopes: new Set<AuthEnvironmentScope>(),
            }),
          ),
        ),
      ),
      Layer.provide(NodeServices.layer),
    ) as Layer.Layer<never, Error, ServerConfig>,
  );
  const group = context.mapUnsafe.get(EnvironmentHttpApi.groups.coordinator.key) as {
    handlers: Map<
      string,
      {
        handler: (
          input: unknown,
        ) => Effect.Effect<unknown, Error, EnvironmentAuthenticatedPrincipal>;
      }
    >;
  };
  const call = (
    name: string,
    payload: unknown,
    scopes: AuthEnvironmentScope[] = ["access:write", "orchestration:operate"],
  ) =>
    group.handlers
      .get(name)!
      .handler({ payload })
      .pipe(
        Effect.provideService(EnvironmentAuthenticatedPrincipal, {
          sessionId: AuthSessionId.make("test"),
          subject: "test",
          method: "bearer-access-token",
          scopes: new Set(scopes),
        }),
      );
  return { call };
});
const testLayer = ServerConfig.layerTest(process.cwd(), { prefix: "inbox-delivery-http-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
it.layer(testLayer)("Inbox delivery HTTP handlers", (it) => {
  it.effect("delivery status is one health line and its Fix needs operate scope", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture;
        expect(yield* f.call("getDeliveryStatus", undefined, ["orchestration:read"])).toEqual({
          state: "off",
          problems: [],
          heartbeat: 0,
        });
        const fixes: string[] = [];
        const problem = {
          cause: "Can't deliver work for Example: database is locked",
          fix: { id: "reload:example", label: "Try again" },
        };
        const startup = {
          getDeliveryStatus: Effect.succeed({
            state: "problem",
            problems: [problem],
            heartbeat: 4,
          }),
          fixDelivery: (id: string) =>
            Effect.sync(() => {
              fixes.push(id);
              return { fixed: true, message: "Delivery resumed" };
            }),
        } as unknown as ServerRuntimeStartup["Service"];
        const call = (
          name: "getDeliveryStatus" | "fixDelivery",
          payload: unknown,
          scopes: AuthEnvironmentScope[],
        ) =>
          f.call(name, payload, scopes).pipe(Effect.provideService(ServerRuntimeStartup, startup));
        expect(yield* call("getDeliveryStatus", undefined, []).pipe(Effect.result)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "EnvironmentScopeRequiredError" },
        });
        expect(yield* call("getDeliveryStatus", undefined, ["orchestration:read"])).toEqual({
          state: "problem",
          problems: [problem],
          heartbeat: 4,
        });
        expect(
          yield* call("fixDelivery", { id: "reload:example" }, ["orchestration:read"]).pipe(
            Effect.result,
          ),
        ).toMatchObject({ _tag: "Failure", failure: { _tag: "EnvironmentScopeRequiredError" } });
        expect(
          yield* call("fixDelivery", { id: "reload:example" }, ["orchestration:operate"]),
        ).toEqual({ fixed: true, message: "Delivery resumed" });
        expect(fixes).toEqual(["reload:example"]);
      }),
    ),
  );
});
