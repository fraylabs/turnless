// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vite-plus/test";

import { createPairingKeys } from "../../../../turnless/relay/src/e2e.ts";
import { verifyRelayKeyRecord } from "../../../../turnless/relay/src/relayKeys.ts";
import {
  AccountSignInError,
  accountState,
  buildAuthorizationRequest,
  emailFromIdToken,
  exchangeGoogleCode,
  publishMacRelayKey,
  readAccountsOrigin,
  readGoogleDesktopClient,
  signInFailureReason,
  signInWithGoogle,
  signInWithAppleInBrowser,
  signInWithGoogleInBrowser,
  startEmailSignIn,
  verifyEmailSignIn,
} from "./accountSignIn.ts";

const client = { clientId: "mac-client.apps.googleusercontent.com", clientSecret: "GOCSPX-test-secret" };
const redirectUri = "http://127.0.0.1:53000/google-callback";

const identity = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("readGoogleDesktopClient", () => {
  it("reads the client ID and secret embedded at build time", () => {
    expect(readGoogleDesktopClient(JSON.stringify(client))).toEqual(client);
  });

  it("refuses a missing, malformed, or incomplete client", () => {
    for (const value of ["", "not json", JSON.stringify({ clientId: "x" }), JSON.stringify({ clientId: "", clientSecret: "y" })]) {
      expect(() => readGoogleDesktopClient(value)).toThrow(AccountSignInError);
    }
  });

  it("reads the accounts origin and refuses a missing one", () => {
    expect(readAccountsOrigin({ TURNLESS_ACCOUNTS_ORIGIN: " https://accounts.example " })).toBe("https://accounts.example");
    expect(() => readAccountsOrigin({}, "")).toThrow("accounts_unconfigured");
  });

  it("falls back to the brand's accounts host when no origin is set", () => {
    expect(readAccountsOrigin({}, "accounts.turnless.sh")).toBe("https://accounts.turnless.sh");
  });

  it("names the setup gap even when the error arrives wrapped", () => {
    const wrapped = { _tag: "AccountSignInAttemptFailed", cause: new AccountSignInError("google_client_unconfigured") };
    expect(signInFailureReason(wrapped)).toBe("Google sign-in isn't set up in this build.");
  });
});

describe("buildAuthorizationRequest", () => {
  it("sends PKCE S256 with a challenge that matches the verifier, plus a nonce and state", () => {
    const request = buildAuthorizationRequest({ client, redirectUri });
    const url = new URL(request.url);
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("client_id")).toBe(client.clientId);
    expect(url.searchParams.get("redirect_uri")).toBe(redirectUri);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    const challenge = createHash("sha256").update(request.verifier).digest("base64url");
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
    expect(url.searchParams.get("nonce")).toBe(request.nonce);
    expect(request.nonce.length).toBeGreaterThanOrEqual(16);
    expect(url.searchParams.get("state")).toBe(request.state);
  });

  it("gives every attempt a fresh verifier, nonce, and state", () => {
    const a = buildAuthorizationRequest({ client, redirectUri });
    const b = buildAuthorizationRequest({ client, redirectUri });
    expect(a.verifier).not.toBe(b.verifier);
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.state).not.toBe(b.state);
  });
});

describe("exchangeGoogleCode", () => {
  it("sends the code, the verifier, and the client secret, and returns the ID token", async () => {
    let sent: { url: string; body: URLSearchParams } | undefined;
    const fake = (async (url: URL | string, init?: RequestInit) => {
      sent = { url: String(url), body: new URLSearchParams(String(init?.body)) };
      return jsonResponse({ id_token: "id.token.value" });
    }) as typeof fetch;

    const token = await exchangeGoogleCode({ client, code: "auth-code", verifier: "v".repeat(43), redirectUri, fetch: fake });

    expect(token).toBe("id.token.value");
    expect(sent?.url).toBe("https://oauth2.googleapis.com/token");
    expect(sent?.body.get("code")).toBe("auth-code");
    expect(sent?.body.get("client_secret")).toBe(client.clientSecret);
    expect(sent?.body.get("code_verifier")).toBe("v".repeat(43));
    expect(sent?.body.get("grant_type")).toBe("authorization_code");
  });

  it("throws when Google refuses the exchange", async () => {
    const refuse = (async () => jsonResponse({ error: "invalid_grant" }, 400)) as unknown as typeof fetch;
    await expect(
      exchangeGoogleCode({ client, code: "bad", verifier: "v".repeat(43), redirectUri, fetch: refuse }),
    ).rejects.toThrow("google_token_exchange_failed");
  });
});

