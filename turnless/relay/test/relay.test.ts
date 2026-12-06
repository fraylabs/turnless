// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as NodeCrypto from "node:crypto";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { apnsPayload, providerToken } from "../src/apns.ts";
import {
  DEVICE_IDLE_MS,
  handle,
  PUSHES_PER_HOUR,
  REGISTRATIONS_PER_HOUR,
  type RelayDeps,
} from "../src/relay.ts";
import { macIdFromPublicKey, signRequest } from "../src/signing.ts";
import { memoryStore } from "../src/store.ts";

const ENV = "3f2b1c4d-0000-4000-8000-0000000000aa";
const NOW = Date.parse("2026-10-07T12:00:00Z");
const TOKEN = "a".repeat(64);

const edKeys = () =>
  NodeCrypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
const ecKeys = NodeCrypto.generateKeyPairSync("ec", {
  namedCurve: "P-256",
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };

function fakeFetch(respond: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fetcher, calls };
}

const cloudflareOk = (call: Call) => {
  const ok = (result: unknown) =>
    new Response(JSON.stringify({ success: true, result }), { status: 200 });
  if (call.url.endsWith("/cfd_tunnel") && call.method === "POST") return ok({ id: "tun-1" });
  if (call.url.endsWith("/configurations")) return ok({});
  if (call.url.endsWith("/dns_records")) return ok({ id: "dns-1" });
  if (call.url.endsWith("/token")) return ok("connector-token-1");
  if (call.url.includes("push.apple.com")) return new Response(null, { status: 200 });
  return new Response("{}", { status: 404 });
};

/** A request signed by these keys, claiming their own Mac ID unless `claim` says otherwise. */
async function signed(
  keys: { privateKey: string; publicKey: string },
  method: string,
  path: string,
  body: unknown,
  now = NOW,
  claim?: string,
) {
  const text = JSON.stringify(body);
  const headers = await signRequest({
    privateKeyPem: keys.privateKey,
    method,
    path,
    macId: claim ?? (await macIdFromPublicKey(keys.publicKey)),
    body: text,
    now,
  });
  return new Request(`https://relay.turnless.sh${path}`, {
    method,
    headers: { ...headers, "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" },
    body: text,
  });
}

let mac: ReturnType<typeof edKeys>;
let deps: RelayDeps;
let network: ReturnType<typeof fakeFetch>;

beforeEach(async () => {
  mac = edKeys();
  network = fakeFetch(cloudflareOk);
  deps = {
    store: memoryStore(),
    apns: {
      keyP8: ecKeys.privateKey,
      keyId: "KEY123",
      teamId: "TESTTEAM01",
      topic: "sh.turnless.mobile",
    },
    cloudflare: { apiToken: "cf", accountId: "acct", zoneId: "zone", zoneName: "turnless.sh" },
    allowsMobile: async () => true,
    now: () => NOW,
    fetcher: network.fetcher,
    maxTunnels: 150,
    zoneName: "turnless.sh",
    apiHosts: new Set(["relay.turnless.sh"]),
    forwardToMac: async (slug, request) =>
      new Response(JSON.stringify({ slug, role: request.headers.get("x-turnless-relay-role") })),
  };
  const response = await handle(
    await signed(mac, "POST", "/v1/macs", { publicKey: mac.publicKey }),
    deps,
  );
  expect(response.status).toBe(200);
});

