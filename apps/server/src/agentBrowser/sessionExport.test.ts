// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalConsole:off - a loopback page server, a real Chromium on Boat and a counts-only log.
import type { ThreadId } from "@t3tools/contracts";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";

import type { SiteSignInConfig } from "../mcp/toolkits/board/computerUsePurposeConfig.ts";
import { AgentBrowserManager, type AgentBrowserOpen } from "./AgentBrowserManager.ts";
import { mayRunBrowserFixture } from "./browserFixtureGuard.ts";
import * as seatTools from "./seatTools.ts";

/**
 * A copy of ActAs's `sessionValue()` (repos/actas-site-app-look-20261118 @b6e42a7,
 * server/vault-sessions.ts lines 23-45), the check behind `invalid_session`. Copied, not
 * imported; ActAs is never edited from here. It throws `invalid_session` where ActAs would.
 */
function actasSessionValue(value: unknown, path: string, loginUrl: string): void {
  const invalid = (): never => {
    throw new Error("invalid_session");
  };
  const object = (v: unknown): Record<string, unknown> => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return invalid();
    return v as Record<string, unknown>;
  };
  const keys = (v: Record<string, unknown>, allowed: string[]) => {
    if (Object.keys(v).some((k) => !allowed.includes(k))) invalid();
  };
  const str = (v: unknown, max: number, empty = true): string => {
    if (typeof v !== "string" || v.length > max || (!empty && !v) || v.includes("\0"))
      return invalid();
    return v;
  };
  const clean = (v: unknown, max: number, empty = false) => {
    const s = str(v, max, empty);
    // eslint-disable-next-line no-control-regex -- copied verbatim from ActAs
    if (/[\x00-\x1f\x7f]/.test(s)) return invalid();
    return s;
  };
  const sessionLoginPath = (p: string): string | null => {
    const m = /^(.+)\/session(-[A-Za-z0-9-]+)?$/.exec(p);
    return m ? m[1] + "/login" + (m[2] ?? "") : null;
  };
  const v = object(value);
  keys(v, ["version", "loginPath", "storageState", "userAgent", "egressId", "savedAt", "savedBy"]);
  if (v.version !== 1 || typeof v.loginPath !== "string" || v.loginPath !== sessionLoginPath(path))
    return invalid();
  let target: URL;
  try {
    target = new URL(loginUrl);
  } catch {
    return invalid();
  }
  if (target.protocol !== "https:" || target.username || target.password) return invalid();
  const state = object(v.storageState);
  keys(state, ["cookies", "origins"]);
  if (
    !Array.isArray(state.cookies) ||
    state.cookies.length > 512 ||
    !Array.isArray(state.origins) ||
    state.origins.length > 64
  )
    return invalid();
  const cookieKeys = new Set<string>();
  for (const raw of state.cookies) {
    const c = object(raw);
    keys(c, [
      "name",
      "value",
      "domain",
      "path",
      "expires",
      "httpOnly",
      "secure",
      "sameSite",
      "partitionKey",
    ]);
    clean(c.name, 1024);
    str(c.value, 65536);
    const domain = clean(c.domain, 254).replace(/^\./, "").toLowerCase();
    if (
      !domain ||
      (domain !== target.hostname.toLowerCase() &&
        (!domain.includes(".") || !target.hostname.toLowerCase().endsWith("." + domain)))
    )
      return invalid();
    if (
      !clean(c.path, 2048).startsWith("/") ||
      typeof c.expires !== "number" ||
      !Number.isFinite(c.expires) ||
      c.expires < -1 ||
      typeof c.httpOnly !== "boolean" ||
      typeof c.secure !== "boolean" ||
      !["Strict", "Lax", "None"].includes(c.sameSite as string)
    )
      return invalid();
    if (c.partitionKey !== undefined) {
      let partition: URL;
      try {
        partition = new URL(clean(c.partitionKey, 2048));
      } catch {
        return invalid();
      }
      if (partition.origin !== target.origin) return invalid();
    }
    const key = JSON.stringify([domain, c.path, c.name]);
    if (cookieKeys.has(key)) return invalid();
    cookieKeys.add(key);
  }
  const origins = new Set<string>();
  for (const raw of state.origins) {
    const o = object(raw);
    keys(o, ["origin", "localStorage"]);
    if (
      o.origin !== target.origin ||
      origins.has(String(o.origin)) ||
      !Array.isArray(o.localStorage) ||
      o.localStorage.length > 512
    )
      return invalid();
    origins.add(String(o.origin));
    const names = new Set<string>();
    for (const rawItem of o.localStorage) {
      const item = object(rawItem);
      keys(item, ["name", "value"]);
      const name = str(item.name, 1024);
      str(item.value, 65536);
      if (names.has(name)) return invalid();
      names.add(name);
    }
  }
  clean(v.userAgent, 2048);
  clean(v.egressId, 256);
}