describe("signInWithGoogle", () => {
  it("posts the ID token with its nonce and returns the session", async () => {
    let body: Record<string, unknown> = {};
    const fake = (async (url: URL | string, init?: RequestInit) => {
      expect(String(url)).toBe("https://accounts.example/v1/auth/google");
      body = JSON.parse(String(init?.body));
      return jsonResponse({ session: "s".repeat(43), accountId: "acc_1", expiresAt: "2027-01-01T00:00:00.000Z" });
    }) as typeof fetch;

    const result = await signInWithGoogle({
      accountsOrigin: "https://accounts.example",
      idToken: "id.token",
      nonce: "n".repeat(22),
      deviceName: "Alex's Mac",
      fetch: fake,
    });

    expect(result.session).toBe("s".repeat(43));
    expect(result.accountId).toBe("acc_1");
    expect(body).toEqual({
      idToken: "id.token",
      nonce: "n".repeat(22),
      device: { name: "Alex's Mac", platform: "macos" },
    });
  });

  it("surfaces the accounts error code", async () => {
    const refuse = (async () => jsonResponse({ error: "email_unverified" }, 401)) as unknown as typeof fetch;
    await expect(
      signInWithGoogle({ accountsOrigin: "https://accounts.example", idToken: "t", nonce: "n".repeat(22), deviceName: "Mac", fetch: refuse }),
    ).rejects.toThrow("email_unverified");
  });
});