describe("registration", () => {
  it("knows a Mac only by its key's hash, so no one can claim another Mac's ID", async () => {
    const macId = await macIdFromPublicKey(mac.publicKey);
    const again = await handle(
      await signed(mac, "POST", "/v1/macs", { publicKey: mac.publicKey }),
      deps,
    );
    expect(await again.json()).toEqual({ ok: true, macId });

    const intruder = edKeys();
    // The intruder's own key under the Mac's ID: the ID isn't that key's hash.
    const ownKey = await handle(
      await signed(intruder, "POST", "/v1/macs", { publicKey: intruder.publicKey }, NOW, macId),
      deps,
    );
    expect(await ownKey.json()).toEqual({ ok: false, error: "key-mismatch" });
    // The Mac's public key under the Mac's ID, signed by the intruder: the signature fails.
    const stolenKey = await handle(
      await signed(
        { privateKey: intruder.privateKey, publicKey: mac.publicKey },
        "POST",
        "/v1/macs",
        { publicKey: mac.publicKey },
      ),
      deps,
    );
    expect(await stolenKey.json()).toEqual({ ok: false, error: "bad-signature" });
    expect((await deps.store.getMac(macId))?.publicKey).toBe(mac.publicKey);
  });

  it("refuses a replayed request", async () => {
    const request = await signed(mac, "POST", "/v1/endpoint", {});
    expect((await handle(request.clone(), deps)).status).toBe(200);
    const replay = await handle(request, deps);
    expect(await replay.json()).toEqual({ ok: false, error: "replayed" });
  });

  it("rate-limits registrations from one client address", async () => {
    let last = 0;
    for (let index = 0; index <= REGISTRATIONS_PER_HOUR; index++) {
      const keys = edKeys();
      last = (
        await handle(await signed(keys, "POST", "/v1/macs", { publicKey: keys.publicKey }), deps)
      ).status;
    }
    expect(last).toBe(429);
  });

  it("refuses unsigned, stale and forged requests", async () => {
    const unsigned = await handle(
      new Request("https://relay.turnless.sh/v1/push", { method: "POST", body: "{}" }),
      deps,
    );
    expect(unsigned.status).toBe(401);
    const stale = await handle(await signed(mac, "POST", "/v1/push", {}, NOW - 10 * 60_000), deps);
    expect(stale.status).toBe(401);
    const forged = await handle(
      await signed(edKeys(), "POST", "/v1/push", { deviceToken: TOKEN, title: "x" }),
      deps,
    );
    expect(forged.status).toBe(401);
  });
});

describe("tunnel", () => {
  it("provisions a named tunnel once, then only moves its port", async () => {
    const first = await handle(await signed(mac, "POST", "/v1/tunnel", { port: 3773 }), deps);
    const body = (await first.json()) as { url: string; connectorToken: string };
    expect(body.url).toMatch(/^https:\/\/mac-[a-z2-9]{12}\.turnless\.sh$/);
    expect(body.connectorToken).toBe("connector-token-1");
    const ingress = network.calls.find((call) => call.url.endsWith("/configurations"))!.body as {
      config: { ingress: Array<{ service: string }> };
    };
    expect(ingress.config.ingress[0]!.service).toBe("http://127.0.0.1:3773");
    expect(network.calls.filter((call) => call.url.endsWith("/cfd_tunnel"))).toHaveLength(1);

    network.calls.length = 0;
    const moved = await handle(await signed(mac, "POST", "/v1/tunnel", { port: 3790 }), deps);
    expect(((await moved.json()) as { url: string }).url).toBe(body.url);
    expect(
      network.calls.some((call) => call.url.endsWith("/cfd_tunnel") && call.method === "POST"),
    ).toBe(false);
    expect(
      JSON.stringify(network.calls.find((call) => call.url.endsWith("/configurations"))!.body),
    ).toContain("127.0.0.1:3790");
  });

  it("stops creating tunnels at the registration cap", async () => {
    const full = await handle(await signed(mac, "POST", "/v1/tunnel", { port: 3773 }), {
      ...deps,
      maxTunnels: 0,
    });
    expect(full.status).toBe(503);
    expect(await full.json()).toEqual({ ok: false, error: "tunnels-full" });
  });

  it("is a paid Mobile feature", async () => {
    const closed = await handle(await signed(mac, "POST", "/v1/tunnel", { port: 3773 }), {
      ...deps,
      allowsMobile: async () => false,
    });
    expect(closed.status).toBe(402);
  });
});