const vault = vi.hoisted(() => ({
  puts: [] as Array<{ path: string; value: Record<string, unknown> }>,
  loginUrl: "",
  /** What ActAs would hand back on session-get: the last put, or null before any. */
  stored: null as null | { value: Record<string, unknown>; revision: number },
  validate: undefined as undefined | ((value: unknown, path: string, loginUrl: string) => void),
}));
vi.mock("./seatVault.ts", () => ({
  SeatVaultError: class SeatVaultError extends Error {
    readonly code: string;
    readonly reason: string | undefined;
    constructor(code: string, reason?: string) {
      super(code);
      this.code = code;
      this.reason = reason;
    }
  },
  checkSeatVaultUse: async () => undefined,
  readSeatSession: async () => vault.stored,
  writeSeatSession: async (
    _seat: string,
    path: string,
    _expected: number,
    value: Record<string, unknown>,
  ) => {
    vault.puts.push({ path, value });
    vault.validate?.(value, path, vault.loginUrl);
    const revision = (vault.stored?.revision ?? 0) + 1;
    vault.stored = { value, revision };
    return revision;
  },
}));

/**
 * Real Chromium on Boat only. Two hosts on one loopback port stand in for a start site
 * and a second allowed origin (as dev.to has forem.com): both set a cookie and a
 * localStorage item. The save from the start origin must hold only the start host's cookie
 * and storage, and a copy of ActAs's session check must accept it. Counts only.
 */
