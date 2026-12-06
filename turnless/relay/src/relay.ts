// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { sendPush, type ApnsConfig, type ApnsEnvironment, type SendResult } from "./apns.ts";
import { MAC_ID_HEADER, MAC_ID_PATTERN, MAX_CLOCK_SKEW_MS, verifyRequest } from "./signing.ts";
import type { RelayStore } from "./store.ts";
import { MAC_ROLE_HEADER } from "./macRelay.ts";
import {
  connectorToken,
  newSlug,
  provisionTunnel,
  updateTunnelPort,
  type CloudflareConfig,
} from "./tunnel.ts";

/** Pushes a Mac may send per hour; a person's agents rarely need more than a few. */
export const PUSHES_PER_HOUR = 120;
/** Registrations one client address may attempt per hour. */
export const REGISTRATIONS_PER_HOUR = 20;
/** A phone's push token stays with the Mac that pushes to it until idle this long. */
export const DEVICE_IDLE_MS = 7 * 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const MAX_BODY_BYTES = 8 * 1024;
const APNS_TOKEN = /^[0-9a-f]{64,200}$/i;

export interface RelayDeps {
  readonly store: RelayStore;
  readonly apns: ApnsConfig | null;
  readonly cloudflare: CloudflareConfig | null;
  /**
   * Paid Mobile check by Mac ID: may this Mac connect, receive phone traffic, push and hold a
   * tunnel. Getting an address does not need it.
   */
  readonly allowsMobile: (macId: string) => Promise<boolean>;
  readonly now: () => number;
  readonly fetcher?: typeof fetch;
  /**
   * Tunnels this relay may create. Each costs a DNS record, and a Free zone made after
   * the configured plan has a DNS record limit, so keep this below that limit.
   */
  readonly maxTunnels: number;
  /** The zone relay-carried Mac addresses live in, e.g. "example.invalid". */
  readonly zoneName: string;
  /**
   * Hostnames that serve the relay API, your configured API hostname (plus 127.0.0.1
   * under `wrangler dev`). Any other host that isn't a registered Mac address gets 404.
   */
  readonly apiHosts: ReadonlySet<string>;
  /**
   * Hands a request to the Durable Object with this name. `locationHint` only matters when
   * the object is first created: it places the object near the Mac.
   */
  readonly forwardToMac: (
    doName: string,
    request: Request,
    locationHint?: string,
  ) => Promise<Response>;
}

/**
 * The Cloudflare location hint for the region a request came from (the Mac's connector,
 * on its first connect), or undefined when the Worker can't tell.
 */
export function locationHintFor(request: Request): string | undefined {
  const continent = (request as Request & { cf?: { continent?: string } }).cf?.continent;
  const hints: Record<string, string> = {
    NA: "wnam",
    SA: "sam",
    EU: "weur",
    AF: "afr",
    AS: "apac",
    OC: "oc",
  };
  return continent ? hints[continent] : undefined;
}

/** <slug>-m.<zone>: the phone-facing address of one Mac on the relay. */
export function macSlugFromHost(host: string, zoneName: string): string | null {
  const suffix = `-m.${zoneName}`;
  if (!host.endsWith(suffix)) return null;
  const slug = host.slice(0, -suffix.length);
  return /^[a-z2-9]{12}$/.test(slug) ? slug : null;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
const refuse = (status: number, error: string) => json(status, { ok: false, error });
/** One 404 for every unowned host, unknown Mac and not-allowed Mac, so none can be told apart. */
const notFound = () => refuse(404, "not-found");

type Signed = { readonly macId: string; readonly body: Record<string, unknown> };

/**
 * Reads and verifies a signed request. Registration verifies against the key in its own
 * body (proof of possession, and the Mac ID must be that key's hash); every other call
 * against the registered key. A nonce seen before makes the request a replay.
 */
async function readSigned(
  request: Request,
  path: string,
  deps: RelayDeps,
  keyFromBody: boolean,
): Promise<Signed | Response> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return refuse(413, "too-large");
  let body: Record<string, unknown>;
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    return refuse(400, "bad-json");
  }
  const claimed = request.headers.get(MAC_ID_HEADER) ?? "";
  if (!MAC_ID_PATTERN.test(claimed)) return refuse(401, "unsigned");
  const publicKey = keyFromBody
    ? String(body.publicKey ?? "")
    : (await deps.store.getMac(claimed))?.publicKey;
  if (!publicKey) return refuse(401, "unknown-mac");
  const now = deps.now();
  const verified = await verifyRequest({
    headers: request.headers,
    method: request.method,
    path,
    body: text,
    publicKeyPem: publicKey,
    now,
  });
  if (!verified.ok) return refuse(401, verified.reason);
  // Remembered for as long as its timestamp would still be accepted.
  const expiresAt = verified.timestamp + MAX_CLOCK_SKEW_MS + 1_000;
  if (!(await deps.store.useNonce(verified.macId, verified.nonce, expiresAt, now)))
    return refuse(401, "replayed");
  return { macId: verified.macId, body };
}

