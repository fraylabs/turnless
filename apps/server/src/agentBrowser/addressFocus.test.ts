// @effect-diagnostics nodeBuiltinImport:off - runs the #20 fixture in a real Chromium on Boat.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";

import { mayRunBrowserFixture } from "./browserFixtureGuard.ts";

/**
 * A payment page shaped like X's checkout (#20): a cross-site card frame filled privately, a control
 * that shifts the layout, then a role=group with a country button and an Address input. Real Chromium
 * on Boat only; all values are made up and the fixture prints codes and flags, never values.
 */
const chromium = process.env.CHROMIUM_PATH;
describe.skipIf(
  !(mayRunBrowserFixture(process.platform, process.env.T3_BOAT_BROWSER_TESTS) && chromium),
)("private fill of a billing address under a Stripe-style card frame (#20)", () => {
  const script = fileURLToPath(new URL("./addressFocus.fixture.mjs", import.meta.url));
  const run = (mode: string) => {
    const state = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "address-focus-"));
    try {
      return NodeChildProcess.spawnSync("node", [script, state, chromium!, mode], {
        encoding: "utf8",
        timeout: 150_000,
      });
    } finally {
      NodeFS.rmSync(state, { recursive: true, force: true });
    }
  };
  it("fills the address when the page leaves focus alone", () => {
    const result = run("normal");
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }, 160_000);
  it("refuses with value-free focus facts when the page moves focus to a button after the click", () => {
    const result = run("steal");
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }, 160_000);
  it("refuses with value-free focus facts when the page never lets the input take focus", () => {
    const result = run("prevent");
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }, 160_000);
  it("reports a click the guard blocked as a click refusal, not a hold refusal", () => {
    const result = run("guard");
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }, 160_000);
});