describe("publishMacRelayKey", () => {
  it("publishes a relay key that a phone verifies, under the session", async () => {
    const id = identity();
    const x25519 = createPairingKeys().publicKey;
    let auth = "";
    let record: Parameters<typeof verifyRelayKeyRecord>[0] | undefined;
    const fake = (async (_url: URL | string, init?: RequestInit) => {
      auth = (init?.headers as Record<string, string>).authorization ?? "";
      const sent = JSON.parse(String(init?.body));
      record = {
        mac_id: sent.macId,
        relay_slug: sent.relaySlug,
        ed25519_public: sent.ed25519Public,
        x25519_public: sent.x25519Public,
        signature: sent.signature,
        updated_at: 1,
      };
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    await publishMacRelayKey({
      accountsOrigin: "https://accounts.example",
      session: "s".repeat(43),
      publicKeyPem: id.publicKeyPem,
      privateKeyPem: id.privateKeyPem,
      relaySlug: "k7m2q9x4p8rt",
      x25519Public: x25519,
      fetch: fake,
    });

    expect(auth).toBe(`Bearer ${"s".repeat(43)}`);
    expect(record).toBeDefined();
    expect(verifyRelayKeyRecord(record!)).toBe(true);
    const spki = Buffer.from(record!.ed25519_public, "base64");
    const signed = Buffer.from(JSON.stringify({ macId: record!.mac_id, relaySlug: record!.relay_slug, x25519Public: x25519 }));
    expect(verify(null, signed, { key: spki, format: "der", type: "spki" }, Buffer.from(record!.signature, "base64"))).toBe(true);
  });
});

describe("signInWithGoogleInBrowser", () => {
  it("runs the loopback round trip and returns the session", async () => {
    const fake = (async (url: URL | string, init?: RequestInit) => {
      const target = String(url);
      if (target === "https://oauth2.googleapis.com/token") {
        expect(new URLSearchParams(String(init?.body)).get("code")).toBe("code-from-google");
        return jsonResponse({ id_token: "id.token" });
      }
      return jsonResponse({ session: "s".repeat(43), accountId: "acc_9", expiresAt: "2027-01-01T00:00:00.000Z" });
    }) as typeof fetch;

    const openUrl = async (authorizeUrl: string) => {
      // Stands in for the browser: Google redirects back to the loopback listener with code and state.
      const url = new URL(authorizeUrl);
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", "code-from-google");
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      // @effect-diagnostics globalFetch:off - exercise the ephemeral loopback callback listener in this integration test.
      await globalThis.fetch(back);
    };

    const result = await signInWithGoogleInBrowser({
      client,
      accountsOrigin: "https://accounts.example",
      deviceName: "Mac",
      openUrl,
      fetch: fake,
    });
    expect(result.accountId).toBe("acc_9");
    // A token whose claims can't be read still signs in; there is just no address to show.
    expect(result.email).toBeNull();
  });

  it("refuses a redirect whose state belongs to another attempt", async () => {
    const openUrl = async (authorizeUrl: string) => {
      const back = new URL(new URL(authorizeUrl).searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", "code");
      back.searchParams.set("state", "someone-else");
      // @effect-diagnostics globalFetch:off - exercise the ephemeral loopback callback listener in this integration test.
      await globalThis.fetch(back);
    };
    await expect(
      signInWithGoogleInBrowser({ client, accountsOrigin: "https://accounts.example", deviceName: "Mac", openUrl, fetch: globalThis.fetch }),
    ).rejects.toThrow("google_state_mismatch");
  });
});

describe("signInFailureReason", () => {
  it("says what to do for each sign-in failure and never shows the raw code", () => {
    expect(signInFailureReason(new AccountSignInError("google_sign_in_cancelled"))).toBe(
      "Sign-in was cancelled.",
    );
    expect(signInFailureReason(new AccountSignInError("google_sign_in_timed_out"))).toBe(
      "Sign-in timed out. Try again.",
    );
    expect(signInFailureReason(new AccountSignInError("google_client_unconfigured"))).toBe(
      "Google sign-in isn't set up in this build.",
    );
    expect(signInFailureReason(new Error("socket hang up"))).toBe(
      "Couldn't sign in to Turnless. Try again.",
    );
  });
});

const idTokenWith = (claims: unknown) =>
  ["header", Buffer.from(JSON.stringify(claims)).toString("base64url"), "signature"].join(".");

describe("emailFromIdToken", () => {
  it("reads the address Google put in the token", () => {
    expect(emailFromIdToken(idTokenWith({ sub: "1", email: "scout@example.com" }))).toBe(
      "scout@example.com",
    );
  });

  it("gives nothing for a token without a readable address", () => {
    for (const token of [
      "",
      "id.token",
      idTokenWith({ sub: "1" }),
      idTokenWith({ email: 7 }),
      idTokenWith({ email: "no-at" }),
    ]) {
      expect(emailFromIdToken(token)).toBeNull();
    }
  });
});

describe("accountState", () => {
  const now = Date.parse("2026-11-27T00:00:00.000Z");
  const stored = { accountsOrigin: "https://accounts.example", session: "s".repeat(43) };

  it("is signed out with nothing stored", () => {
    expect(accountState(null, now)).toEqual({ signedIn: false, email: null });
  });

  it("is signed in from the stored session, with the address when there is one", () => {
    expect(
      accountState(
        { ...stored, email: "scout@example.com", expiresAt: "2027-01-01T00:00:00.000Z" },
        now,
      ),
    ).toEqual({
      signedIn: true,
      email: "scout@example.com",
    });
  });

  it("reads a session stored before addresses were kept as signed in", () => {
    expect(accountState(stored, now)).toEqual({ signedIn: true, email: null });
  });

  it("reads an expired session as signed out", () => {
    expect(
      accountState(
        { ...stored, email: "scout@example.com", expiresAt: "2026-11-26T00:00:00.000Z" },
        now,
      ),
    ).toEqual({
      signedIn: false,
      email: null,
    });
  });
});

describe("signInWithAppleInBrowser", () => {
  // Accounts' start page sends a working setup on to Apple.
  const startsAtApple = (async (_url: URL | string, init?: RequestInit) => {
    expect(init?.redirect).toBe("manual");
    return new Response(null, {
      status: 302,
      headers: { location: "https://appleid.apple.com/auth/authorize" },
    });
  }) as typeof fetch;
  // Stands in for accounts' return page, which posts the result to the Mac's loopback as a form.
  const postBack = async (
    startUrl: string,
    fields: (clientState: string) => Record<string, string>,
  ) => {
    const start = new URL(startUrl);
    expect(start.origin + start.pathname).toBe("https://accounts.example/v1/auth/apple/start");
    const redirect = start.searchParams.get("redirect_uri") ?? "";
    expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/apple-callback$/);
    const clientState = start.searchParams.get("client_state") ?? "";
    // Accounts only takes a 43-character state, the same as 32 random bytes in base64url.
    expect(clientState).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // @effect-diagnostics globalFetch:off - exercise the ephemeral loopback callback listener in this integration test.
    return globalThis.fetch(redirect, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields(clientState)).toString(),
    });
  };

  it("opens accounts' Apple page with the loopback address and takes the posted session", async () => {
    const result = await signInWithAppleInBrowser({
      accountsOrigin: "https://accounts.example",
      fetch: startsAtApple,
      openUrl: async (url) => {
        await postBack(url, (client_state) => ({
          session: "s".repeat(43),
          accountId: "acc_apple",
          expiresAt: "2027-03-01T00:00:00.000Z",
          client_state,
        }));
      },
    });
    expect(result).toEqual({
      session: "s".repeat(43),
      accountId: "acc_apple",
      expiresAt: "2027-03-01T00:00:00.000Z",
      email: null,
    });
  });

  it("names a cancel at Apple as a cancel", async () => {
    await expect(
      signInWithAppleInBrowser({
        accountsOrigin: "https://accounts.example",
        fetch: startsAtApple,
        openUrl: async (url) => {
          await postBack(url, (client_state) => ({ error: "cancelled", client_state }));
        },
      }),
    ).rejects.toThrow("apple_sign_in_cancelled");
  });

  it("ignores a post from another attempt and keeps waiting", async () => {
    await expect(
      signInWithAppleInBrowser({
        accountsOrigin: "https://accounts.example",
        fetch: startsAtApple,
        timeoutMs: 300,
        openUrl: async (url) => {
          const response = await postBack(url, () => ({
            session: "s".repeat(43),
            accountId: "acc_other",
            client_state: "x".repeat(43),
          }));
          expect(response.status).toBe(400);
        },
      }),
    ).rejects.toThrow("apple_sign_in_timed_out");
  });

  it("names accounts' refusal at once and opens no browser", async () => {
    const opened: string[] = [];
    await expect(
      signInWithAppleInBrowser({
        accountsOrigin: "https://accounts.example",
        fetch: (async (_url: URL | string, _init?: RequestInit) =>
          Response.json({ error: "apple_unconfigured" }, { status: 503 })) as typeof fetch,
        openUrl: async (url) => {
          opened.push(url);
        },
      }),
    ).rejects.toThrow("apple_unconfigured");
    expect(opened).toEqual([]);
  });
});

