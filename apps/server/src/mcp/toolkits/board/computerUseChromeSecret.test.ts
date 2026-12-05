import { expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import type { ThreadId } from "@t3tools/contracts";
import { clearMcpProviderSession, setMcpProviderSession } from "../../McpProviderSession.ts";
import {
  computerChromeKeyCapture,
  computerChromeKeyCaptureArm,
  computerChromeSecretCreate,
  computerChromeSecretType,
  computerChromeWindowOpen,
  computerChromeDesktopWindow,
} from "./computerUseChromeSecret.ts";
import { computerChromePrivateInputFailureDetail } from "./computerUseErrors.ts";

const threadId = "chrome-secret-create-contract-test" as ThreadId;
const json = Schema.fromJsonString(Schema.Unknown);

it("accepts only a verified numeric window id from the host", async () => {
  const originalFetch = globalThis.fetch;
  setMcpProviderSession({ environmentId: "env" as never, threadId, providerSessionId: "session",
    providerInstanceId: "provider" as never, endpoint: "http://127.0.0.1/mcp",
    authorizationHeader: "Bearer test", actasVault: { url: "http://127.0.0.1/vault", token: "synthetic" } });
  let result: unknown = { windowId: "w-4242" };
  globalThis.fetch = Object.assign(async () => new Response(JSON.stringify({ result }), { status: 200 }), { preconnect: () => {} });
  try {
    expect(await computerChromeDesktopWindow(threadId)).toBe("w-4242");
    result = { windowId: null };
    expect(await computerChromeDesktopWindow(threadId)).toBeNull();
    for (const windowId of ["w-0", "w-4294967296", "w-123;bad", "w3"]) {
      result = { windowId };
      await expect(computerChromeDesktopWindow(threadId)).rejects.toThrow("invalid agent profile window");
    }
  } finally { globalThis.fetch = originalFetch; clearMcpProviderSession(threadId); }
});

it("preserves the fixed wrong-seat reason through the host boundary", async () => {
  const originalFetch = globalThis.fetch;
  setMcpProviderSession({
    environmentId: "env" as never,
    threadId,
    providerSessionId: "session",
    providerInstanceId: "provider" as never,
    endpoint: "http://127.0.0.1/mcp",
    authorizationHeader: "Bearer synthetic-fixture",
    actasVault: { url: "http://127.0.0.1/vault", token: "synthetic-fixture" },
  });
  globalThis.fetch = Object.assign(
    async () =>
      new Response(
        Schema.encodeSync(json)({
          error: "must not cross boundary",
          reasonCategory: "host_grant",
          reasonCode: "private_handle_wrong_seat",
        }),
        { status: 403 },
      ),
    { preconnect: () => {} },
  );
  try {
    await expect(computerChromeSecretType({ threadId, handle: "A".repeat(43) })).rejects.toThrow(
      "Private Chrome input was refused (host_grant:private_handle_wrong_seat).",
    );
    expect(
      computerChromePrivateInputFailureDetail(
        "Private Chrome input was refused (host_grant:private_handle_wrong_seat).",
      ),
    ).toBe(
      "Private Chrome input was refused by the host (reason: host_grant; detail: private_handle_wrong_seat).",
    );
  } finally {
    globalThis.fetch = originalFetch;
    clearMcpProviderSession(threadId);
  }
});

it("returns the host's opaque handle for a configured site page URL", async () => {
  const originalFetch = globalThis.fetch;
  let body: unknown;
  setMcpProviderSession({
    environmentId: "env" as never,
    threadId,
    providerSessionId: "session",
    providerInstanceId: "provider" as never,
    endpoint: "http://127.0.0.1/mcp",
    authorizationHeader: "Bearer test",
    actasVault: { url: "http://127.0.0.1/vault", token: "host-capability-test" },
  });
  const fakeFetch: typeof fetch = Object.assign(
    async (_input: string | Request | URL, init?: RequestInit) => {
      body = Schema.decodeUnknownSync(json)(String(init?.body));
      return new Response(
        Schema.encodeSync(json)({
          result: { handle: "A".repeat(43), expiresAt: "2026-10-23T00:00:00.000Z", kind: "email" },
        }),
        { status: 200 },
      );
    },
    { preconnect: () => {} },
  );
  globalThis.fetch = fakeFetch;

  try {
    await expect(
      computerChromeSecretCreate({
        threadId,
        siteId: "expo-turnless",
        kind: "email",
        observedOrigin: "https://expo.dev/signup",
      }),
    ).resolves.toEqual({
      handle: "A".repeat(43),
      expiresAt: "2026-10-23T00:00:00.000Z",
      kind: "email",
    });
    expect(body).toEqual({
      operation: "chrome-secret-create",
      siteId: "expo-turnless",
      kind: "email",
      observedOrigin: "https://expo.dev/signup",
    });
  } finally {
    globalThis.fetch = originalFetch;
    clearMcpProviderSession(threadId);
  }
});

it("asks the host to open only the configured site's window", async () => {
  const originalFetch = globalThis.fetch;
  const timeout = vi.spyOn(AbortSignal, "timeout");
  let body: unknown;
  setMcpProviderSession({
    environmentId: "env" as never,
    threadId,
    providerSessionId: "session",
    providerInstanceId: "provider" as never,
    endpoint: "http://127.0.0.1/mcp",
    authorizationHeader: "Bearer test",
    actasVault: { url: "http://127.0.0.1/vault", token: "host-capability-test" },
  });
  let reply: unknown = { result: { opened: true } };
  globalThis.fetch = Object.assign(
    async (_input: string | Request | URL, init?: RequestInit) => {
      body = Schema.decodeUnknownSync(json)(String(init?.body));
      return new Response(Schema.encodeSync(json)(reply), { status: 200 });
    },
    { preconnect: () => {} },
  );
  try {
    await expect(computerChromeWindowOpen({ threadId, siteId: "cloudflare" })).resolves.toEqual({ opened: true, profileConfirmed: false });
    expect(body).toEqual({ operation: "chrome-window-open", siteId: "cloudflare" });
    expect(timeout).toHaveBeenCalledWith(180_000);
    reply = { result: { opened: true, profileConfirmed: true } };
    await expect(computerChromeWindowOpen({ threadId, siteId: "cloudflare" })).resolves.toEqual({ opened: true, profileConfirmed: true });
    const profileCheck = { avatarWindowsBefore: 1, avatarWindowsAfter: 1, chromeWindowsBefore: 2, chromeWindowsAfter: 3,
      newWindowKind: "browser", newWindowAvatar: "Someone else" } as const;
    reply = { result: { opened: true, profileConfirmed: false, profileCheck } };
    await expect(computerChromeWindowOpen({ threadId, siteId: "cloudflare" })).resolves.toEqual({ opened: true, profileConfirmed: false, profileCheck });
    reply = { result: { opened: true, profileConfirmed: false, profileCheck: { ...profileCheck,
      newWindowAvatar: "Someone (someone@example.com)" } } };
    await expect(computerChromeWindowOpen({ threadId, siteId: "cloudflare" })).resolves.toEqual({ opened: true, profileConfirmed: false,
      profileCheck: { ...profileCheck, newWindowAvatar: "Someone ([email])" } });
    // A picker or dialog has no avatar.
    reply = { result: { opened: true, profileConfirmed: false, profileCheck: { ...profileCheck, newWindowKind: "other", newWindowAvatar: null } } };
    await expect(computerChromeWindowOpen({ threadId, siteId: "cloudflare" })).resolves.toEqual({ opened: true, profileConfirmed: false,
      profileCheck: { ...profileCheck, newWindowKind: "other", newWindowAvatar: null } });
    // An older toolbar dump is dropped, not passed on.
    reply = { result: { opened: true, profileConfirmed: false, profileCheck: { ...profileCheck, newWindowKind: "toolbar" } } };
    await expect(computerChromeWindowOpen({ threadId, siteId: "cloudflare" })).resolves.toEqual({ opened: true, profileConfirmed: false });
    // A malformed check is dropped rather than passed on.
    reply = { result: { opened: true, profileConfirmed: false, profileCheck: { ...profileCheck, avatarWindowsAfter: -1 } } };
    await expect(computerChromeWindowOpen({ threadId, siteId: "cloudflare" })).resolves.toEqual({ opened: true, profileConfirmed: false });
    // Whether it opened as a tab or a window is passed on; anything else is dropped.
    reply = { result: { opened: true, openedAs: "tab", profileConfirmed: true } };
    await expect(computerChromeWindowOpen({ threadId, siteId: "cloudflare" })).resolves.toEqual({ opened: true, openedAs: "tab", profileConfirmed: true });
    reply = { result: { opened: true, openedAs: "popup", profileConfirmed: true } };
    await expect(computerChromeWindowOpen({ threadId, siteId: "cloudflare" })).resolves.toEqual({ opened: true, profileConfirmed: true });
    reply = { result: { opened: true, profileConfirmed: "yes" } };
    await expect(computerChromeWindowOpen({ threadId, siteId: "cloudflare" })).resolves.toEqual({ opened: true, profileConfirmed: false });
    reply = { result: {} };
    await expect(computerChromeWindowOpen({ threadId, siteId: "cloudflare" }))
      .rejects.toThrow("The host did not confirm the private Chrome window.");
  } finally {
    timeout.mockRestore();
    globalThis.fetch = originalFetch;
    clearMcpProviderSession(threadId);
  }
});

it("carries only allowlisted host diagnostic codes through the Chrome create refusal", async () => {
  const originalFetch = globalThis.fetch;
  setMcpProviderSession({
    environmentId: "env" as never,
    threadId,
    providerSessionId: "session",
    providerInstanceId: "provider" as never,
    endpoint: "http://127.0.0.1/mcp",
    authorizationHeader: "Bearer test",
    actasVault: { url: "http://127.0.0.1/vault", token: "host-capability-test" },
  });
  const fakeFetch: typeof fetch = Object.assign(
    async () =>
      new Response(
        JSON.stringify({
          error: "must never cross the host boundary",
          reasonCategory: "upstream_unavailable",
          reasonCode: "chrome_profile_unavailable",
          path: "/private/path",
        }),
        { status: 403 },
      ),
    { preconnect: () => {} },
  );
  globalThis.fetch = fakeFetch;
  try {
    let failure: unknown;
    try {
      await computerChromeSecretCreate({
        threadId,
        siteId: "expo-turnless",
        kind: "email",
        observedOrigin: "https://expo.dev",
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      "Private Chrome input was refused (upstream_unavailable:chrome_profile_unavailable).",
    );
    expect(computerChromePrivateInputFailureDetail((failure as Error).message)).toBe(
      "Private Chrome input was refused by the host (reason: upstream_unavailable; detail: chrome_profile_unavailable)." +
        " Turnless found no single Chrome profile matching the agent browser settings that it could use, and opened nothing. Stop and report it; never use another profile.",
    );
    expect((failure as Error).message).not.toContain("private/path");
    expect(
      computerChromePrivateInputFailureDetail(
        "Private Chrome input was refused (upstream_unavailable:private_path_secret).",
      ),
    ).toBeUndefined();
    expect(
      computerChromePrivateInputFailureDetail(
        "Private Chrome input was refused (upstream_unavailable:private_input_helper_response_invalid).",
      ),
    ).toBe(
      "Private Chrome input was refused by the host (reason: upstream_unavailable; detail: private_input_helper_response_invalid).",
    );
    expect(
      computerChromePrivateInputFailureDetail(
        "Private Chrome input was refused (upstream_unavailable:accessibility_unavailable).",
      ),
    ).toBe(
      "Private Chrome input was refused by the host (reason: upstream_unavailable; detail: accessibility_unavailable).",
    );
    expect(
      computerChromePrivateInputFailureDetail(
        "Private Chrome input was refused (upstream_unavailable:chrome_window_not_on_current_space).",
      ),
    ).toContain(
      "detail: chrome_window_not_on_current_space). Turnless found no Chrome window on any of the Mac's Spaces, full screen included. Stop and report it.",
    );
    expect(computerChromePrivateInputFailureDetail(
      "Private Chrome input was refused (upstream_unavailable:chrome_profile_window_unconfirmed).",
    )).toContain("No open agent profile window could be confirmed; nothing was opened.");
    expect(
      computerChromePrivateInputFailureDetail("Private Chrome input was refused (host_grant:site_runs_on_throwaway)."),
    ).toBe(
      "Private Chrome input was refused by the host (reason: host_grant; detail: site_runs_on_throwaway). Sign in to this site on a throwaway desktop: call computer_start with purpose site-sign-in and its siteId.",
    );
  } finally {
    globalThis.fetch = originalFetch;
    clearMcpProviderSession(threadId);
  }
});

it("arms and captures a Chrome key through the host, passing back only armed, stored and the path", async () => {
  const originalFetch = globalThis.fetch;
  const bodies: unknown[] = [];
  const replies: Array<{ status: number; body: unknown }> = [
    { status: 200, body: { result: { armed: true, expiresAt: "2026-10-30T10:00:00.000Z" } } },
    { status: 200, body: { result: { stored: true, path: "/infra/cloudflare/api-token", key: "must not cross" } } },
    { status: 403, body: { error: "must not cross boundary", reasonCategory: "upstream_unavailable", reasonCode: "page_key_ambiguous" } },
  ];
  setMcpProviderSession({
    environmentId: "env" as never,
    threadId,
    providerSessionId: "session",
    providerInstanceId: "provider" as never,
    endpoint: "http://127.0.0.1/mcp",
    authorizationHeader: "Bearer synthetic-fixture",
    actasVault: { url: "http://127.0.0.1/vault", token: "synthetic-fixture" },
  });
  globalThis.fetch = Object.assign(
    async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      const reply = replies.shift()!;
      return new Response(Schema.encodeSync(json)(reply.body), { status: reply.status });
    },
    { preconnect: () => {} },
  );
  try {
    await expect(computerChromeKeyCaptureArm({ threadId, siteId: "cloudflare", observedOrigin: "https://dash.cloudflare.com",
      path: "/infra/cloudflare/api-token" })).resolves.toEqual({ armed: true, expiresAt: "2026-10-30T10:00:00.000Z" });
    await expect(computerChromeKeyCapture({ threadId, observedOrigin: "https://dash.cloudflare.com" }))
      .resolves.toEqual({ stored: true, path: "/infra/cloudflare/api-token" });
    await expect(computerChromeKeyCapture({ threadId, observedOrigin: "https://dash.cloudflare.com" }))
      .rejects.toThrow("Private Chrome input was refused (upstream_unavailable:page_key_ambiguous).");
    expect(bodies).toEqual([
      { operation: "chrome-key-arm", siteId: "cloudflare", observedOrigin: "https://dash.cloudflare.com", path: "/infra/cloudflare/api-token" },
      { operation: "chrome-key-capture", observedOrigin: "https://dash.cloudflare.com" },
      { operation: "chrome-key-capture", observedOrigin: "https://dash.cloudflare.com" },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    clearMcpProviderSession(threadId);
  }
});
