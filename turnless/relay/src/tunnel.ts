// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/**
 * Named Cloudflare Tunnels in the configured account, one per Turnless Mac. The user needs no
 * Cloudflare account and the Mac gets a stable https://mac-<slug>.turnless.sh: one label
 * deep, so the zone's free Universal SSL certificate covers it.
 */
export interface CloudflareConfig {
  readonly apiToken: string;
  readonly accountId: string;
  readonly zoneId: string;
  /** The zone apex, e.g. "turnless.sh". */
  readonly zoneName: string;
}

export interface TunnelRecord {
  readonly tunnelId: string;
  readonly hostname: string;
  readonly dnsRecordId: string;
  readonly port: number;
}

const API = "https://api.cloudflare.com/client/v4";
const SLUG_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

export function newSlug(random: Uint8Array = crypto.getRandomValues(new Uint8Array(12))): string {
  return [...random].map((byte) => SLUG_ALPHABET[byte % SLUG_ALPHABET.length]).join("");
}

export class CloudflareError extends Error {
  readonly step: string;
  readonly status: number;
  constructor(step: string, status: number, detail: string) {
    super(`Cloudflare ${step} failed (${status}): ${detail}`);
    this.step = step;
    this.status = status;
  }
}

async function call<T>(
  fetcher: typeof fetch,
  config: CloudflareConfig,
  step: string,
  path: string,
  init: { method: string; body?: unknown },
): Promise<T> {
  const response = await fetcher(`${API}${path}`, {
    method: init.method,
    headers: {
      authorization: `Bearer ${config.apiToken}`,
      "content-type": "application/json",
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const json = (await response.json().catch(() => null)) as {
    success?: boolean;
    result?: T;
    errors?: Array<{ message?: string }>;
  } | null;
  if (!response.ok || !json?.success)
    throw new CloudflareError(
      step,
      response.status,
      json?.errors?.map((error) => error.message).join("; ") || "no detail",
    );
  return json.result as T;
}

const ingress = (hostname: string, port: number) => ({
  config: {
    ingress: [{ hostname, service: `http://127.0.0.1:${port}` }, { service: "http_status:404" }],
  },
});

/** Creates the tunnel, routes it to the Mac's local port and publishes its hostname. */
export async function provisionTunnel(input: {
  readonly config: CloudflareConfig;
  readonly macId: string;
  readonly port: number;
  readonly slug?: string;
  readonly fetcher?: typeof fetch;
}): Promise<TunnelRecord> {
  const fetcher = input.fetcher ?? fetch;
  const { config } = input;
  const hostname = `mac-${input.slug ?? newSlug()}.${config.zoneName}`;
  const tunnel = await call<{ id: string }>(
    fetcher,
    config,
    "create tunnel",
    `/accounts/${config.accountId}/cfd_tunnel`,
    {
      method: "POST",
      body: { name: `turnless-${input.macId}`, config_src: "cloudflare" },
    },
  );
  await call(
    fetcher,
    config,
    "configure tunnel",
    `/accounts/${config.accountId}/cfd_tunnel/${tunnel.id}/configurations`,
    {
      method: "PUT",
      body: ingress(hostname, input.port),
    },
  );
  const dns = await call<{ id: string }>(
    fetcher,
    config,
    "publish hostname",
    `/zones/${config.zoneId}/dns_records`,
    {
      method: "POST",
      body: {
        type: "CNAME",
        name: hostname,
        content: `${tunnel.id}.cfargotunnel.com`,
        proxied: true,
        comment: `Turnless Mac ${input.macId}`,
      },
    },
  );
  return { tunnelId: tunnel.id, hostname, dnsRecordId: dns.id, port: input.port };
}

/** The Mac's local port can change between launches; point the tunnel at the new one. */
export async function updateTunnelPort(input: {
  readonly config: CloudflareConfig;
  readonly record: TunnelRecord;
  readonly port: number;
  readonly fetcher?: typeof fetch;
}): Promise<TunnelRecord> {
  await call(
    input.fetcher ?? fetch,
    input.config,
    "configure tunnel",
    `/accounts/${input.config.accountId}/cfd_tunnel/${input.record.tunnelId}/configurations`,
    { method: "PUT", body: ingress(input.record.hostname, input.port) },
  );
  return { ...input.record, port: input.port };
}

/** The token cloudflared runs with (`cloudflared tunnel run --token`). */
export async function connectorToken(input: {
  readonly config: CloudflareConfig;
  readonly tunnelId: string;
  readonly fetcher?: typeof fetch;
}): Promise<string> {
  return call<string>(
    input.fetcher ?? fetch,
    input.config,
    "get connector token",
    `/accounts/${input.config.accountId}/cfd_tunnel/${input.tunnelId}/token`,
    { method: "GET" },
  );
}
