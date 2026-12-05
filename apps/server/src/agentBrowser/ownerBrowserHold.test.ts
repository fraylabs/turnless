// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - temporary hold receipt for the tool gate.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { agentBrowserArgv, forbiddenAgentBrowserFlags } from "./argv.ts";
import {
  admitOwnerHoldTool,
  assertOwnerHoldCanStart,
  ownerBrowserLaunch,
  ownerHoldTool,
  writeOwnerHold,
} from "./ownerBrowserHold.ts";

describe("280 owner browser boundary", () => {
  it("opens a cold instance of the exact Chrome app and private profile through LaunchServices", () => {
    const app = "/fixture/Google Chrome for Testing.app";
    const profile = "/fixture/state/browsers/company";
    const urls = ["https://selected.test/", "https://other.test/", "https://next.test/"];
    const { command, args } = ownerBrowserLaunch(
      `${app}/Contents/MacOS/Google Chrome for Testing`,
      profile,
      urls,
    );
    expect(command).toBe("/usr/bin/open");
    expect(args.slice(0, 5)).toEqual(["-W", "-n", "-a", app, "--args"]);
    expect(args).toContain(`--user-data-dir=${profile}`);
    expect(args).toContain("--use-mock-keychain");
    const agent = agentBrowserArgv({
      profileDir: profile,
      extensionDir: "/fixture/extension",
      platform: "darwin",
      root: false,
    });
    expect(args.slice(-urls.length), "put the selected URL first").toEqual(urls);
    expect(args.slice(5, -urls.length)).toEqual(
      agent
        .filter(
          (arg) => !arg.includes("extension") && arg !== "--disable-backgrounding-occluded-windows",
        )
        .map((arg) => arg.replace(",CalculateNativeWinOcclusion", "")),
    );
    expect(forbiddenAgentBrowserFlags(args, { allowNoSandbox: false })).toEqual([]);
  });

  it("refuses each capture and control family, tells the affected seat to re-check, and drains admitted steps", () => {
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "owner-browser-gate-"));
    try {
      const admitted = admitOwnerHoldTool(stateDir, "seat-a");
      expect("release" in admitted).toBe(true);
      expect(() => assertOwnerHoldCanStart(stateDir)).toThrow("finishing");
      if ("release" in admitted) admitted.release();
      expect(() => assertOwnerHoldCanStart(stateDir)).not.toThrow();
      const sites = [{ seat: "seat-a", site: "site", title: "Fixture", allow: [], urls: [] }];
      writeOwnerHold(stateDir, {
        phase: "active",
        sites,
        browserId: "company",
        executable: "/fixture/chrome",
      });
      for (const tool of [
        "browser_screenshot",
        "browser_upload",
        "computer_screenshot",
        "computer_chrome_click",
        "desktop_read",
        "desktop_act",
        "preview_snapshot",
        "preview_recording_start",
        "preview_recording_stop",
      ]) {
        expect(ownerHoldTool(tool, {})).toBe(true);
        expect(admitOwnerHoldTool(stateDir, "seat-a")).toMatchObject({
          refusal: expect.stringContaining("Your page was reloaded"),
        });
      }
      expect(ownerHoldTool("turnless", { request: { command: "browser.open" } })).toBe(true);
      expect(ownerHoldTool("turnless", { request: { command: "computer.list" } })).toBe(true);
      expect(ownerHoldTool("turnless", { request: { command: "issue.read" } })).toBe(false);
      expect(admitOwnerHoldTool(stateDir, "seat-b")).toMatchObject({
        refusal: expect.stringContaining("paused"),
      });
      expect(admitOwnerHoldTool(stateDir, "seat-b")).not.toMatchObject({
        refusal: expect.stringContaining("reloaded"),
      });
    } finally {
      NodeFS.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
