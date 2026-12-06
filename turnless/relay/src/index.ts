// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics globalFetch:off globalDate:off - a Cloudflare Worker, not Effect code.
import { accountPlan, type AccountPlan } from "./accountPlan.ts";
import { relayFaults, type Waiter } from "./faults.ts";
import { MacRelay } from "./macRelay.ts";
import { handle } from "./relay.ts";

export { MacRelay };
import { d1Store } from "./store.ts";

/** Optional self-hosted relay: tunnels and pushes for Turnless Macs. See ../README.md. */
interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(
    id: unknown,
    options?: { locationHint?: string },
  ): { fetch(request: Request): Promise<Response> };
}

interface Env {
  readonly DB: Parameters<typeof d1Store>[0];
  /** One MacRelay Durable Object per Mac, named when the Mac first connects. */
  readonly MAC_RELAY: DurableObjectNamespaceLike;
  // Secrets (wrangler secret put), held by the service administrator.
  readonly APNS_KEY_P8?: string;
  readonly CF_API_TOKEN?: string;
  // Plain vars.
  readonly APNS_KEY_ID?: string;
  readonly APNS_TEAM_ID?: string;
  readonly APNS_TOPIC?: string;
  readonly CF_ACCOUNT_ID?: string;
  readonly CF_ZONE_ID?: string;
  readonly CF_ZONE_NAME?: string;
  /** "closed" for the beta: only MOBILE_ALLOWED Macs get Mobile features. "open" admits any. */
  readonly MOBILE_GATE?: string;
  /** Comma-separated Mac IDs (SHA-256 of each Mac's public key) allowed while the gate is closed. */
  readonly MOBILE_ALLOWED?: string;
  /**
   * Optional: the operator's account service. With an origin and the shared secret set, a Mac
   * whose account has a paid Mobile plan is let in while the gate is closed.
   */
  readonly ACCOUNTS_ORIGIN?: string;
  readonly ACCOUNTS_RELAY_SECRET?: string;
  /** Optional service binding to the account service's Worker; plain fetch when absent. */
  readonly ACCOUNTS?: { fetch: typeof fetch };
  /** Comma-separated API hostnames; empty by default. */
  readonly API_HOSTS?: string;
  /** Registration cap for tunnels; see RelayDeps.maxTunnels. */
  readonly MAX_TUNNELS?: string;
  /** Optional secret: the operator's own fault collector (a DSN). Unset: nothing is reported. */
  readonly FAULTS_DSN?: string;
}

const reportFault = relayFaults();

// Kept for the life of the isolate so the account service is not asked on every request.
let plan: { readonly key: string; readonly ask: AccountPlan } | null = null;
function planFor(env: Env): AccountPlan | null {
  if (!env.ACCOUNTS_ORIGIN || !env.ACCOUNTS_RELAY_SECRET) return null;
  const key = `${env.ACCOUNTS_ORIGIN}\n${env.ACCOUNTS_RELAY_SECRET}`;
  if (plan?.key !== key) {
    const accounts = env.ACCOUNTS;
    plan = {
      key,
      ask: accountPlan({
        origin: env.ACCOUNTS_ORIGIN,
        secret: env.ACCOUNTS_RELAY_SECRET,
        fetcher: accounts
          ? (input, init) => accounts.fetch(input, init)
          : (input, init) => fetch(input, init),
        now: () => Date.now(),
      }),
    };
  }
  return plan.ask;
}

export default {
  async fetch(request: Request, env: Env, ctx?: Waiter): Promise<Response> {
    try {
      return await relay(request, env);
    } catch (error) {
      reportFault(env.FAULTS_DSN, ctx, error, request);
      throw error;
    }
  },
};

function relay(request: Request, env: Env): Promise<Response> {
  const allowed = new Set(
    (env.MOBILE_ALLOWED ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
  return handle(request, {
    store: d1Store(env.DB),
    apns:
      env.APNS_KEY_P8 && env.APNS_KEY_ID && env.APNS_TEAM_ID && env.APNS_TOPIC
        ? {
            keyP8: env.APNS_KEY_P8,
            keyId: env.APNS_KEY_ID,
            teamId: env.APNS_TEAM_ID,
            topic: env.APNS_TOPIC,
          }
        : null,
    cloudflare:
      env.CF_API_TOKEN && env.CF_ACCOUNT_ID && env.CF_ZONE_ID && env.CF_ZONE_NAME
        ? {
            apiToken: env.CF_API_TOKEN,
            accountId: env.CF_ACCOUNT_ID,
            zoneId: env.CF_ZONE_ID,
            zoneName: env.CF_ZONE_NAME,
          }
        : null,
    allowsMobile: async (macId) =>
      env.MOBILE_GATE === "open" || allowed.has(macId) || ((await planFor(env)?.(macId)) ?? false),
    now: () => Date.now(),
    maxTunnels: Number(env.MAX_TUNNELS ?? 150) || 150,
    zoneName: env.CF_ZONE_NAME ?? "",
    apiHosts: new Set(
      (env.API_HOSTS ?? "")
        .split(",")
        .map((host) => host.trim().toLowerCase())
        .filter(Boolean),
    ),
    forwardToMac: (doName, forwarded, locationHint) =>
      env.MAC_RELAY.get(
        env.MAC_RELAY.idFromName(doName),
        locationHint ? { locationHint } : undefined,
      ).fetch(forwarded),
  });
}