export async function handle(request: Request, deps: RelayDeps): Promise<Response> {
  const url = new URL(request.url);

  const host = url.hostname.toLowerCase();

  // Phone traffic for one registered, allowed Mac: straight to its Durable Object.
  // - Malformed or deeper hosts fail before any storage access.
  // - A well-formed slug costs one indexed read. Unknown and not-allowed slugs get the
  //   same 404 as any unowned host, with no write, Durable Object or APNs call.
  // - A storage failure fails closed.
  // A phone can never claim to be the Mac's connector.
  if (host.endsWith(`-m.${deps.zoneName}`)) {
    const slug = macSlugFromHost(host, deps.zoneName);
    if (slug === null) return notFound();
    let route: { macId: string; doName: string } | null;
    try {
      route = await deps.store.macForRelaySlug(slug);
    } catch {
      return refuse(503, "unavailable");
    }
    if (route === null || !(await deps.allowsMobile(route.macId))) return notFound();
    const headers = new Headers(request.headers);
    headers.delete(MAC_ROLE_HEADER);
    return deps.forwardToMac(route.doName, new Request(request, { headers }));
  }

  // The API answers on its own hostnames only.
  if (!deps.apiHosts.has(host)) return notFound();

  const route = `${request.method} ${url.pathname}`;

  if (route === "GET /healthz") return json(200, { ok: true });

  if (route === "POST /v1/macs") {
    const client = request.headers.get("cf-connecting-ip") ?? "unknown";
    const window = Math.floor(deps.now() / HOUR_MS);
    if ((await deps.store.bump(`register:${client}`, window)) > REGISTRATIONS_PER_HOUR)
      return refuse(429, "rate-limited");
    const signed = await readSigned(request, url.pathname, deps, true);
    if (signed instanceof Response) return signed;
    const publicKey = String(signed.body.publicKey);
    const stored = await deps.store.registerMac({
      macId: signed.macId,
      publicKey,
      createdAt: deps.now(),
      tunnel: null,
    });
    // The Mac ID is the key's hash, so this only differs on a SHA-256 collision.
    if (stored.publicKey !== publicKey) return refuse(409, "mac-taken");
    return json(200, { ok: true, macId: signed.macId });
  }

  if (route === "POST /v1/endpoint") {
    const signed = await readSigned(request, url.pathname, deps, false);
    if (signed instanceof Response) return signed;
    // Any registered Mac gets an address: it needs one to put itself on its account, and the
    // account's plan is what lets it in. Connecting and phone traffic stay Mobile-only below.
    const mac = (await deps.store.getMac(signed.macId))!;
    let relaySlug = mac.relaySlug ?? null;
    if (relaySlug === null) {
      relaySlug = newSlug();
      await deps.store.setRelaySlug(signed.macId, relaySlug);
    }
    return json(200, {
      ok: true,
      url: `https://${relaySlug}-m.${deps.zoneName}`,
      // wss in production; ws only when the relay itself is plain http (wrangler dev).
      connectUrl: `${url.protocol === "http:" ? "ws" : "wss"}://${url.host}/v1/connect`,
      // False while the relay won't carry this Mac, so the Mac can say why it isn't reachable.
      allowed: await deps.allowsMobile(signed.macId),
    });
  }

  if (route === "GET /v1/connect") {
    // The Mac's connector socket: signed like every other call (empty body).
    const signed = await readSigned(request, url.pathname, deps, false);
    if (signed instanceof Response) return signed;
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return refuse(426, "expected-websocket");
    if (!(await deps.allowsMobile(signed.macId))) return refuse(402, "mobile-required");
    const mac = (await deps.store.getMac(signed.macId))!;
    if (!mac.relaySlug) return refuse(409, "no-endpoint");
    // The first connect after a Mac's address exists (or after this version ships) names its
    // Durable Object, placed near the Mac. Phone traffic follows the stored name from then on.
    let doName = mac.relayDoName ?? null;
    if (doName === null) {
      doName = `${mac.relaySlug}-${newSlug()}`;
      await deps.store.setRelayDoName(signed.macId, doName);
    }
    const headers = new Headers(request.headers);
    headers.set(MAC_ROLE_HEADER, "mac");
    return deps.forwardToMac(doName, new Request(request, { headers }), locationHintFor(request));
  }

  if (route === "POST /v1/tunnel") {
    const signed = await readSigned(request, url.pathname, deps, false);
    if (signed instanceof Response) return signed;
    if (!deps.cloudflare) return refuse(503, "tunnels-unavailable");
    if (!(await deps.allowsMobile(signed.macId))) return refuse(402, "mobile-required");
    const port = Number(signed.body.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return refuse(400, "bad-port");
    const mac = (await deps.store.getMac(signed.macId))!;
    let tunnel = mac.tunnel;
    if (tunnel === null) {
      if ((await deps.store.countTunnels()) >= deps.maxTunnels) return refuse(503, "tunnels-full");
      tunnel = await provisionTunnel({
        config: deps.cloudflare,
        macId: signed.macId,
        port,
        ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
      });
      await deps.store.setTunnel(signed.macId, tunnel);
    } else if (tunnel.port !== port) {
      tunnel = await updateTunnelPort({
        config: deps.cloudflare,
        record: tunnel,
        port,
        ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
      });
      await deps.store.setTunnel(signed.macId, tunnel);
    }
    const token = await connectorToken({
      config: deps.cloudflare,
      tunnelId: tunnel.tunnelId,
      ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
    });
    return json(200, { ok: true, url: `https://${tunnel.hostname}`, connectorToken: token });
  }

  if (route === "POST /v1/push") {
    const signed = await readSigned(request, url.pathname, deps, false);
    if (signed instanceof Response) return signed;
    if (!deps.apns) return refuse(503, "push-unavailable");
    if (!(await deps.allowsMobile(signed.macId))) return refuse(402, "mobile-required");
    const { deviceToken, environment, title, data, badge, collapseId } = signed.body;
    if (typeof deviceToken !== "string" || !APNS_TOKEN.test(deviceToken))
      return refuse(400, "bad-device-token");
    if (typeof title !== "string" || title.trim().length === 0) return refuse(400, "bad-title");
    const window = Math.floor(deps.now() / HOUR_MS);
    if ((await deps.store.bump(`push:${signed.macId}`, window)) > PUSHES_PER_HOUR)
      return refuse(429, "rate-limited");
    // A Mac may only push to phones it already serves, so a known token isn't enough.
    if (!(await deps.store.bindDevice(deviceToken, signed.macId, deps.now(), DEVICE_IDLE_MS)))
      return refuse(403, "device-taken");
    const fields: Record<string, string> = {};
    if (data && typeof data === "object")
      for (const [key, value] of Object.entries(data as Record<string, unknown>))
        if (typeof value === "string" && key.length <= 40) fields[key] = value.slice(0, 200);
    const result: SendResult = await sendPush({
      config: deps.apns,
      deviceToken,
      environment: (environment === "sandbox" ? "sandbox" : "production") as ApnsEnvironment,
      message: {
        title,
        data: fields,
        ...(typeof badge === "number" ? { badge } : {}),
        ...(typeof collapseId === "string" ? { collapseId } : {}),
      },
      now: deps.now(),
      ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
    });
    return result.ok
      ? json(200, { ok: true })
      : json(502, { ok: false, error: result.reason, unregistered: result.unregistered });
  }

  return refuse(404, "not-found");
}
