import { describe, expect, it, vi } from "vite-plus/test";

const seen = vi.hoisted(() => ({
  config: undefined as Record<string, unknown> | undefined,
  exchange: undefined as Record<string, unknown> | undefined,
  tokenEndpoint: undefined as string | undefined,
}));

vi.mock("expo-apple-authentication", () => ({}));
vi.mock("expo-web-browser", () => ({ maybeCompleteAuthSession: vi.fn() }));
vi.mock("expo-crypto", () => ({
  getRandomBytes: (length: number) => new Uint8Array(length).fill(7),
}));
vi.mock("expo-auth-session", () => ({
  ResponseType: { Code: "code", IdToken: "id_token" },
  AuthRequest: class {
    codeVerifier = "verifier-1";
    constructor(config: Record<string, unknown>) {
      seen.config = config;
    }
    promptAsync() {
      return Promise.resolve({ type: "success", params: { code: "code-1" } });
    }
  },
  exchangeCodeAsync: (config: Record<string, unknown>, discovery: { tokenEndpoint: string }) => {
    seen.exchange = config;
    seen.tokenEndpoint = discovery.tokenEndpoint;
    return Promise.resolve({ idToken: "id-token-1" });
  },
}));

import { googleCredential } from "./providerSignIn";

describe("googleCredential", () => {
  it("asks Google for a code, then trades it for the ID token", async () => {
    const credential = await googleCredential("123-abc.apps.googleusercontent.com");

    // Google refuses an iOS client that asks for the token itself (unsupported_response_type).
    expect(seen.config).toMatchObject({
      clientId: "123-abc.apps.googleusercontent.com",
      redirectUri: "com.googleusercontent.apps.123-abc:/oauthredirect",
      responseType: "code",
      usePKCE: true,
      extraParams: { nonce: "07".repeat(32) },
    });
    expect(seen.exchange).toEqual({
      clientId: "123-abc.apps.googleusercontent.com",
      code: "code-1",
      redirectUri: "com.googleusercontent.apps.123-abc:/oauthredirect",
      extraParams: { code_verifier: "verifier-1" },
    });
    expect(seen.tokenEndpoint).toBe("https://oauth2.googleapis.com/token");
    expect(credential).toEqual({ idToken: "id-token-1", rawNonce: "07".repeat(32) });
  });

  it("does nothing when the build has no Google client", async () => {
    expect(await googleCredential(undefined)).toBeNull();
  });
});
