// @effect-diagnostics nodeBuiltinImport:off -- Temp-dir fixtures with a stub sudo; never the real /etc.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as cp from "node:child_process";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { ComputerUsePurposeConfig, SiteSignInConfig } from "../mcp/toolkits/board/computerUsePurposeConfig.ts";
import { boatMacSiteBlockScript, boatMacSiteLogNote, macOnlySiteHosts } from "./BoatMacSiteBlock.ts";

const site = (runsOn: "mac" | "turnless-browser" | "throwaway", startUrl: string, allowedOrigins: string[]): SiteSignInConfig => ({
  accountRef: "fixture",
  runsOn,
  startUrl,
  allowedOrigins,
  vaultPaths: {},
});

const config: ComputerUsePurposeConfig = {
  sites: {
    stripe: site("mac", "https://dashboard.stripe.com/login", [
      "https://dashboard.stripe.com",
      "https://js.stripe.com",
      "https://hcaptcha.com",
      "https://www.google.com",
    ]),
    cloudflare: site("mac", "https://dash.cloudflare.com/login", [
      "https://dash.cloudflare.com",
      "https://challenges.cloudflare.com",
    ]),
    google: site("mac", "https://accounts.google.com/", ["https://accounts.google.com", "https://www.google.com"]),
    github: site("mac", "https://github.com/login", ["https://github.com", "https://api.github.com"]),
    preview: site("throwaway", "https://proof.example.workers.dev/", [
      "https://proof.example.workers.dev",
      "https://challenges.cloudflare.com",
    ]),
  },
};

describe("macOnlySiteHosts", () => {
  it("blocks each Mac-only site's own hosts and leaves shared and Boat-allowed hosts reachable", () => {
    const hosts = macOnlySiteHosts(config);
    expect(hosts.network).toEqual([
      { host: "accounts.google.com", site: "google" },
      { host: "dash.cloudflare.com", site: "cloudflare" },
      { host: "dashboard.stripe.com", site: "stripe" },
      { host: "js.stripe.com", site: "stripe" },
    ]);
    // Builds need github.com (git, Electron downloads), so only browsers refuse it.
    expect(hosts.browserOnly).toEqual([{ host: "github.com", site: "github" }]);
  });

  it("blocks sites that use the Turnless browser on the Mac as well as sites that use the agent Chrome profile", () => {
    const hosts = macOnlySiteHosts({
      sites: {
        stripe: site("turnless-browser", "https://dashboard.stripe.com/login", [
          "https://dashboard.stripe.com",
          "https://js.stripe.com",
        ]),
      },
    });
    expect(hosts.network).toEqual([
      { host: "dashboard.stripe.com", site: "stripe" },
      { host: "js.stripe.com", site: "stripe" },
    ]);
  });

  it("adds Apple's sign-in hosts when Apple runs on the Mac, and nothing without a config", () => {
    const hosts = macOnlySiteHosts({ apple: { runsOn: "mac" } } as unknown as ComputerUsePurposeConfig);
    expect(hosts.network.map(({ host }) => host)).toEqual(["appstoreconnect.apple.com", "idmsa.apple.com"]);
    expect(macOnlySiteHosts(undefined)).toEqual({ network: [], browserOnly: [] });
  });
});

describe("boatMacSiteBlockScript", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  // A temp etc dir and a sudo stub that just runs the command, so nothing touches this machine's /etc.
  const fixture = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "turnless-mac-block-"));
    roots.push(root);
    const etc = path.join(root, "etc");
    const bin = path.join(root, "bin");
    fs.mkdirSync(etc);
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(etc, "hosts"), "127.0.0.1 localhost\n");
    fs.writeFileSync(path.join(bin, "sudo"), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    const run = (script: string) =>
      cp.spawnSync("bash", ["-c", `[ "$(command -v sudo)" = ${JSON.stringify(path.join(bin, "sudo"))} ] || exit 99\n${script}`], {
        encoding: "utf8",
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root },
      });
    return { root, etc, run };
  };

  it("writes the hosts section, list and browser policy, and rewrites rather than repeats it", () => {
    const { etc, run } = fixture();
    const script = boatMacSiteBlockScript(macOnlySiteHosts(config), { etc });
    for (const _ of [1, 2]) {
      const result = run(script);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Mac-only sites blocked: 4 hosts, 1 browser-only");
    }
    const hosts = fs.readFileSync(path.join(etc, "hosts"), "utf8");
    expect(hosts.startsWith("127.0.0.1 localhost\n")).toBe(true);
    expect(hosts.match(/turnless-mac-only-sites begin/g)).toHaveLength(1);
    expect(hosts).toContain("127.77.0.1 dashboard.stripe.com # stripe Mac-only");
    expect(hosts).toContain("::1 dashboard.stripe.com # stripe Mac-only");
    expect(hosts).not.toMatch(/ github\.com|www\.google\.com|challenges\.cloudflare\.com/);
    expect(fs.readFileSync(path.join(etc, "turnless-mac-only-hosts"), "utf8")).toContain("js.stripe.com stripe\n");
    for (const dir of ["chromium/policies/managed", "opt/chrome/policies/managed", "opt/chrome_for_testing/policies/managed"])
      expect(JSON.parse(fs.readFileSync(path.join(etc, dir, "turnless-mac-only-sites.json"), "utf8")).URLBlocklist).toEqual([
        ".accounts.google.com",
        ".dash.cloudflare.com",
        ".dashboard.stripe.com",
        ".js.stripe.com",
        ".github.com",
      ]);
  });

  it("leaves Chrome policy alone when asked, and an emptied list clears the section", () => {
    const { etc, run } = fixture();
    expect(run(boatMacSiteBlockScript(macOnlySiteHosts(config), { etc, browserPolicy: false })).status).toBe(0);
    expect(fs.existsSync(path.join(etc, "chromium"))).toBe(false);
    expect(run(boatMacSiteBlockScript(macOnlySiteHosts(undefined), { etc, browserPolicy: false })).status).toBe(0);
    expect(fs.readFileSync(path.join(etc, "hosts"), "utf8")).not.toContain("stripe");
  });

  it("fails closed when it can't write the block", () => {
    const { etc, run } = fixture();
    fs.rmSync(path.join(etc, "hosts"));
    const result = run(boatMacSiteBlockScript(macOnlySiteHosts(config), { etc }));
    expect(result.status).toBe(4);
    expect(result.stderr).toContain("could not block Mac-only sites on this machine, so nothing ran");
  });

  it("refuses hosts or sites that aren't plain names", () => {
    expect(() => boatMacSiteBlockScript({ network: [{ host: "a.com; rm -rf /", site: "x" }], browserOnly: [] })).toThrow();
  });

  it("names the Mac-only site a failed job's log mentions", () => {
    const { root, etc, run } = fixture();
    expect(run(boatMacSiteBlockScript(macOnlySiteHosts(config), { etc })).status).toBe(0);
    const log = path.join(root, "job.log");
    fs.writeFileSync(log, "curl: (7) Failed to connect to dashboard.stripe.com port 443\nfetched registry.npmjs.org\n");
    expect(run(`log=${JSON.stringify(log)}\n${boatMacSiteLogNote(etc)}`).status).toBe(0);
    const lines = fs.readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith("turnless:"));
    expect(lines).toEqual([
      "turnless: dashboard.stripe.com belongs to the Mac-only site stripe. Boat machines can't reach Mac-only sites; sign-ins happen on the Mac.",
    ]);
  });
});
