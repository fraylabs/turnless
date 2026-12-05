// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - disposable Chromium profiles and a loopback fixture on Boat.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { describe, expect, it } from "vite-plus/test";
import { AgentBrowserManager } from "./AgentBrowserManager.ts";
import { browserLaunchEnvironment } from "./argv.ts";
import { mayRunBrowserFixture } from "./browserFixtureGuard.ts";
import {
  ownerBrowserAlive,
  ownerBrowserLaunch,
  ownerBrowserProcess,
  quitOwnerBrowser,
} from "./ownerBrowserHold.ts";
import { companyProfileDir } from "./profile.ts";

const executable = process.env.CHROMIUM_PATH;
const enabled =
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Check the actual host before a fixture can launch Chromium.
  mayRunBrowserFixture(NodeOS.platform(), process.env.T3_BOAT_BROWSER_TESTS) && executable;

async function waitFor<A>(read: () => A | undefined): Promise<A> {
  for (let attempt = 0; attempt < 150; attempt++) {
    const value = read();
    if (value !== undefined) return value;
    await NodeTimersPromises.setTimeout(100);
  }
  throw new Error("The browser did not reach the expected state.");
}

describe.skipIf(!enabled)("280 owner takeover with real pages on Boat", () => {
  it.each(["button", "quit"] as const)(
    "restores every seat's page after takeover, restart and hand-back by %s",
    async (how) => {
      const hits = new Map<string, number>();
      const server = NodeHttp.createServer((req, res) => {
        const url = req.url ?? "";
        hits.set(url, (hits.get(url) ?? 0) + 1);
        res.writeHead(200, { "content-type": "text/html" }).end("<title>Fixture</title>");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;
      const origin = `http://127.0.0.1:${port}`;
      const allow = [`^http://127\\.0\\.0\\.1:${port}([/?#]|$)`];
      const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "owner-takeover-"));
      const profile = companyProfileDir(stateDir, "fixture-company");
      const readPrefs = () =>
        JSON.parse(NodeFS.readFileSync(NodePath.join(profile, "Default", "Preferences"), "utf8"));
      const doors = [
        { seat: "seat-one", site: "site-one", path: "/alpha?step=one" },
        { seat: "seat-two", site: "site-two", path: "/beta?step=two" },
        { seat: "seat-three", site: "site-three", path: "/gamma?step=three" },
      ];
      const target = doors[1]!;
      let owner: NodeChildProcess.ChildProcess | undefined;
      let started = 0;
      const options = {
        stateDir,
        executable: executable!,
        ownerTakeover: true,
        ownerProcess: {
          find: ownerBrowserProcess,
          alive: ownerBrowserAlive,
          quit: quitOwnerBrowser,
          launch: async (chrome: string, sameProfile: string, urls: ReadonlyArray<string>) => {
            started++;
            expect(sameProfile).toBe(profile);
            expect(
              NodeFS.existsSync(NodePath.join(profile, "turnless-extension", "config.json")),
            ).toBe(false);
            const prefs = readPrefs();
            expect(prefs.profile.default_content_setting_values.media_stream_camera).toBe(3);
            expect(prefs.profile.default_content_setting_values.media_stream_mic).toBe(2);
            expect(prefs.session?.startup_urls).toBeUndefined();
            expect(prefs.session?.restore_on_startup).toBeUndefined();
            const { args } = ownerBrowserLaunch(chrome, sameProfile, urls);
            const chromeArgs = args.slice(args.indexOf("--args") + 1);
            expect(chromeArgs.slice(-doors.length)).toEqual([
              origin + target.path,
              origin + doors[0]!.path,
              origin + doors[2]!.path,
            ]);
            // Boat runs the production Chrome arguments directly, with Linux fixture flags.
            chromeArgs.splice(
              -urls.length,
              0,
              "--password-store=basic",
              "--disable-background-networking",
              ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
            );
            owner = NodeChildProcess.spawn(chrome, chromeArgs, {
              env: browserLaunchEnvironment(),
              stdio: "ignore",
            });
            return waitFor(() => ownerBrowserProcess(profile, chrome));
          },
        },
      };
      let manager = new AgentBrowserManager(options);
      try {
        for (const { seat, site, path } of doors)
          await manager.open("fixture-company", {
            seat,
            site,
            title: site,
            url: origin + path,
            allow,
          });
        const loaded = (count: number) =>
          waitFor(() =>
            doors.every(({ path }) => (hits.get(path) ?? 0) >= count) ? true : undefined,
          );
        await loaded(1);
        expect(started).toBe(0);
        expect(manager.ownerStatus().held).toBe(false);
        await manager.takeOver("fixture-company", target);
        await loaded(2);
        expect(started).toBe(1);
        expect(manager.ownerStatus().held).toBe(true);
        await expect(manager.list("fixture-company", target.seat)).rejects.toThrow(
          "Your page was reloaded",
        );
        await expect(manager.list("fixture-company", "another-seat")).rejects.toThrow("paused");
        await manager.shutdown();

        manager = new AgentBrowserManager(options);
        expect(manager.ownerStatus().held).toBe(true);
        await expect(
          manager.open("fixture-company", {
            ...target,
            title: "Fixture",
            url: origin + target.path,
            allow,
          }),
        ).rejects.toThrow("Your page was reloaded");
        expect(manager.takeLaunches()).toEqual([]);

        if (how === "button") {
          await manager.handBack();
        } else {
          owner!.kill("SIGTERM");
          await waitFor(() => (manager.ownerStatus().held ? undefined : true));
        }
        await loaded(3);
        expect(manager.ownerStatus().held).toBe(false);
        expect(manager.takeLaunches()).toHaveLength(1);
        for (const { seat, site } of doors)
          expect(await manager.list("fixture-company", seat)).toMatchObject([{ site, tabs: 1 }]);
        expect(NodeFS.existsSync(NodePath.join(profile, "turnless-extension", "config.json"))).toBe(
          true,
        );
        expect(readPrefs().profile.default_content_setting_values).toMatchObject({
          media_stream_camera: 2,
          media_stream_mic: 2,
        });
      } finally {
        owner?.kill("SIGTERM");
        await manager.shutdown();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        NodeFS.rmSync(stateDir, { recursive: true, force: true });
      }
    },
    75_000,
  );
});