describe("relay-carried endpoint", () => {
  it("gives a Mac without a plan its address, and refuses its connect, push and phone traffic", async () => {
    const unpaid: RelayDeps = { ...deps, allowsMobile: async () => false };
    const endpoint = await handle(await signed(mac, "POST", "/v1/endpoint", {}), unpaid);
    expect(endpoint.status).toBe(200);
    const { url, allowed } = (await endpoint.json()) as { url: string; allowed: boolean };
    expect(url).toMatch(/^https:\/\/[a-z2-9]{12}-m\.turnless\.sh$/);
    expect(allowed).toBe(false);

    const headers = await signRequest({
      privateKeyPem: mac.privateKey,
      method: "GET",
      path: "/v1/connect",
      macId: await macIdFromPublicKey(mac.publicKey),
      body: "",
      now: NOW,
    });
    const connect = await handle(
      new Request("https://relay.turnless.sh/v1/connect", {
        headers: { ...headers, upgrade: "websocket" },
      }),
      unpaid,
    );
    expect(connect.status).toBe(402);
    expect(await connect.json()).toEqual({ ok: false, error: "mobile-required" });
    const push = await handle(
      await signed(mac, "POST", "/v1/push", {
        deviceToken: TOKEN,
        environment: "production",
        title: "x",
        data: {},
      }),
      unpaid,
    );
    expect(push.status).toBe(402);
    expect((await handle(new Request(`${url}/api/x`), unpaid)).status).toBe(404);

    // The same Mac, once its account has a plan, keeps the address it was given.
    const paid = (await (
      await handle(await signed(mac, "POST", "/v1/endpoint", {}), deps)
    ).json()) as { url: string; allowed: boolean };
    expect(paid.url).toBe(url);
    expect(paid.allowed).toBe(true);
  });

  it("gives each Mac a stable <slug>-m address and a signed connect socket", async () => {
    const first = (await (
      await handle(await signed(mac, "POST", "/v1/endpoint", {}), deps)
    ).json()) as { url: string; connectUrl: string };
    expect(first.url).toMatch(/^https:\/\/[a-z2-9]{12}-m\.turnless\.sh$/);
    expect(first.connectUrl).toBe("wss://relay.turnless.sh/v1/connect");
    const again = (await (
      await handle(await signed(mac, "POST", "/v1/endpoint", {}), deps)
    ).json()) as { url: string };
    expect(again.url).toBe(first.url);

    const headers = await signRequest({
      privateKeyPem: mac.privateKey,
      method: "GET",
      path: "/v1/connect",
      macId: await macIdFromPublicKey(mac.publicKey),
      body: "",
      now: NOW,
    });
    const connect = await handle(
      new Request("https://relay.turnless.sh/v1/connect", {
        headers: { ...headers, upgrade: "websocket" },
      }),
      deps,
    );
    const slug = new URL(first.url).hostname.split("-m.")[0];
    const forwarded = (await connect.json()) as { slug: string; role: string };
    expect(forwarded.role).toBe("mac");
    expect(forwarded.slug.startsWith(`${slug}-`)).toBe(true);
  });

  it("routes phone traffic to the Mac and never lets a phone claim the Mac's role", async () => {
    const { url } = (await (
      await handle(await signed(mac, "POST", "/v1/endpoint", {}), deps)
    ).json()) as { url: string };
    const routed = await handle(
      new Request(`${url}/api/auth/session`, { headers: { "x-turnless-relay-role": "mac" } }),
      deps,
    );
    const slug = new URL(url).hostname.split("-m.")[0];
    expect(await routed.json()).toEqual({ slug, role: null });
  });

  /** deps whose store counts every call and whose forwarder records every slug. */
  const watched = (overrides: Partial<RelayDeps> = {}) => {
    const calls: string[] = [];
    const forwarded: string[] = [];
    const store = new Proxy(deps.store, {
      get(target, name, receiver) {
        const value = Reflect.get(target, name, receiver) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          calls.push(String(name));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const watching: RelayDeps = {
      ...deps,
      store,
      forwardToMac: async (slug) => {
        forwarded.push(slug);
        return new Response("forwarded");
      },
      ...overrides,
    };
    return { watching, calls, forwarded };
  };
  const snapshot = async (response: Response) => ({
    status: response.status,
    headers: [...response.headers.entries()],
    body: await response.text(),
  });

  it("refuses malformed, deeper and foreign hosts before touching storage", async () => {
    const { watching, calls, forwarded } = watched();
    const foreign = await snapshot(await handle(new Request("https://evil.example/x"), watching));
    expect(foreign.status).toBe(404);
    for (const host of [
      "short-m.turnless.sh",
      "abcdefghjkm0-m.turnless.sh", // 0 isn't in the slug alphabet
      "a.abcdefghjkmn-m.turnless.sh",
      "-m.turnless.sh",
      "abcdefghjkmn-m.turnless.sh.evil.example",
    ]) {
      const response = await snapshot(await handle(new Request(`https://${host}/x`), watching));
      expect([host, response]).toEqual([host, foreign]);
    }
    expect(calls).toEqual([]);
    expect(forwarded).toEqual([]);
  });

  it("answers unknown and not-allowed Macs with the same 404 after one lookup", async () => {
    const { url } = (await (
      await handle(await signed(mac, "POST", "/v1/endpoint", {}), deps)
    ).json()) as { url: string };
    const foreign = await snapshot(await handle(new Request("https://evil.example/x"), deps));

    const unknown = watched();
    const unknownResponse = await snapshot(
      await handle(new Request("https://abcdefghjkmn-m.turnless.sh/x"), unknown.watching),
    );
    expect(unknownResponse).toEqual(foreign);
    expect(unknown.calls).toEqual(["macForRelaySlug"]);
    expect(unknown.forwarded).toEqual([]);

    const disallowed = watched({ allowsMobile: async () => false });
    const disallowedResponse = await snapshot(
      await handle(new Request(`${url}/x`), disallowed.watching),
    );
    expect(disallowedResponse).toEqual(foreign);
    expect(disallowed.calls).toEqual(["macForRelaySlug"]);
    expect(disallowed.forwarded).toEqual([]);

    const allowed = watched();
    expect(await (await handle(new Request(`${url}/x`), allowed.watching)).text()).toBe(
      "forwarded",
    );
    expect(allowed.calls).toEqual(["macForRelaySlug"]);
  });

  it("fails closed when the slug lookup fails", async () => {
    const { watching, forwarded } = watched();
    const broken: RelayDeps = {
      ...watching,
      store: {
        ...watching.store,
        macForRelaySlug: async () => {
          throw new Error("D1 unavailable");
        },
      },
    };
    const response = await handle(new Request("https://abcdefghjkmn-m.turnless.sh/x"), broken);
    expect(response.status).toBe(503);
    expect(forwarded).toEqual([]);
  });

  it("serves the API only on its own hostnames", async () => {
    expect((await handle(new Request("https://relay.turnless.sh/healthz"), deps)).status).toBe(200);
    for (const host of [
      "evil.example",
      "turnless.sh",
      "www.turnless.sh",
      "relay.turnless.sh.evil.example",
      "mac-abcdefghjkmn.turnless.sh",
      "127.0.0.1",
    ]) {
      const response = await handle(new Request(`https://${host}/healthz`), deps);
      expect([host, response.status]).toEqual([host, 404]);
    }
    const unknownHostRegistration = await handle(
      new Request("https://evil.example/v1/macs", { method: "POST", body: "{}" }),
      deps,
    );
    expect(unknownHostRegistration.status).toBe(404);
    // Local testing opts in explicitly.
    const local = { ...deps, apiHosts: new Set(["relay.turnless.sh", "127.0.0.1"]) };
    expect((await handle(new Request("http://127.0.0.1:8799/healthz"), local)).status).toBe(200);
  });

  it("refuses an unsigned connect", async () => {
    const response = await handle(
      new Request("https://relay.turnless.sh/v1/connect", { headers: { upgrade: "websocket" } }),
      deps,
    );
    expect(response.status).toBe(401);
  });
});

describe("push", () => {
  it("sends only a title and IDs to APNs for the app's topic", async () => {
    const response = await handle(
      await signed(mac, "POST", "/v1/push", {
        deviceToken: TOKEN,
        environment: "sandbox",
        title: "Operator needs you",
        data: { turnlessTodoEnvironmentId: ENV, itemId: "question:t:1", note: 7 },
        badge: 3,
      }),
      deps,
    );
    expect(response.status).toBe(200);
    const sent = network.calls.find((call) => call.url.includes("push.apple.com"))!;
    expect(sent.url).toBe(`https://api.sandbox.push.apple.com/3/device/${TOKEN}`);
    expect(sent.headers["apns-topic"]).toBe("sh.turnless.mobile");
    expect(sent.headers["apns-push-type"]).toBe("alert");
    expect(sent.body).toEqual({
      aps: { alert: { title: "Operator needs you" }, sound: "default", badge: 3 },
      turnlessTodoEnvironmentId: ENV,
      itemId: "question:t:1",
    });
  });

  it("rate-limits a Mac", async () => {
    let last = 0;
    for (let index = 0; index <= PUSHES_PER_HOUR; index++) {
      const response = await handle(
        await signed(mac, "POST", "/v1/push", { deviceToken: TOKEN, title: `t${index}` }),
        deps,
      );
      last = response.status;
    }
    expect(last).toBe(429);
  });

  it("tells the Mac when a device token is gone", async () => {
    const gone = fakeFetch(
      () => new Response(JSON.stringify({ reason: "Unregistered" }), { status: 410 }),
    );
    const response = await handle(
      await signed(mac, "POST", "/v1/push", { deviceToken: TOKEN, title: "Done: x" }),
      { ...deps, fetcher: gone.fetcher },
    );
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ ok: false, error: "Unregistered", unregistered: true });
  });

  it("lets only the Mac serving a phone push to it, until that Mac goes quiet", async () => {
    const other = edKeys();
    await handle(await signed(other, "POST", "/v1/macs", { publicKey: other.publicKey }), deps);
    const push = async (keys: typeof mac, now: number) =>
      (
        await handle(
          await signed(keys, "POST", "/v1/push", { deviceToken: TOKEN, title: "x" }, now),
          {
            ...deps,
            now: () => now,
          },
        )
      ).status;
    expect(await push(mac, NOW)).toBe(200);
    expect(await push(other, NOW + 60_000)).toBe(403);
    expect(await push(mac, NOW + 120_000)).toBe(200);
    // A phone that moved to another Mac follows it once the old one stops pushing.
    expect(await push(other, NOW + 120_000 + DEVICE_IDLE_MS + 1)).toBe(200);
  });

  it("refuses malformed device tokens", async () => {
    const response = await handle(
      await signed(mac, "POST", "/v1/push", { deviceToken: "nope", title: "x" }),
      deps,
    );
    expect(response.status).toBe(400);
  });
});

describe("apns", () => {
  it("signs a provider token Apple can verify with the key", async () => {
    const token = await providerToken(deps.apns!, NOW);
    const [header, claims, signature] = token.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({
      alg: "ES256",
      kid: "KEY123",
    });
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({
      iss: "TESTTEAM01",
      iat: Math.floor(NOW / 1000),
    });
    const verified = NodeCrypto.verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      { key: ecKeys.publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature!, "base64url"),
    );
    expect(verified).toBe(true);
  });

  it("truncates long titles", () => {
    expect(
      JSON.parse(apnsPayload({ title: "x".repeat(500), data: {} })).aps.alert.title,
    ).toHaveLength(120);
  });
});
