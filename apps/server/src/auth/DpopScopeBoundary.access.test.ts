// @effect-diagnostics nodeBuiltinImport:off - Synthetic signing keys exist only inside the test process.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentAuthenticatedPrincipal } from "@t3tools/contracts";
import {
  computeDpopAccessTokenHash,
  computeDpopJwkThumbprint,
  type DpopPublicJwk,
} from "@t3tools/shared/dpop";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import { requireEnvironmentScope } from "./http.ts";

const authLayer = EnvironmentAuth.layer.pipe(
  Layer.provide(SqlitePersistenceMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.identityLayer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "access-dpop-boundary-test-" })),
);

it.layer(NodeServices.layer)("DPoP refusal state boundary", (it) => {
  it.effect(
    "retains replay protection after a scope refusal while leaving grants and protected effects unchanged",
    () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
          namedCurve: "P-256",
        });
        const publicJwk = publicKey.export({ format: "jwk" }) as DpopPublicJwk;
        const thumbprint = computeDpopJwkThumbprint(publicJwk);
        const grant = yield* auth.issuePairingCredential({ scopes: ["orchestration:read"] });
        const token = yield* auth.exchangeBootstrapCredentialForAccessToken(
          grant.credential,
          ["orchestration:read"],
          { deviceType: "desktop", os: "Linux", browser: "Fixture", ipAddress: "127.0.0.1" },
          { proofKeyThumbprint: thumbprint },
        );
        const sessionsBefore = yield* auth.listSessions();
        yield* TestClock.adjust(Duration.minutes(1));
        const now = yield* DateTime.now;
        const url = "https://synthetic.example.test/access-check";
        const transportHeaders = { host: "synthetic.example.test", "x-forwarded-proto": "https" };
        const targetRequest = HttpServerRequest.fromWeb(
          new Request(url, { headers: transportHeaders }),
        );
        const signingUrl = Option.getOrThrow(HttpServerRequest.toURL(targetRequest)).href;
        expect(new URL(signingUrl).hostname).toBe("synthetic.example.test");
        expect(new URL(signingUrl).pathname).toBe("/access-check");
        const makeRequest = (jti: string) => {
          const header = Buffer.from(
            JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk }),
          ).toString("base64url");
          const payload = Buffer.from(
            JSON.stringify({
              htm: "GET",
              htu: signingUrl,
              jti,
              iat: Math.floor(now.epochMilliseconds / 1_000),
              ath: computeDpopAccessTokenHash(token.access_token),
            }),
          ).toString("base64url");
          const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${payload}`), {
            key: privateKey,
            dsaEncoding: "ieee-p1363",
          }).toString("base64url");
          return HttpServerRequest.fromWeb(
            new Request(url, {
              method: "GET",
              headers: {
                ...transportHeaders,
                authorization: `DPoP ${token.access_token}`,
                dpop: `${header}.${payload}.${signature}`,
              },
            }),
          );
        };
        const grantsBefore = yield* auth.listPairingLinks();
        const deniedRequest = makeRequest("synthetic-scope-refusal");
        // Same order as environmentAuthenticatedAuthLayer: authenticate first, then the endpoint scope guard.
        const session = yield* auth.authenticateHttpRequest(deniedRequest);
        let protectedEffects = 0;
        const denied = yield* requireEnvironmentScope("access:write").pipe(
          Effect.andThen(
            Effect.sync(() => {
              protectedEffects += 1;
            }),
          ),
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            ...session,
            scopes: new Set(session.scopes),
          }),
          Effect.flip,
        );
        expect(denied._tag).toBe("EnvironmentScopeRequiredError");
        if (denied._tag === "EnvironmentScopeRequiredError") {
          expect(denied.requiredScope).toBe("access:write");
        }
        expect(protectedEffects).toBe(0);
        expect(yield* auth.listPairingLinks()).toEqual(grantsBefore);
        expect(yield* auth.listSessions()).toEqual(sessionsBefore);
        const replay = yield* auth.authenticateHttpRequest(deniedRequest).pipe(Effect.flip);
        expect(replay._tag).toBe("ServerAuthInvalidCredentialError");
        if (replay._tag === "ServerAuthInvalidCredentialError")
          expect(replay.dpopFailureReason).toBe("replay");
        const allowedSession = yield* auth.authenticateHttpRequest(
          makeRequest("synthetic-granted-read"),
        );
        expect(allowedSession.scopes).toEqual(["orchestration:read"]);
        expect(allowedSession.expiresAt).toEqual(session.expiresAt);
        expect(yield* auth.listSessions()).toEqual(sessionsBefore);
        yield* requireEnvironmentScope("orchestration:read").pipe(
          Effect.andThen(
            Effect.sync(() => {
              protectedEffects += 1;
            }),
          ),
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            ...allowedSession,
            scopes: new Set(allowedSession.scopes),
          }),
        );
        expect(protectedEffects).toBe(1);
      }).pipe(Effect.provide(Layer.merge(authLayer, TestClock.layer()))),
  );
});
