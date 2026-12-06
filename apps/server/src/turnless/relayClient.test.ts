// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics globalDate:off - plain fetch-level test of the relay.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";

import { handle, type RelayDeps } from "../../../../turnless/relay/src/relay.ts";
import { memoryStore } from "../../../../turnless/relay/src/store.ts";
import {
  RelayRequestError,
  registerMac,
  relayIdentity,
  requestEndpoint,
  requestTunnel,
  sendPush,
  type RelayIdentity,
} from "./relayClient.ts";

const keys = () =>
  NodeCrypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
const apnsKey = NodeCrypto.generateKeyPairSync("ec", {
  namedCurve: "P-256",
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});

/** The real Worker in-process; only Cloudflare's API and APNs are faked. */
function relay(allowsMobile = true) {
  const outbound: string[] = [];
  const upstream = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    outbound.push(`${init?.method ?? "GET"} ${url}`);
    const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }));
    if (url.includes("push.apple.com")) return new Response(null, { status: 200 });
    if (url.endsWith("/cfd_tunnel")) return ok({ id: "tun-9" });
    if (url.endsWith("/dns_records")) return ok({ id: "dns-9" });
    if (url.endsWith("/token")) return ok("token-9");
    return ok({});
  }) as typeof fetch;
  const deps: RelayDeps = {
    store: memoryStore(),
    apns: {
      keyP8: apnsKey.privateKey,
      keyId: "K",
      teamId: "TESTTEAM01",
      topic: "sh.turnless.mobile",
    },
    cloudflare: { apiToken: "t", accountId: "a", zoneId: "z", zoneName: "turnless.sh" },
    allowsMobile: async () => allowsMobile,
    maxTunnels: 150,
    zoneName: "turnless.sh",
    apiHosts: new Set(["relay.turnless.sh"]),
    forwardToMac: async () => new Response(null, { status: 502 }),
    now: () => Date.now(),
    fetcher: upstream,
  };
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) =>
    handle(new Request(String(input), init), deps)) as typeof fetch;
  return { fetcher, outbound };
}

const identity = (): Promise<RelayIdentity> => {
  const pair = keys();
  return relayIdentity({
    origin: "https://relay.turnless.sh",
    privateKeyPem: pair.privateKey,
    publicKeyPem: pair.publicKey,
  });
};

describe("relay client against the relay Worker", () => {
  it("registers, gets a tunnel and sends a push", async () => {
    const mac = await identity();
    const { fetcher, outbound } = relay();
    expect(await registerMac(mac, fetcher)).toEqual({ ok: true, macId: mac.macId });
    expect(mac.macId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const endpoint = await requestEndpoint(mac, fetcher);
    expect(endpoint.url).toMatch(/^https:\/\/[a-z2-9]{12}-m\.turnless\.sh$/);
    expect(endpoint.connectUrl).toBe("wss://relay.turnless.sh/v1/connect");
    expect(endpoint.allowed).toBe(true);
    const tunnel = await requestTunnel(mac, 3773, fetcher);
    expect(tunnel.url).toMatch(/^https:\/\/mac-[a-z2-9]{12}\.turnless\.sh$/);
    expect(tunnel.connectorToken).toBe("token-9");
    const pushed = await sendPush(
      mac,
      {
        deviceToken: "b".repeat(64),
        environment: "production",
        title: "Operator needs you",
        data: {},
      },
      fetcher,
    );
    expect(pushed).toEqual({ ok: true });
    expect(outbound.at(-1)).toBe(`POST https://api.push.apple.com/3/device/${"b".repeat(64)}`);
  });

  it("surfaces refusals as errors the caller can explain", async () => {
    const mac = await identity();
    const { fetcher } = relay(false);
    await registerMac(mac, fetcher);
    await expect(requestTunnel(mac, 3773, fetcher)).rejects.toMatchObject({
      status: 402,
      code: "mobile-required",
    });
    // A Mac the relay won't carry yet still gets its address, and is told it isn't let in.
    const endpoint = await requestEndpoint(mac, fetcher);
    expect(endpoint.url).toMatch(/^https:\/\/[a-z2-9]{12}-m\.turnless\.sh$/);
    expect(endpoint.allowed).toBe(false);
    await expect(requestTunnel(await identity(), 3773, fetcher)).rejects.toBeInstanceOf(
      RelayRequestError,
    );
  });
});
