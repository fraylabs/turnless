// @effect-diagnostics nodeBuiltinImport:off - shared by the standalone Boat test drivers.
// Local-only pages for the Boat browser checks. Boat never loads a real site:
// every page is served in the job on made-up hostnames that the job's
// /etc/hosts maps to 127.0.0.1, over https with a throwaway CA that only the
// job's own NSS database trusts (both made by scripts/agent-browser-boat-check.sh).
import * as NodeDns from "node:dns/promises";
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";

/** Every hostname the drivers use. The .sh maps each to 127.0.0.1 and puts each in the cert. */
export const LOCAL_HOSTS = [
  "alpha.test",
  "beta.test",
  "escape.test",
  "outside.test",
  "widen.test",
  "probe.test",
  "shapes.test",
  "frames.test",
  "blocked.test",
  "dashboard.fake-stripe.test",
  "js.fake-stripe.test",
  "captcha.fake-captcha.test",
  "actas.fake-actas.test",
  "fonts.fake-fonts.test",
] as const;
export type LocalHost = (typeof LOCAL_HOSTS)[number];

/** Refuses to go on unless every made-up hostname resolves to loopback only. */
export async function assertLocalHosts(): Promise<void> {
  for (const host of LOCAL_HOSTS) {
    const addresses = await NodeDns.lookup(host, { all: true }).catch(() => []);
    if (addresses.length === 0 || addresses.some((entry) => entry.address !== "127.0.0.1"))
      throw new Error(`${host} does not resolve to 127.0.0.1 only; stopping before any browser`);
  }
}

/** Throws for any URL a driver would load that isn't one of the local pages. */
export function assertLocalUrl(url: string): string {
  const { hostname } = new URL(url);
  if (
    hostname !== "127.0.0.1" &&
    hostname !== "localhost" &&
    !(LOCAL_HOSTS as ReadonlyArray<string>).includes(hostname)
  )
    throw new Error(`refusing to load a non-local URL on Boat: ${url}`);
  return url;
}

/** One https server for every made-up host, on a free loopback port; the handler sees the Host. */
export function localHttps(handler: NodeHttp.RequestListener, requestedPort = 0): Promise<{
  server: NodeHttps.Server;
  port: number;
  origin: (host: LocalHost) => string;
}> {
  const cert = process.env.BOAT_LOCAL_CERT;
  const key = process.env.BOAT_LOCAL_KEY;
  if (!cert || !key) throw new Error("BOAT_LOCAL_CERT and BOAT_LOCAL_KEY are not set");
  const server = NodeHttps.createServer(
    { cert: NodeFS.readFileSync(cert), key: NodeFS.readFileSync(key) },
    handler,
  );
  return new Promise((resolve) =>
    server.listen(requestedPort, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ server, port, origin: (host) => `https://${host}:${port}` });
    }),
  );
}

/** The request's host without its port. */
export const requestHost = (request: NodeHttp.IncomingMessage) =>
  (request.headers.host ?? "").replace(/:\d+$/, "");