describe("email sign-in", () => {
  it("asks accounts to mail a code to the address as accounts reads it", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fake = (async (url: URL | string, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(null, { status: 202 });
    }) as typeof fetch;
    await startEmailSignIn({
      accountsOrigin: "https://accounts.example",
      email: "  Pat@Example.COM ",
      fetch: fake,
    });
    expect(calls).toEqual([
      { url: "https://accounts.example/v1/auth/start", body: { email: "pat@example.com" } },
    ]);
  });

  it("refuses an address accounts would ignore, before sending anything", async () => {
    const fake = (async (_url: URL | string, _init?: RequestInit): Promise<Response> => {
      throw new Error("no call expected");
    }) as typeof fetch;
    await expect(
      startEmailSignIn({ accountsOrigin: "https://accounts.example", email: "pat", fetch: fake }),
    ).rejects.toThrow("email_invalid");
  });

  it("trades the code for a session as this Mac", async () => {
    let sent: unknown;
    const fake = (async (url: URL | string, init?: RequestInit) => {
      expect(String(url)).toBe("https://accounts.example/v1/auth/verify");
      sent = JSON.parse(String(init?.body));
      return jsonResponse({
        session: "s".repeat(43),
        accountId: "acc_mail",
        expiresAt: "2027-03-01T00:00:00.000Z",
      });
    }) as typeof fetch;
    const result = await verifyEmailSignIn({
      accountsOrigin: "https://accounts.example",
      email: "Pat@example.com",
      code: "123 456",
      deviceName: "Mac",
      fetch: fake,
    });
    expect(sent).toEqual({
      email: "pat@example.com",
      code: "123456",
      device: { name: "Mac", platform: "macos" },
    });
    expect(result).toEqual({
      session: "s".repeat(43),
      accountId: "acc_mail",
      expiresAt: "2027-03-01T00:00:00.000Z",
      email: "pat@example.com",
    });
  });

  it("passes on accounts' reason for a wrong code", async () => {
    const fake = (async (_url: URL | string, _init?: RequestInit) =>
      jsonResponse({ error: "invalid_code" }, 401)) as typeof fetch;
    const attempt = verifyEmailSignIn({
      accountsOrigin: "https://accounts.example",
      email: "pat@example.com",
      code: "000000",
      deviceName: "Mac",
      fetch: fake,
    });
    await expect(attempt).rejects.toThrow("invalid_code");
    expect(signInFailureReason(await attempt.catch((e: unknown) => e))).toBe(
      "That code didn't work. Check it, or send a new one.",
    );
  });
});
