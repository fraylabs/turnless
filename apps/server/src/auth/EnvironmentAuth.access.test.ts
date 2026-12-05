import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const authLayer = EnvironmentAuth.layer.pipe(
  Layer.provide(SqlitePersistenceMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.identityLayer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "access-pairing-test-" })),
);
const metadata = {
  deviceType: "desktop" as const,
  os: "Linux",
  browser: "Fixture",
  ipAddress: "127.0.0.1",
};
it.layer(NodeServices.layer)("pairing scope refusal preserves the granted credential", (it) => {
  for (const kind of ["pairing-credential", "pairing-link"] as const) {
    it.effect(`refused scope elevation leaves a ${kind} intact for its allowed exchange`, () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const issued =
          kind === "pairing-credential"
            ? yield* auth.issuePairingCredential({ scopes: ["orchestration:read"] })
            : yield* auth.createPairingLink({
                scopes: ["orchestration:read"],
                subject: "one-time-token",
                label: "Synthetic access test",
              });
        const linksBefore = yield* auth.listPairingLinks();
        const sessionsBefore = yield* auth.listSessions();
        const denial = yield* auth
          .exchangeBootstrapCredentialForAccessToken(issued.credential, ["access:write"], metadata)
          .pipe(Effect.flip);
        expect(denial._tag).toBe("ServerAuthScopeNotGrantedError");
        expect(yield* auth.listPairingLinks()).toEqual(linksBefore);
        expect(yield* auth.listSessions()).toEqual(sessionsBefore);
        const allowed = yield* auth.exchangeBootstrapCredentialForAccessToken(
          issued.credential,
          ["orchestration:read"],
          metadata,
        );
        expect(allowed.scope).toBe("orchestration:read");
      }).pipe(Effect.provide(authLayer)),
    );
  }
});