const chromium = process.env.CHROMIUM_PATH;
describe.skipIf(
  // oxlint-disable-next-line t3code/no-global-process-runtime -- the skip decision needs the real host platform, outside any Effect runtime.
  !(mayRunBrowserFixture(process.platform, process.env.T3_BOAT_BROWSER_TESTS) && chromium),
)("0494-56 a multi-origin export in real Chromium", () => {
  it("0494-56 exports and puts only what ActAs's session check accepts", async () => {
    const server = NodeHttp.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://fixture.invalid");
      const tag = (req.headers.host ?? "").split(".")[0];
      // Only the sign-in page leaves a cookie and storage; the start page leaves nothing, so
      // anything on it after a restore came from the saved session.
      const signin = url.pathname === "/signin";
      if (signin)
        res.setHeader("set-cookie", `fixture_${tag}=1; Path=/; Max-Age=3600; SameSite=Lax`);
      res.setHeader("content-type", "text/html");
      res.end(
        `<!doctype html><title>export fixture</title>${
          signin ? `<script>localStorage.setItem("fixture_${tag}", "1");</script>` : ""
        }`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as { port: number }).port;
    const startOrigin = `https://start.localhost:${port}`;
    const otherOrigin = `https://other.localhost:${port}`;
    const toLocal = (value: unknown) =>
      typeof value === "string" ? value.replace("https://", "http://") : value;
    const pattern = `^http://(start|other)\\.localhost:${port}([/?#]|$)`;
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "session-export-"));
    let real = new AgentBrowserManager({ stateDir, executable: chromium! });
    const raw: { cookies: number; origins: number } = { cookies: 0, origins: 0 };
    // The proxy follows `real`, so the restore step can swap in a browser on an empty profile.
    const manager = new Proxy(real, {
      get(_, key) {
        const target = real;
        if (key === "open")
          return (id: string, input: AgentBrowserOpen) =>
            target.open(id, { ...input, url: toLocal(input.url) as string, allow: [pattern] });
        if (key === "page")
          return async (
            id: string,
            cmd: string,
            args: { seat: string; site: string } & Record<string, unknown>,
            signal?: AbortSignal,
          ) => {
            const result = (await target.page(
              id,
              cmd,
              {
                ...args,
                allow: [pattern],
                ...(args.url ? { url: toLocal(args.url) } : {}),
                ...(args.origin ? { origin: toLocal(args.origin) } : {}),
              },
              signal,
            )) as Record<string, unknown>;
            if (cmd !== "exportSession") return result;
            // Pages are served over http on loopback; the site config names https.
            const origins = (result.origins as Array<Record<string, unknown>>).map((o) => ({
              ...o,
              origin: String(o.origin).replace("http://", "https://"),
            }));
            raw.cookies = (result.cookies as unknown[]).length;
            raw.origins = origins.length;
            return { ...result, origins };
          };
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    let restoreDir: string | undefined;
    let startUrl = `${startOrigin}/check`;
    const site = (): SiteSignInConfig => ({
      accountRef: "fixture",
      runsOn: "turnless-browser",
      startUrl,
      allowedOrigins: [startOrigin, otherOrigin],
      vaultPaths: { login: "/fixture/site/login", identifierField: "email" },
    });
    const browser: seatTools.SeatBrowser = {
      manager,
      companyId: "fixture-co",
      seat: "seat-a" as ThreadId,
      seatName: "Fixture",
      siteConfig: () => site(),
    };
    vault.puts.length = 0;
    vault.stored = null;
    vault.loginUrl = `${startOrigin}/check`;
    vault.validate = actasSessionValue;
    try {
      // The second origin signs in first, then the start origin; both leave a cookie and storage.
      await seatTools.openSite(browser, "fixture", `${otherOrigin}/signin`);
      await new Promise((r) => setTimeout(r, 800));
      await seatTools.openSite(browser, "fixture", `${startOrigin}/signin`);
      await new Promise((r) => setTimeout(r, 800));
      const saved = await seatTools.saveSession(browser, "fixture");
      const put = vault.puts.at(-1)?.value as {
        storageState: {
          cookies: unknown[];
          origins: Array<{ origin: string; localStorage: unknown[] }>;
        };
      };
      const observed = {
        saved: saved !== undefined,
        rawExportCookies: raw.cookies,
        rawExportOrigins: raw.origins,
        putCookies: put?.storageState.cookies.length,
        putOrigins: put?.storageState.origins.map((o) => [
          o.origin === startOrigin,
          o.localStorage.length,
        ]),
        putCount: vault.puts.length,
      };
      console.log(JSON.stringify(observed));
      // The unfiltered state (both hosts) is what ActAs refuses: the copy of its check does so.
      const everything = {
        ...put,
        storageState: {
          cookies: [
            ...put.storageState.cookies,
            { ...(put.storageState.cookies[0] as object), domain: "other.localhost" },
          ],
          origins: put.storageState.origins,
        },
      };
      expect(() => actasSessionValue(everything, "/fixture/site/session", vault.loginUrl)).toThrow(
        "invalid_session",
      );
      // The mirror: with the second origin as the start page, the profile holds a cookie
      // for that host too (so the first save really dropped one), and it is what that save holds.
      const first = put.storageState.cookies[0] as { domain: string };
      startUrl = `${otherOrigin}/check`;
      vault.loginUrl = `${otherOrigin}/check`;
      await seatTools.saveSession(browser, "fixture");
      const mirror = vault.puts.at(-1)?.value as {
        storageState: { cookies: Array<{ domain: string }>; origins: unknown[] };
      };
      console.log(
        JSON.stringify({
          mirrorCookies: mirror.storageState.cookies.length,
          mirrorOrigins: mirror.storageState.origins.length,
          mirrorOtherHost: mirror.storageState.cookies[0]?.domain !== first.domain,
        }),
      );
      expect(mirror.storageState.cookies).toHaveLength(1);
      expect(mirror.storageState.cookies[0]!.domain).toBe("other.localhost");
      // The tab's storage belongs to the first host: the mirror save holds none of it.
      expect(mirror.storageState.origins).toEqual([]);
      expect(first.domain).toBe("start.localhost");
      expect(observed).toEqual({
        saved: true,
        rawExportCookies: 1,
        rawExportOrigins: 1,
        putCookies: 1,
        putOrigins: [[true, 1]],
        putCount: 1,
      });

      // Restore: the browser is replaced by one on an empty profile, ActAs hands back the
      // start page's save (the first put), and opening the site brings the start host's
      // cookie and storage back, which a fresh save then holds. The start page itself sets
      // neither, so what comes back is what the restore wrote.
      await real.shutdown();
      restoreDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "session-export-restore-"));
      real = new AgentBrowserManager({ stateDir: restoreDir, executable: chromium! });
      startUrl = `${startOrigin}/check`;
      vault.loginUrl = `${startOrigin}/check`;
      const countsOf = (value: Record<string, unknown> | undefined) => {
        const state = value?.storageState as
          | {
              cookies: Array<{ domain: string }>;
              origins: Array<{ origin: string; localStorage: unknown[] }>;
            }
          | undefined;
        return {
          cookies: state?.cookies.length,
          startHostCookies: state?.cookies.filter((c) => c.domain === "start.localhost").length,
          storage: state?.origins.map((o) => [o.origin === startOrigin, o.localStorage.length]),
        };
      };
      // Control: nothing saved yet and an empty profile holds nothing.
      vault.stored = null;
      await seatTools.openSite(browser, "fixture");
      await seatTools.saveSession(browser, "fixture");
      const empty = countsOf(vault.puts.at(-1)?.value);
      await seatTools.closeSite(browser, "fixture");
      // The saved copy comes back signed in on the start origin.
      vault.stored = { value: put as unknown as Record<string, unknown>, revision: 1 };
      const putsBefore = vault.puts.length;
      const reopened = await seatTools.openSite(browser, "fixture");
      await seatTools.saveSession(browser, "fixture");
      const restoredCounts = countsOf(vault.puts.at(-1)?.value);
      const restoreObserved = {
        empty,
        sessionRestored: (reopened as { sessionRestored?: boolean }).sessionRestored === true,
        storageRestored: reopened.storageRestored,
        restoredCounts,
        putsAfterRestore: vault.puts.length - putsBefore,
      };
      console.log(JSON.stringify(restoreObserved));
      await seatTools.closeSite(browser, "fixture");
      expect(restoreObserved).toEqual({
        empty: { cookies: 0, startHostCookies: 0, storage: [] },
        sessionRestored: true,
        storageRestored: 1,
        restoredCounts: { cookies: 1, startHostCookies: 1, storage: [[true, 1]] },
        putsAfterRestore: 1,
      });
    } finally {
      await real.shutdown();
      await new Promise((r) => server.close(r));
      NodeFS.rmSync(stateDir, { recursive: true, force: true });
      if (restoreDir) NodeFS.rmSync(restoreDir, { recursive: true, force: true });
    }
  }, 180_000);
});
