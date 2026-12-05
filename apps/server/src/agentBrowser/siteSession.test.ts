// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalConsole:off - a loopback page server, a real Chromium on Boat and a counts-only log.
import type { ThreadId } from "@t3tools/contracts";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import type { SiteSignInConfig } from "../mcp/toolkits/board/computerUsePurposeConfig.ts";
import { AgentBrowserManager, type AgentBrowserOpen } from "./AgentBrowserManager.ts";
import { mayRunBrowserFixture } from "./browserFixtureGuard.ts";
import * as seatTools from "./seatTools.ts";

/**
 * Real Chromium on Boat only. Four sites on one test origin: alpha and delta name
 * the session "alpha-session", beta and gamma use the company's browser. A sign-in
 * (one cookie and one localStorage item) on alpha must not show on beta and the
 * reverse; gamma still sees beta's and delta sees alpha's. Pages report counts
 * only; no cookie or storage value leaves the page.
 */
const chromium = process.env.CHROMIUM_PATH;
describe.skipIf(!(mayRunBrowserFixture(process.platform, process.env.T3_BOAT_BROWSER_TESTS) && chromium))(
  "a site's own browser session in real Chromium",
  () => {
    it("keeps alpha's and beta's sign-ins apart, and sites without browserProfile still share", async () => {
      const reports = new Map<string, { before: [number, number]; after: [number, number] }>();
      const server = NodeHttp.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://fixture.invalid");
        if (url.pathname === "/report") {
          const n = (key: string) => Number(url.searchParams.get(key));
          reports.set(url.searchParams.get("tag") ?? "", { before: [n("bc"), n("bs")], after: [n("ac"), n("as")] });
          res.writeHead(204).end();
          return;
        }
        res.setHeader("content-type", "text/html");
        res.end(`<!doctype html><title>session fixture</title><script>
const tag = new URL(location.href).searchParams.get("tag");
const counts = () => [document.cookie ? document.cookie.split(";").length : 0, localStorage.length];
const [bc, bs] = counts();
if (location.pathname === "/signin") {
  document.cookie = "fixture_" + tag + "=1; path=/; max-age=3600";
  localStorage.setItem("fixture_" + tag, "1");
}
const [ac, as] = counts();
fetch("/report?tag=" + tag + "&bc=" + bc + "&bs=" + bs + "&ac=" + ac + "&as=" + as);
</script>`);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;
      const local = `http://127.0.0.1:${port}`;
      const pattern = `^http://127\\.0\\.0\\.1:${port}([/?#]|$)`;
      // Site config must name an https origin; the pages are served on loopback http.
      const origin = "https://session-fixture.test";
      const toLocal = (url: unknown) => (typeof url === "string" ? url.replace(origin, local) : url);
      const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "site-session-"));
      const real = new AgentBrowserManager({ stateDir, executable: chromium! });
      const manager = new Proxy(real, {
        get(target, key) {
          if (key === "open")
            return (id: string, input: AgentBrowserOpen) =>
              target.open(id, { ...input, url: toLocal(input.url) as string, allow: [pattern] });
          if (key === "page")
            return (id: string, cmd: string, args: { seat: string; site: string } & Record<string, unknown>, signal?: AbortSignal) =>
              target.page(id, cmd, { ...args, allow: [pattern], ...(args.url ? { url: toLocal(args.url) } : {}) }, signal);
          const value = Reflect.get(target, key) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const site = (browserProfile?: string): SiteSignInConfig => ({
        accountRef: "fixture",
        startUrl: `${origin}/check?tag=start`,
        allowedOrigins: [origin],
        vaultPaths: { identifier: "/fixture/site/id", password: "/fixture/site/pw" },
        ...(browserProfile ? { browserProfile } : {}),
      });
      const sites: Record<string, SiteSignInConfig> = {
        alpha: site("alpha-session"),
        beta: site(),
        gamma: site(),
        delta: site("alpha-session"),
      };
      const browser: seatTools.SeatBrowser = {
        manager,
        companyId: "fixture-co",
        seat: "seat-a" as ThreadId,
        seatName: "Fixture",
        siteConfig: (id) => sites[id],
      };
      const visit = async (id: string, path: string, tag: string) => {
        await seatTools.openSite(browser, id, `${origin}${path}?tag=${tag}`);
        const deadline = Date.now() + 20_000;
        while (!reports.has(tag) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
        // Let the cookie and storage writes reach the profile's stores before the next page reads.
        await new Promise((r) => setTimeout(r, 700));
        return reports.get(tag) ?? "no report";
      };
      try {
        const observed = {
          alphaSignIn: await visit("alpha", "/signin", "a1"),
          betaSignIn: await visit("beta", "/signin", "b1"),
          alphaAgain: await visit("alpha", "/check", "a2"),
          gammaCompany: await visit("gamma", "/check", "g1"),
          deltaSameSlug: await visit("delta", "/check", "d1"),
          listed: (await real.list("fixture-co", "seat-a")).map((entry) => entry.site).sort(),
          alphaScreenshot: (await seatTools.screenshot(browser, "alpha")).data.length > 0,
          ownProfileFolder: NodeFS.existsSync(NodePath.join(stateDir, "browsers", "fixture-co+alpha-session")),
        };
        console.log(JSON.stringify(observed));
        expect(observed).toEqual({
          // [cookies, localStorage items] before and after the page's own write.
          alphaSignIn: { before: [0, 0], after: [1, 1] },
          betaSignIn: { before: [0, 0], after: [1, 1] },
          alphaAgain: { before: [1, 1], after: [1, 1] },
          gammaCompany: { before: [1, 1], after: [1, 1] },
          deltaSameSlug: { before: [1, 1], after: [1, 1] },
          listed: ["alpha", "beta", "delta", "gamma"],
          alphaScreenshot: true,
          ownProfileFolder: true,
        });
      } finally {
        await real.shutdown();
        await new Promise((r) => server.close(r));
        NodeFS.rmSync(stateDir, { recursive: true, force: true });
      }
    }, 180_000);
  },
);
