// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { AuthRelayWriteScope, AuthSessionId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { deliveredSecrets, mayRevealDeliveredSecret } from "./deliveredSecretsRpc.ts";

const desktop: AuthenticatedSession = {
  sessionId: AuthSessionId.make("fixture-session"),
  subject: "desktop-bootstrap",
  method: "bearer-access-token",
  scopes: [AuthRelayWriteScope],
};

describe("184 desktop-only secret reveal", () => {
  it.effect("requires both desktop-issued authority and the app origin", () =>
    Effect.gen(function* () {
      expect(mayRevealDeliveredSecret(desktop, "t3code://app")).toBe(true);
      for (const [session, origin] of [
        [desktop, "https://browser.example.invalid"],
        [{ ...desktop, subject: "phone-pairing" }, "t3code://app"],
        [{ ...desktop, method: "browser-session-cookie" }, "t3code://app"],
        [{ ...desktop, scopes: [] }, "t3code://app"],
        [desktop, undefined],
      ] satisfies ReadonlyArray<readonly [AuthenticatedSession, string | undefined]>) {
        const result = yield* deliveredSecrets
          .reveal("sec_" + "0".repeat(24), session, origin)
          .pipe(Effect.result);
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            message: "Reveal is available only in the local Turnless desktop app.",
          },
        });
      }
    }),
  );
});
